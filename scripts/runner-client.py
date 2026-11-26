"""Send a checked-out repository to the isolated builder and validate its static files."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

MAX_ARCHIVE = 120 * 1024 * 1024
MAX_OUTPUT = 100 * 1024 * 1024
MAX_FILES = 16000
BLOCK = tarfile.BLOCKSIZE


def copy_exact(source, target, size):
    while size:
        data = source.read(min(size, 65536))
        if not data:
            raise ValueError("Runner returned an incomplete archive")
        if target is not None:
            target.write(data)
        size -= len(data)


def extract_output(archive, destination):
    count = size = 0
    while True:
        header = archive.read(BLOCK)
        if header == bytes(BLOCK):
            if (archive.read(BLOCK) != bytes(BLOCK) or
                    any(chunk.strip(b"\0") for chunk in iter(lambda: archive.read(65536), b""))):
                raise ValueError("Runner returned invalid archive padding")
            break
        info = tarfile.TarInfo.frombuf(header, "utf-8", "strict")
        name = info.name.removeprefix("./")
        parts = name.split("/")
        count += 1
        size += info.size
        if (count > MAX_FILES or size > MAX_OUTPUT or info.size < 0
                or any(not part or part.startswith(".") or part == "node_modules"
                       or part.endswith((".pem", ".key")) for part in parts)
                or len(parts) > 40 or re.search(r"[\x00-\x1f\x7f\\]", name)):
            raise ValueError("Runner output exceeds limits or contains an unsupported path")
        target = destination.joinpath(*parts)
        if info.type == tarfile.DIRTYPE and not info.size:
            target.mkdir(parents=True, exist_ok=True)
        elif info.type in (tarfile.REGTYPE, tarfile.AREGTYPE):
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as file:
                copy_exact(archive, file, info.size)
            copy_exact(archive, None, -info.size % BLOCK)
        else:
            raise ValueError("Runner output must contain only regular files and directories")
    if not (destination / "index.html").is_file():
        raise ValueError("Runner output is missing index.html")


def receive_output(stream, archive):
    size = 0
    for data in iter(lambda: stream.read(65536), b""):
        size += len(data)
        if size > MAX_ARCHIVE:
            raise ValueError("Runner output archive exceeds the transfer limit")
        archive.write(data)
    archive.seek(0)


def build(work, root, install, build_command, output, destination):
    host = os.environ["MINICLOUD_RUNNER_HOST"]
    if not re.fullmatch(r"[a-z][a-z0-9_-]*@[a-z0-9][a-z0-9.-]*", host):
        raise ValueError("The VPS runner address is invalid")
    secrets = Path(os.environ["MINICLOUD_BASE"]) / "secrets"
    command = [
        "ssh", "-T", "-F", "/dev/null", "-i", str(secrets / "minicloud-runner"),
        "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
        "-o", "StrictHostKeyChecking=yes", "-o", "GlobalKnownHostsFile=/dev/null",
        "-o", f"UserKnownHostsFile={secrets / 'minicloud-runner-known-hosts'}",
        "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3", host, "build-v1"
    ]
    settings = {
        "root": root, "install": install, "build": build_command, "output": output,
        "environment": json.loads(os.environ.get("MINICLOUD_BUILD_VARIABLES", "{}"))
    }
    with tempfile.TemporaryFile() as archive:
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as connection:
            try:
                connection.stdin.write((json.dumps(settings) + "\n").encode())
                connection.stdin.flush()
                subprocess.run([
                    "tar", "-czf", "-", "--exclude=./.git", "--exclude=node_modules", "-C", work, "."
                ], stdout=connection.stdin, check=True)
                connection.stdin.close()
                receive_output(connection.stdout, archive)
                if connection.wait():
                    raise ValueError("The isolated build failed. See the runner log.")
            finally:
                if connection.poll() is None:
                    connection.kill()
        extract_output(archive, Path(destination))


if __name__ == "__main__":
    try:
        build(*sys.argv[1:])
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        print(f"Isolated build: {error}", file=sys.stderr)
        sys.exit(1)
