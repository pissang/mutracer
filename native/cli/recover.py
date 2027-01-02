"""Resume an approved Node Alpha run from its immutable artifacts on a maintainer's machine."""
import argparse
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import tempfile
from zipfile import ZipFile

from publish import NPM, REGISTRY, alpha, candidates, release

REPO = "pissang/mutracer"
ARTIFACTS = {"node-Linux", "node-macOS", "node-Windows"}


def api(path):
    return subprocess.check_output(["gh", "api", f"repos/{REPO}/{path}"])


def authorize(version, run, tag, approvals, jobs):
    alpha(version)
    if (run["event"] != "push" or run["path"] != ".github/workflows/node-release.yml"
            or run["head_branch"] != f"node-v{version}" or run["head_sha"] != tag["object"]["sha"]
            or run["status"] != "completed" or run["conclusion"] != "failure"):
        raise ValueError("Expected a failed Node Alpha run for this exact release tag")
    if not approvals or approvals[0]["state"] != "approved" or not any(
            env["name"] == "npm-node" for env in approvals[0]["environments"]):
        raise ValueError("The npm-node environment has not been approved")
    checks = [job for job in jobs if job["name"].startswith("check (")]
    if len(checks) != len(ARTIFACTS) or any(job["conclusion"] != "success" for job in checks):
        raise ValueError("All platform checks must pass")
    if not any(job["name"] == "publish" and job["conclusion"] == "failure" for job in jobs):
        raise ValueError("Only a failed publish job can be resumed")


def unpack(directory, data, digest):
    if "sha256:" + sha256(data).hexdigest() != digest:
        raise ValueError("GitHub artifact checksum mismatch")
    with ZipFile(BytesIO(data)) as archive:
        for item in archive.infolist():
            if Path(item.filename).name != item.filename or not item.filename.endswith(".tgz"):
                raise ValueError("Unexpected artifact entry")
            with (directory / item.filename).open("xb") as output:
                output.write(archive.read(item))


def recover(version, run_id, directory):
    base = f"actions/runs/{run_id}"
    run = json.loads(api(base))
    authorize(version, run, json.loads(api(f"git/ref/tags/node-v{version}")),
              json.loads(api(base + "/approvals")), json.loads(api(base + "/jobs"))["jobs"])
    artifacts = json.loads(api(base + "/artifacts"))["artifacts"]
    if len(artifacts) != len(ARTIFACTS) or {a["name"] for a in artifacts} != ARTIFACTS:
        raise ValueError("Missing or unexpected Node artifacts")
    if any(a["expired"] for a in artifacts):
        raise ValueError("Original Node artifacts expired")
    for artifact in artifacts:
        unpack(directory, api(f"actions/artifacts/{artifact['id']}/zip"), artifact["digest"])
    return candidates(directory, version)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    parser.add_argument("run_id", type=int)
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    if os.getenv("CI") or os.getenv("GITHUB_ACTIONS"):
        parser.error("Recovery requires local authentication outside CI")
    version = args.version
    alpha(version)
    with tempfile.TemporaryDirectory(prefix="node-alpha-") as work:
        packages = recover(version, args.run_id, Path(work))
        if args.publish:
            subprocess.run([NPM, "whoami", "--registry", REGISTRY], check=True)
        release(packages, version, args.publish)
