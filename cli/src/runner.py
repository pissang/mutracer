"""Execute one trusted MuTracer job in a Linux GPU runtime."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile


def prepare(root, job):
    env = os.environ.copy()
    env["DEBIAN_FRONTEND"] = "noninteractive"

    def run(*args):
        proc = subprocess.run(args, cwd=root, env=env, text=True,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        if proc.returncode:
            raise RuntimeError(proc.stdout[-2000:])
        return proc.stdout

    if not shutil.which("nvidia-smi"):
        raise RuntimeError("Choose an NVIDIA GPU runtime.")
    name = run("nvidia-smi", "--query-gpu=name", "--format=csv,noheader").strip()
    print("Assigned GPU", name, flush=True)
    if not re.search(r"\b" + re.escape(job["gpu"]) + r"\b", name, re.I):
        raise RuntimeError(f"Expected {job['gpu']}, got {name}. No render started.")

    packages = ["libvulkan1", "vulkan-tools"]
    if job["command"] == "render":
        packages.append("ffmpeg")
    if not shutil.which("npm"):
        packages.append("npm")
    run("apt-get", "-qq", "update")
    run("apt-get", "-qq", "install", "-y", *packages)
    # Some GPU containers mount driver libraries without registering their vendor.
    drivers = [Path(d) for d in ("/usr/lib64-nvidia", "/usr/lib/x86_64-linux-gnu",
                                 "/usr/local/nvidia/lib64")]
    for key, lib in [("VK_ICD_FILENAMES", "libGLX_nvidia.so.0"),
                     ("__EGL_VENDOR_LIBRARY_FILENAMES", "libEGL_nvidia.so.0")]:
        path = next((p / lib for p in drivers if (p / lib).exists()), None)
        if path is not None:
            icd = {"library_path": str(path)}
            if key == "VK_ICD_FILENAMES":
                icd["api_version"] = "1.3.0"
            config = root / (key + ".json")
            config.write_text(json.dumps({"file_format_version": "1.0.0", "ICD": icd}))
            env[key] = str(config)
    env["WGPU_BACKEND"] = "vulkan"
    vk = run("vulkaninfo")
    if not re.search(r"deviceName\s*=.*\b" + re.escape(job["gpu"]) + r"\b", vk, re.I):
        raise RuntimeError("Vulkan cannot see the requested GPU.")
    npm = ["npm", "install", "--no-audit", "--no-fund", "--include=optional"]
    if int(run("node", "-p", "process.versions.node.split('.')[0]")) < 22:
        run(*npm, "node@22")
    env["PATH"] = str(root / "node_modules/.bin") + os.pathsep + env["PATH"]
    run(*npm, "three@0.185.1", "@meimu/mutracer-node-linux-x64@" + job["version"])
    env["MUTRACER_BIN"] = str(root / "node_modules/@meimu/mutracer-node-linux-x64/bin/mutracer")
    return env


def restore(scene, job):
    for name, width in job["planes"].items():
        path = (scene / name).resolve()
        if not path.is_relative_to(scene.resolve()):
            raise ValueError("Invalid asset path.")
        with path.open("r+b") as asset:
            while data := asset.read(job["blockSize"]):
                count, tail = divmod(len(data), width)
                if tail:
                    raise ValueError("Truncated binary asset.")
                block = bytearray(len(data))
                for lane in range(width):
                    block[lane::width] = data[lane * count:(lane + 1) * count]
                asset.seek(-len(data), os.SEEK_CUR)
                asset.write(block)


def sync_assets(scene, assets, cache):
    cache.mkdir(parents=True, exist_ok=True)
    for name, digest in assets.items():
        path = (scene / name).resolve()
        if not path.is_relative_to(scene.resolve()) or not re.fullmatch("[0-9a-f]{64}", digest):
            raise ValueError("Invalid cached asset.")
        saved = cache / digest
        hit = not path.exists()
        if hit:
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(saved, path)
        with path.open("rb") as asset:
            check = hashlib.sha256()
            for data in iter(lambda: asset.read(1024 * 1024), b""):
                check.update(data)
        if check.hexdigest() != digest:
            if hit:
                saved.unlink(missing_ok=True)
            raise ValueError(f"Asset changed or cache corrupted. Retry the job: {name}")
        if not hit:
            with tempfile.NamedTemporaryFile(dir=cache, delete=False) as temp:
                try:
                    with path.open("rb") as asset:
                        shutil.copyfileobj(asset, temp)
                    temp.close()
                    Path(temp.name).replace(saved)
                finally:
                    Path(temp.name).unlink(missing_ok=True)


def render(archive, destination, setup=prepare, overrides=None, cache=None):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        with tarfile.open(archive, "r:gz") as tar:
            if any(not (m.isfile() or m.isdir()) for m in tar):
                raise ValueError("Only directories and regular files are allowed.")
            tar.extractall(root, filter="data")
        job = json.loads((root / "job.json").read_text())
        restore(root / "scene", job)
        if cache is not None:
            sync_assets(root / "scene", job["assets"], cache)
        for key, value in (overrides or {}).items():
            if value.strip():
                prefix = f"--{key}="
                job["args"] = [a for a in job["args"] if not a.startswith(prefix)]
                job["args"].append(prefix + value.strip())
        env = setup(root, job)
        output = destination / ("result.png" if job["command"] == "still" else "result.mp4")
        args = ["node", "dist/main.mjs", job["command"], job["entry"], *job["args"], "-o", str(output)]
        with (destination / "events.jsonl").open("w") as events:
            subprocess.run(args, cwd=root, env=env, stdout=events, check=True)
        summary = json.loads((destination / "events.jsonl").read_text().splitlines()[-1])
        if not summary["ok"] or not output.stat().st_size:
            raise RuntimeError("Missing render output.")
        print(summary["adapter"], summary["traversal"], summary["elapsedMs"], "ms", flush=True)
        return output
