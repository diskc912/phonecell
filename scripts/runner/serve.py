#!/usr/bin/python3
"""Restricted SSH entry point for the rootless VPS build account."""

from contextlib import contextmanager, nullcontext
from base64 import b64encode
import fcntl
from http.server import BaseHTTPRequestHandler
import ipaddress
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import uuid

HERE = Path(__file__).resolve().parent
MAX_SOURCE = 128 * 1024 * 1024
PACKAGE_HOSTS = {
    "registry.npmjs.org", "registry.yarnpkg.com", "github.com", "codeload.github.com",
    "objects.githubusercontent.com", "release-assets.githubusercontent.com"
}
FOLDER = re.compile(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*")
REPOSITORY = re.compile(r"https://github\.com/[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_.-]{1,100}\.git")
ENVIRONMENT_KEY = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
RESERVED_KEY = re.compile(r"^(?:MINICLOUD_|GIT_|NPM_|NODE_|BASH_|LD_|DYLD_|SSL_|OPENSSL_|CURL_|HOME$|PATH$|PREFIX$|SHELL$|TMPDIR$|ENV$|IFS$|CDPATH$|PWD$)")


class PackageProxy(BaseHTTPRequestHandler):
    timeout = 12

    def log_message(self, *args):
        pass

    def do_CONNECT(self):
        host, separator, port = self.path.partition(":")
        if host not in PACKAGE_HOSTS or not separator or port != "443":
            self.send_error(403, "Package host is unavailable to builds")
            return
        try:
            addresses = socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)
            address = next(item[4] for item in addresses if ipaddress.ip_address(item[4][0]).is_global)
            upstream = socket.create_connection(address, timeout=12)
        except (OSError, StopIteration):
            self.send_error(502, "Package host is unavailable")
            return
        with upstream:
            self.send_response(200, "Connection established")
            self.end_headers()
            pipes = {self.connection: upstream, upstream: self.connection}
            try:
                while True:
                    ready, _, _ = select.select(list(pipes), [], [], 25)
                    if not ready:
                        break
                    for source in ready:
                        data = source.recv(65536)
                        if not data:
                            return
                        pipes[source].sendall(data)
            except OSError:
                pass


class ProxyServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    capacity = threading.BoundedSemaphore(32)

    def process_request(self, request, client_address):
        if not self.capacity.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.capacity.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.capacity.release()


@contextmanager
def package_proxy(filename):
    with ProxyServer(str(filename), PackageProxy) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield
        finally:
            server.shutdown()


def read_settings(stream, from_git):
    line = stream.readline(524289)
    if len(line) > 524288 or not line.endswith(b"\n"):
        raise ValueError("Build settings exceed the transfer limit")
    settings = json.loads(line)
    fields = {"root", "install", "build", "output", "environment"}
    if from_git:
        fields.update(("source", "assets"))
    if not isinstance(settings, dict) or set(settings) - {"mode"} != fields:
        raise ValueError("Invalid build settings")
    mode = settings.setdefault("mode", "npm")
    if mode not in ("npm", "static") or (not from_git and mode != "npm"):
        raise ValueError("Invalid build mode")
    for key in ("root", "output"):
        value = settings[key]
        if not isinstance(value, str) or len(value) > 160 or (value and not FOLDER.fullmatch(value)):
            raise ValueError("Invalid project or output folder")
    for key in ("install", "build"):
        value = settings[key]
        if (not isinstance(value, str) or len(value) > 500 or re.search(r"[\x00-\x1f]", value)
                or (bool(value) != (mode == "npm"))):
            raise ValueError("Invalid install or build command")
    variables = settings["environment"]
    if not isinstance(variables, dict) or len(variables) > 40:
        raise ValueError("Invalid build environment")
    for name, value in variables.items():
        if (not ENVIRONMENT_KEY.fullmatch(name) or RESERVED_KEY.match(name) or
                not isinstance(value, str) or len(value) > 2048 or re.search(r"[\x00-\x1f]", value)):
            raise ValueError("Invalid build environment")
    if from_git and (not isinstance(settings["assets"], list) or len(settings["assets"]) > 2048 or
                     any(not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value)
                         for value in settings["assets"])):
        raise ValueError("Invalid reusable asset list")
    return settings


def receive_source(stream, filename):
    size = 0
    with filename.open("xb") as target:
        for packet in iter(lambda: stream.read(65536), b""):
            size += len(packet)
            if size > MAX_SOURCE:
                raise ValueError("Repository archive exceeds the transfer limit")
            target.write(packet)
    if not size:
        raise ValueError("Repository archive is empty")


def checkout_source(source, work, archive):
    if not isinstance(source, dict) or set(source) != {"repository", "sha", "token"}:
        raise ValueError("Invalid repository source")
    repo, sha, token = source["repository"], source["sha"], source["token"]
    if (not isinstance(repo, str) or not REPOSITORY.fullmatch(repo) or repo.rsplit("/", 1)[1] in (".git", "..git", "...git")
            or not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{40}", sha)
            or not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{0,4096}", token)):
        raise ValueError("Invalid repository, commit, or checkout credential")
    tree = work / "checkout"
    environment = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    environment.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null", GIT_TERMINAL_PROMPT="0")

    def git(*args, env=environment, **options):
        return subprocess.run(["git", *args], env=env, check=True, timeout=120, **options)

    print("Fetching the requested commit directly from GitHub on the VPS", file=sys.stderr, flush=True)
    git("init", "--quiet", str(tree))
    fetch_env = environment.copy()
    if token:
        credential = b64encode(f"x-access-token:{token}".encode()).decode()
        fetch_env.update(GIT_CONFIG_COUNT="2", GIT_CONFIG_KEY_0="http.https://github.com/.extraheader",
                         GIT_CONFIG_VALUE_0=f"Authorization: Basic {credential}",
                         GIT_CONFIG_KEY_1="http.followRedirects", GIT_CONFIG_VALUE_1="false")
    git("-C", str(tree), "fetch", "--quiet", "--no-tags", "--depth=1", repo, sha, env=fetch_env)
    actual = git("-C", str(tree), "rev-parse", "FETCH_HEAD", stdout=subprocess.PIPE, text=True).stdout.strip()
    if actual != sha:
        raise ValueError("VPS checkout does not match the requested commit")
    git("-C", str(tree), "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", "FETCH_HEAD")
    with archive.open("xb") as output:
        subprocess.run(["tar", "-czf", "-", "--exclude=./.git", "--exclude=node_modules", "-C", str(tree), "."],
                       stdout=output, check=True, timeout=95)
    if archive.stat().st_size > MAX_SOURCE:
        raise ValueError("Repository archive exceeds the transfer limit")


def run_build(settings, from_git):
    image = (HERE / "image-id").read_text().strip()
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        raise ValueError("Builder image is missing")
    name = "minicloud-" + uuid.uuid4().hex
    with tempfile.TemporaryDirectory(prefix="minicloud-", dir=Path.home()) as folder:
        work = Path(folder)
        archive = work / "source.tar.gz"
        settings_file = work / "settings.json"
        if from_git:
            checkout_source(settings.pop("source"), work, archive)
        else:
            receive_source(sys.stdin.buffer, archive)
        settings["compress"] = from_git
        settings_file.write_text(json.dumps(settings))
        proxy = work / "npm.sock"
        command = [
            "podman", "run", "--rm", "--name", name, "--pull=never", "--network=none",
            "--cap-drop=all", "--security-opt=no-new-privileges", "--read-only",
            "--userns=keep-id", "--user", f"{os.getuid()}:{os.getgid()}",
            "--cpus=2", "--memory=2300m", "--pids-limit=128", "--timeout=660",
            "--ulimit=nofile=1024:1024", "--log-driver=none", "--http-proxy=false",
            "--tmpfs", "/work:rw,nosuid,nodev,size=1500m,mode=1777",
            "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777",
            "-v", f"{archive}:/input/source.tar.gz:ro",
            "-v", f"{settings_file}:/input/settings.json:ro",
            "-v", f"{HERE / 'build.cjs'}:/input/build.cjs:ro",
            "-v", f"{HERE / 'optimize-images.cjs'}:/input/optimize-images.cjs:ro",
        ]
        use_proxy = settings["mode"] == "npm"
        if use_proxy:
            command.extend(("-v", f"{proxy}:/input/npm.sock:ro"))
        command.extend((image, "node", "/input/build.cjs"))
        with package_proxy(proxy) if use_proxy else nullcontext():
            try:
                return subprocess.run(command, stdin=subprocess.DEVNULL, timeout=690).returncode
            finally:
                subprocess.run(["podman", "rm", "-f", name], stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=20, check=False)


def interrupted(signum, frame):
    raise TimeoutError("Build interrupted")


def main():
    if os.getuid() == 0:
        raise ValueError("The builder must run rootless")
    runtime = f"/run/user/{os.getuid()}"
    os.environ.update(XDG_RUNTIME_DIR=runtime, DBUS_SESSION_BUS_ADDRESS=f"unix:path={runtime}/bus")
    os.chdir(Path.home())
    os.umask(0o077)
    requested = os.environ.get("SSH_ORIGINAL_COMMAND")
    if requested == "health-v1":
        return subprocess.run(["podman", "image", "exists", (HERE / "image-id").read_text().strip()]).returncode
    if requested not in ("build-v1", "build-git-v2"):
        raise ValueError("Invalid builder request")
    for sig in (signal.SIGALRM, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupted)
    signal.alarm(800)
    with (Path(runtime) / "minicloud.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("The VPS runner is busy") from None
        from_git = requested == "build-git-v2"
        return run_build(read_settings(sys.stdin.buffer, from_git), from_git)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"VPS runner: {error}", file=sys.stderr)
        sys.exit(1)
