"""Request a build of an exact Git commit and validate its static files."""

import gzip
from hashlib import file_digest
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile

MAX_ARCHIVE = 120 * 1024 * 1024
MAX_OUTPUT = 100 * 1024 * 1024
MAX_FILES = 16000
BLOCK = tarfile.BLOCKSIZE
MANIFEST_LIMIT = 512 * 1024
MIN_REUSE = 64 * 1024


def copy_exact(source, target, size):
    while size:
        data = source.read(min(size, 65536))
        if not data:
            raise ValueError("Runner returned an incomplete archive")
        if target is not None:
            target.write(data)
        size -= len(data)


def public_name(name):
    return not name.startswith(".") and name != "node_modules" and not name.endswith((".pem", ".key"))


def output_path(destination, name):
    parts = name.split("/")
    if (any(not part or not public_name(part) for part in parts) or len(parts) > 40
            or re.search(r"[\x00-\x1f\x7f\\]", name)):
        raise ValueError("Runner output contains an unsupported path")
    return destination.joinpath(*parts)


def extract_output(archive, destination, count=0, size=0):
    while True:
        header = archive.read(BLOCK)
        if header == bytes(BLOCK):
            if (archive.read(BLOCK) != bytes(BLOCK) or
                    any(chunk.strip(b"\0") for chunk in iter(lambda: archive.read(65536), b""))):
                raise ValueError("Runner returned invalid archive padding")
            break
        info = tarfile.TarInfo.frombuf(header, "utf-8", "strict")
        count += 1
        size += info.size
        if count > MAX_FILES or size > MAX_OUTPUT or info.size < 0:
            raise ValueError("Runner output exceeds the release size or file limit")
        target = output_path(destination, info.name.removeprefix("./"))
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


def reusable_sources(work):
    assets = {}
    hashed = 0
    for folder, directories, files in os.walk(work):
        directories[:] = sorted(name for name in directories if public_name(name))
        for filename in sorted(files):
            source = Path(folder, filename)
            if not public_name(filename):
                continue
            info = source.lstat()
            if not stat.S_ISREG(info.st_mode) or not MIN_REUSE <= info.st_size <= MAX_OUTPUT:
                continue
            hashed += info.st_size
            if len(assets) >= 2048 or hashed > 512 * 1024 * 1024:
                return assets
            with source.open("rb") as file:
                assets.setdefault(file_digest(file, "sha256").hexdigest(), source)
    return assets


def restore_assets(manifest, assets, destination):
    if not isinstance(manifest, list) or len(manifest) > MAX_FILES:
        raise ValueError("Invalid reusable asset list")
    size = 0
    for entry in manifest:
        if (not isinstance(entry, list) or len(entry) != 2 or not all(isinstance(value, str) for value in entry)
                or entry[1] not in assets):
            raise ValueError("Invalid source asset reference")
        name, digest = entry
        source = assets[digest]
        length = source.stat().st_size
        size += length
        if size > MAX_OUTPUT:
            raise ValueError("Runner output exceeds the release size limit")
        target = output_path(destination, name)
        target.parent.mkdir(parents=True, exist_ok=True)
        with source.open("rb") as original, target.open("xb") as output:
            copy_exact(original, output, length)
    return len(manifest), size


def previous_assets(base, project):
    if not project or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", project):
        return {}
    release_root = base / "releases" / project
    live = base / "live" / project
    try:
        if not live.is_symlink() or release_root.is_symlink():
            return {}
        active = live.resolve(strict=True)
        if active.parent == release_root.resolve(strict=True) and active.is_dir():
            return reusable_sources(active)
    except FileNotFoundError:
        pass
    return {}


def build(work, repository, sha, root, mode, install, build_command, output, destination, project=""):
    host = os.environ["MINICLOUD_RUNNER_HOST"]
    if not re.fullmatch(r"[a-z][a-z0-9_-]*@[a-z0-9][a-z0-9.-]*", host):
        raise ValueError("The VPS runner address is invalid")
    base = Path(os.environ["MINICLOUD_BASE"])
    secrets = base / "secrets"
    command = [
        "ssh", "-T", "-F", "/dev/null", "-i", str(secrets / "minicloud-runner"),
        "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
        "-o", "StrictHostKeyChecking=yes", "-o", "GlobalKnownHostsFile=/dev/null",
        "-o", f"UserKnownHostsFile={secrets / 'minicloud-runner-known-hosts'}",
        "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3", host, "build-git-v2"
    ]
    assets = previous_assets(base, project)
    for key, filename in reusable_sources(work).items():
        if len(assets) >= 2048:
            break
        assets.setdefault(key, filename)
    settings = {
        "root": root, "mode": mode, "install": install, "build": build_command, "output": output,
        "environment": json.loads(os.environ.get("MINICLOUD_BUILD_VARIABLES", "{}")),
        "source": {"repository": repository, "sha": sha, "token": os.environ.get("MINICLOUD_GITHUB_TOKEN", "")},
        "assets": list(assets)
    }
    with tempfile.TemporaryFile() as archive:
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as connection:
            try:
                connection.stdin.write((json.dumps(settings) + "\n").encode())
                connection.stdin.close()
                header = connection.stdout.readline(MANIFEST_LIMIT + 1)
                if len(header) > MANIFEST_LIMIT or (header and not header.endswith(b"\n")):
                    raise ValueError("Runner returned an invalid artifact manifest")
                receive_output(connection.stdout, archive)
                if connection.wait():
                    raise ValueError("The isolated build failed. See the runner log.")
            finally:
                if connection.poll() is None:
                    connection.kill()
        if not header:
            raise ValueError("Runner returned no artifact manifest")
        manifest = json.loads(header)
        count, size = restore_assets(manifest, assets, Path(destination))
        with gzip.GzipFile(fileobj=archive) as decoded, tempfile.TemporaryFile() as expanded:
            receive_output(decoded, expanded)
            extract_output(expanded, Path(destination), count, size)
        if count:
            print(f"Reused {count} unchanged assets ({size // 1024} KiB) already on the phone")


if __name__ == "__main__":
    try:
        build(*sys.argv[1:])
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        print(f"Isolated build: {error}", file=sys.stderr)
        sys.exit(1)
