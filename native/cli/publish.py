"""Release the reviewed Node tarballs. Only the protected tag job can upload."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import urlopen

from pack import PLATFORMS

NPM = shutil.which("npm.cmd" if os.name == "nt" else "npm") or "npm"
REGISTRY = "https://registry.npmjs.org/"
NAME = "@meimu/mutracer-node"
# First visibility of the tarball and the install index can be minutes apart.
POLL_SECONDS = 10
POLL_ATTEMPTS = 1 + 600 // POLL_SECONDS
NUMBER = r"(?:0|[1-9][0-9]*)"


def alpha(version):
    if not re.fullmatch(rf"{NUMBER}\.{NUMBER}\.{NUMBER}-alpha\.{NUMBER}", version):
        raise ValueError("Expected X.Y.Z-alpha.N")
    return tuple(map(int, re.split(r"\.|-alpha\.", version)))


def integrity(data):
    return "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()


def candidates(directory, version):
    native = {f"{NAME}-{platform}": version for platform in PLATFORMS}
    packages = {}
    for path in directory.glob("*.tgz"):
        with tarfile.open(path) as archive:
            manifest = json.load(archive.extractfile("package/package.json"))
        name = manifest["name"]
        if name in packages or manifest["version"] != version:
            raise ValueError(f"Duplicate package or wrong version in {path}")
        if name == NAME and manifest["optionalDependencies"] != native:
            raise ValueError("Wrapper does not pin all three native packages")
        packages[name] = (path, integrity(path.read_bytes()))
    if set(packages) != {NAME, *native}:
        raise ValueError("Expected exactly the wrapper and three platform packages")
    return packages


def metadata(name):
    with urlopen(REGISTRY + quote(name, safe="@"), timeout=30) as response:
        return json.load(response)


def verify(name, version, digest, latest):
    # Wait for the full packument used by npm install, not just the version endpoint.
    for attempt in range(POLL_ATTEMPTS):
        try:
            info = metadata(name)
            tags = info["dist-tags"]
            if tags.get("latest") != latest:
                raise ValueError(f"latest changed for {name}")
            if version in info["versions"] and tags.get("alpha") == version:
                dist = info["versions"][version]["dist"]
                if dist["integrity"] != digest or not dist["tarball"].startswith(REGISTRY):
                    raise ValueError(f"Registry mismatch for {name}")
                with urlopen(dist["tarball"], timeout=120) as response:
                    if integrity(response.read()) != digest:
                        raise ValueError(f"Download mismatch for {name}")
                print(f"Verified {name}@{version}", flush=True)
                return
        except HTTPError as error:
            if error.code not in (404, 429) and error.code < 500:
                raise
        except (TimeoutError, URLError):
            pass
        if attempt + 1 < POLL_ATTEMPTS:
            time.sleep(POLL_SECONDS)
    raise TimeoutError(f"{name}@{version} did not become visible")


def release(packages, version, upload):
    target = alpha(version)
    existing = {}
    latest = {}
    # Preflight all names before the first write. A failed job can reuse its artifacts.
    for name, (_, digest) in packages.items():
        info = metadata(name)
        tags = info["dist-tags"]
        latest[name] = tags["latest"]
        if "alpha" in tags and alpha(tags["alpha"]) > target:
            raise ValueError(f"Refusing to move alpha backwards for {name}")
        existing[name] = version in info["versions"]
        if existing[name] and (info["versions"][version]["dist"]["integrity"] != digest
                               or tags.get("alpha") != version):
            raise ValueError(f"Conflicting release of {name}@{version}")
    for group in (sorted(set(packages) - {NAME}), [NAME]):
        for name in group:
            path, _ = packages[name]
            if not existing[name]:
                subprocess.run([NPM, "publish", str(path.resolve()), "--tag", "alpha", "--access", "public",
                                "--registry", REGISTRY, "--ignore-scripts", *([] if upload else ["--dry-run"])],
                               check=True)
        if upload:
            for name in group:
                verify(name, version, packages[name][1], latest[name])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    parser.add_argument("directory", type=Path, nargs="?")
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    alpha(args.version)
    if args.publish and (os.getenv("GITHUB_EVENT_NAME") != "push"
                         or os.getenv("GITHUB_REF") != "refs/tags/node-v" + args.version
                         or os.getenv("GITHUB_REPOSITORY") != "pissang/mutracer"
                         or not os.getenv("ACTIONS_ID_TOKEN_REQUEST_URL")):
        parser.error("Publishing requires the matching GitHub Actions tag and OIDC")
    if args.directory:
        release(candidates(args.directory, args.version), args.version, args.publish)
