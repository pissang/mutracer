"""Build local CLI distributions from a target-native binary and Node bundle."""
from __future__ import annotations

import argparse
import base64
import csv
from hashlib import sha256
from io import BytesIO, StringIO
import json
from pathlib import Path
import subprocess
import tarfile
import tomllib
import zipfile

ROOT = Path(__file__).resolve().parents[2]
PLATFORMS = {
    "darwin-arm64": ("darwin", "arm64", "macosx_14_0_arm64", "aarch64-apple-darwin"),
    "linux-x64": ("linux", "x64", "linux_x86_64", "x86_64-unknown-linux-gnu"),
    "win32-x64": ("win32", "x64", "win_amd64", "x86_64-pc-windows-msvc"),
}


def native_platform(data):
    if data[:4] == b"\xcf\xfa\xed\xfe" and int.from_bytes(data[4:8], "little") == 0x0100000C:
        return "darwin-arm64"
    if data[:6] == b"\x7fELF\x02\x01" and int.from_bytes(data[18:20], "little") == 62:
        return "linux-x64"
    if data[:2] == b"MZ":
        offset = int.from_bytes(data[0x3C:0x40], "little")
        if data[offset:offset+6] == b"PE\x00\x00\x64\x86":
            return "win32-x64"
    raise ValueError("Expected a 64-bit macOS arm64, Linux x64 or Windows x64 executable.")


def runtime_notices(platform):
    toolchain = ROOT / "native/toolchain"
    pins = json.loads((toolchain / "package.json").read_bytes())["optionalDependencies"]
    compiler, = [name for name in pins if name.startswith(f"@scriptc/cli-{platform}")]
    lib = toolchain / "node_modules" / compiler / "dist/lib"
    manifests = list(lib.glob("runtime-*/runtime-pack.json"))
    if len(manifests) != 1:
        raise ValueError(f"Install the pinned {compiler} toolchain before packaging.")
    package = manifests[0].parent
    manifest = json.loads(manifests[0].read_bytes())
    if manifest["version"] != pins[compiler]:
        raise ValueError(f"Expected {compiler} runtime {pins[compiler]}.")
    files = {}
    for item in manifest["licenses"]:
        path = package / item["path"]
        files[f"scriptc-licenses/{path.name}"] = path.read_bytes()
    return files


def cargo_notice(dep):
    # Some crates publish SPDX metadata but keep the text at the workspace root.
    # Keep the upstream attribution and link each such crate to its bundled terms.
    license_id = dep["license"]
    if not license_id:
        raise ValueError(f"No license found for {dep['name']}")
    if dep["name"] == "meshopt":
        return "native-LICENSES/Meshopt-rs-MIT.txt"
    if dep["name"] == "pulp-wasm-simd-flag":
        return "native-LICENSES/pulp-MIT.txt"
    if dep["repository"] in ("https://github.com/madsmtm/objc2", "http://github.com/SSheldon/rust-dispatch"):
        return "native-LICENSES/objc2-MIT.txt"
    if "Apache-2.0" in license_id.split(" OR ") and " AND " not in license_id:
        return "LICENSES/Apache-2.0.txt"
    return None


def cli_dependencies(metadata):
    # Cargo also reports unrelated workspace members (including the desktop viewer).
    graph = metadata["resolve"]
    nodes = {node["id"]: node for node in graph["nodes"]}
    pending = [graph["root"]]
    seen = set()
    while pending:
        package = pending.pop()
        if package not in seen:
            seen.add(package)
            pending.extend(nodes[package]["dependencies"])
    return (dep for dep in metadata["packages"] if dep["id"] in seen and dep["source"] is not None)


def licenses(target):
    files = {"LICENSE": (ROOT / "LICENSE").read_bytes(),
             "THIRD_PARTY_NOTICES.md": (ROOT / "THIRD_PARTY_NOTICES.md").read_bytes(),
             "NATIVE_NOTICES.md": (ROOT / "native" / "THIRD_PARTY_NOTICES.md").read_bytes()}
    for folder in ("LICENSES", "native/LICENSES"):
        for path in (ROOT / folder).iterdir():
            if path.is_file():
                files[f"{folder.replace('/', '-')}/{path.name}"] = path.read_bytes()
    metadata = subprocess.check_output([
        "cargo", "metadata", "--format-version", "1", "--locked", "--filter-platform", target,
        "--manifest-path", str(ROOT / "native" / "cli" / "Cargo.toml")
    ], text=True)
    for dep in cli_dependencies(json.loads(metadata)):
        directory = Path(dep["manifest_path"]).parent
        names = {p for p in directory.iterdir()
                 if p.is_file() and p.name.upper().startswith(("LICENSE", "COPYING", "NOTICE", "UNLICENSE"))}
        if dep["license_file"]:
            names.add(directory / dep["license_file"])
        if not names:
            base = f"cargo-licenses/{dep['name']}-{dep['version']}"
            notice = cargo_notice(dep)
            attribution = "\n".join([dep["license"], *dep["authors"], dep["repository"] or ""]) + "\n"
            if notice:
                files[f"{base}/LICENSE.txt"] = attribution.encode() + files[notice]
            else:
                files[f"{base}/LICENSE-DECLARATION.txt"] = attribution.encode()
        for path in sorted(names):
            files[f"cargo-licenses/{dep['name']}-{dep['version']}/{path.name}"] = path.read_bytes()
    return files


def tar(path, files):
    with tarfile.open(path, "w:gz") as archive:
        for name, (data, mode) in sorted(files.items()):
            info = tarfile.TarInfo(name)
            info.mode, info.size = mode, len(data)
            archive.addfile(info, BytesIO(data))


def zip_files(path, files):
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for name, (data, mode) in sorted(files.items()):
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = (0o100000 | mode) << 16
            archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)


def encoded(obj):
    return (json.dumps(obj, indent=2) + "\n").encode()


def wheel(path, binary, exe, version, tag, license_files):
    meta = f"mutracer-{version}.dist-info"
    files = {f"mutracer/{item.name}": (item.read_bytes(), 0o644)
             for item in (ROOT / "native" / "python" / "mutracer").glob("*.py")}
    files[f"mutracer/bin/{exe}"] = (binary, 0o755)
    for name, data in license_files.items():
        files[f"{meta}/licenses/{name}"] = (data, 0o644)
    metadata = f"""Metadata-Version: 2.1
Name: mutracer
Version: {version}
Summary: Author and render native MuTracer shots
Requires-Python: >=3.10
License: MIT
Provides-Extra: numpy
Requires-Dist: numpy; extra == "numpy"
Provides-Extra: usd
Requires-Dist: usd-core; extra == "usd"
Description-Content-Type: text/markdown

"""
    readme = (ROOT / "native" / "python" / "README.md").read_bytes()
    files[f"{meta}/METADATA"] = (metadata.encode() + readme, 0o644)
    files[f"{meta}/WHEEL"] = (f"Wheel-Version: 1.0\nGenerator: mutracer-pack\nRoot-Is-Purelib: false\nTag: {tag}\n".encode(), 0o644)
    files[f"{meta}/entry_points.txt"] = (b"[console_scripts]\nmutracer = mutracer.runner:main\n", 0o644)
    report = StringIO(newline="")
    csv_out = csv.writer(report)
    for name, (payload, _) in sorted(files.items()):
        digest = base64.urlsafe_b64encode(sha256(payload).digest()).decode().rstrip("=")
        csv_out.writerow((name, f"sha256={digest}", len(payload)))
    csv_out.writerow((f"{meta}/RECORD", "", ""))
    files[f"{meta}/RECORD"] = (report.getvalue().encode(), 0o644)
    zip_files(path, files)


def npm(out, binary, exe, wrapper, platform, os_name, arch, bundle, license_files, runtime):
    wrapper = wrapper.copy()
    public = {"license": "MIT", "publishConfig": {"access": "public"},
              "repository": {"type": "git", "url": "git+https://github.com/pissang/mutracer.git",
                             "directory": "cli"}}
    package_name, version = wrapper["name"], wrapper["version"]
    archive = package_name.removeprefix("@").replace("/", "-")
    native_manifest = {"name": f"{package_name}-{platform}", "version": version, **public,
                       "description": "Native MuTracer binary", "os": [os_name],
                       "cpu": [arch],
                       "bin": {"mutracer": f"bin/{exe}"}}
    native = {f"package/{name}": (data, 0o644) for name, data in license_files.items()}
    if os_name == "linux":
        native_manifest["libc"] = ["glibc"]
    if os_name == "win32":
        if not runtime:
            raise ValueError("Use native:cli:package to stage the Windows runtime and notices.")
        for path in runtime.rglob("*"):
            if path.is_file():
                native[f"package/{path.relative_to(runtime).as_posix()}"] = (path.read_bytes(), 0o644)
    weights = ROOT / "oidn" / "weights"
    for path in [weights / name for name in ("LICENSE.txt", "rt_hdr_calb_cnrm_large.tza",
                                            "rt_alb_large.tza", "rt_nrm_large.tza")]:
        native[f"package/weights/{path.name}"] = (path.read_bytes(), 0o644)
    native["package/package.json"] = (encoded(native_manifest), 0o644)
    native[f"package/bin/{exe}"] = (binary, 0o755)
    tar(out / f"{archive}-{platform}-{version}.tgz", native)

    source = ROOT / "cli"
    wrapper.update(public)
    wrapper.pop("private", None)
    wrapper.pop("scripts", None)
    wrapper.pop("devDependencies", None)
    wrapper["optionalDependencies"] = {f"{package_name}-{item}": version for item in PLATFORMS}
    # Only the platform package contains native code. Keep the wrapper independent of Cargo's target.
    files = {f"package/{name}": (data, 0o644) for name, data in license_files.items()
             if name in ("LICENSE", "THIRD_PARTY_NOTICES.md") or name.startswith("LICENSES/")}
    files["package/package.json"] = (encoded(wrapper), 0o644)
    files["package/dist/main.mjs"] = (bundle.read_bytes(), 0o755)
    repo = b"https://github.com/pissang/mutracer/blob/dev/"
    for name in wrapper["files"]:
        if name in ("examples", "dist/main.mjs"):
            continue
        path = bundle.parent / Path(name).name if name.startswith("dist/") else source / name
        data = path.read_bytes()
        if name == "README.md":
            data = data.replace(b"](../docs/animation.md)", b"](animation.md)").replace(b"](../", b"](" + repo)
        files[f"package/{name}"] = (data, 0o644)
    guide = (ROOT / "docs/animation.md").read_bytes()
    files["package/animation.md"] = (guide.replace(b"](../cli/README.md", b"](README.md").replace(b"](../cli/skills/", b"](skills/").replace(b"](../", b"](" + repo), 0o644)
    files["package/skills/mutracer-video/SKILL.md"] = ((ROOT / "native/cli/skills/mutracer-video/SKILL.md").read_bytes(), 0o644)
    for item in (source / "examples").iterdir():
        if item.is_file():
            data = item.read_bytes()
            if item.name == "turntable.js":
                data = data.replace(b"../../examples/assets/chess.glb", b"./assets/chess.glb")
            files[f"package/examples/{item.name}"] = (data, 0o644)
    files["package/examples/assets/chess.glb"] = ((ROOT / "examples" / "assets" / "chess.glb").read_bytes(), 0o644)
    tar(out / f"{archive}-{version}.tgz", files)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--windows-runtime", type=Path)
    parser.add_argument("--bundle", type=Path, default=ROOT / "cli" / "dist" / "main.mjs")
    parser.add_argument("-o", "--output", required=True, type=Path)
    args = parser.parse_args()
    binary = args.binary.read_bytes()
    platform = native_platform(binary)
    os_name, arch, wheel_platform, target = PLATFORMS[platform]
    exe = "mutracer.exe" if os_name == "win32" else "mutracer"
    license_files = licenses(target)
    license_files.update(runtime_notices(platform))
    name = "mutracer"
    version = tomllib.loads((ROOT / "native" / "python" / "pyproject.toml").read_text())["project"]["version"]
    wrapper = json.loads((ROOT / "cli" / "package.json").read_text())
    if version != wrapper["version"]:
        raise ValueError("Python and npm package versions differ.")
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=True)
    tag = f"py3-none-{wheel_platform}"
    wheel(out / f"{name}-{version}-{tag}.whl", binary, exe, version, tag, license_files)
    npm(out, binary, exe, wrapper, platform, os_name, arch, args.bundle, license_files, args.windows_runtime)
    prefix=f"mutracer-cli-{version}-{platform}"
    files={f"{prefix}/{name}": (data, 0o644) for name,data in license_files.items()}
    files[f"{prefix}/{exe}"]=(binary,0o755)
    files[f"{prefix}/guide.md"]=((ROOT / "native" / "cli" / "guide.md").read_bytes(),0o644)
    files[f"{prefix}/shot-1.schema.json"]=((ROOT / "native" / "cli" / "schema" / "mutracer-shot-v1.json").read_bytes(),0o644)
    for item in (ROOT / "native" / "cli" / "examples").iterdir():
        if item.is_file():
            data=item.read_bytes()
            if item.name=="turntable.json":
                data=data.replace(b"../../../examples/assets/chess.glb",b"./assets/chess.glb")
            files[f"{prefix}/examples/{item.name}"]=(data,0o644)
    files[f"{prefix}/examples/assets/chess.glb"]=((ROOT / "examples" / "assets" / "chess.glb").read_bytes(),0o644)
    for item in (ROOT / "native" / "cli" / "skills" / "mutracer-video").glob("*.md"):
        files[f"{prefix}/skills/mutracer-video/{item.name}"]=(item.read_bytes(),0o644)
    if os_name == "win32":
        zip_files(out / f"{prefix}.zip",files)
    else:
        tar(out / f"{prefix}.tar.gz",files)
    print(json.dumps({"platform":platform,"binaryBytes":len(binary),"output":str(out)}))


if __name__ == "__main__":
    main()
