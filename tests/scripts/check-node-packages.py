"""Check release tarballs with npm in an empty consumer, without publishing anything."""
import argparse
import base64
from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
from threading import Thread
from urllib.parse import quote, unquote
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "native/cli"))
from pack import PLATFORMS, native_platform

SOURCE = json.loads((ROOT / "cli/package.json").read_text())
NAME, VERSION = SOURCE["name"], SOURCE["version"]
NATIVE = {f"{NAME}-{key}": VERSION for key in PLATFORMS}
HOST = subprocess.check_output(["node", "-p", "process.platform+'-'+process.arch"], text=True).strip()
LOCAL = f"{NAME}-{HOST}"
NPM = shutil.which("npm.cmd" if os.name == "nt" else "npm")


def check(ok, message):
    if not ok:
        raise ValueError(message)


def inspect_package(path):
    with tarfile.open(path) as archive:
        def read(name):
            return archive.extractfile("package/" + name).read()

        manifest = json.loads(read("package.json"))
        name = manifest["name"]
        check(manifest["version"] == VERSION, f"Wrong version in {path}")
        check(not manifest.get("private") and manifest["publishConfig"]["access"] == "public",
              f"Cannot publish {name} publicly")
        check(read("LICENSE") == (ROOT / "LICENSE").read_bytes() and read("THIRD_PARTY_NOTICES.md"),
              f"Missing notices in {name}")
        for entry in manifest["bin"].values():
            check(archive.getmember("package/" + entry.removeprefix("./")).mode & 0o111,
                  f"Non-executable bin in {name}")
        if name == NAME:
            check(manifest["optionalDependencies"] == NATIVE, "Incorrect platform dependencies")
            check(not manifest.get("scripts") and not manifest.get("devDependencies"), "Unexpected build metadata")
            for item in SOURCE["files"]:
                if item != "examples":
                    check(read(item), item)
            check(not any(f.lower().endswith(".glb") for f in archive.getnames()), "Unexpected bundled GLB")
            check(sum(f.endswith(".mtlx") for f in archive.getnames()) == 45, "Wrong MaterialX catalog")
            for item in ["animation.md", "skills/mutracer-video/SKILL.md", "examples/crema.mjs",
                         "LICENSES/Float16-MIT.txt", "LICENSES/OIDNWeb-MIT.txt"]:
                check(read(item), item)
        else:
            check(name in NATIVE, f"Unexpected package {name}")
            target = name.removeprefix(NAME + "-")
            system, cpu, *_ = PLATFORMS[target]
            check(manifest["os"] == [system] and manifest["cpu"] == [cpu], f"Wrong target {name}")
            check(native_platform(read(manifest["bin"]["mutracer"])) == target, f"Wrong executable in {name}")
            if system == "linux":
                check(manifest["libc"] == ["glibc"], "Linux requires glibc")
            if system == "win32":
                for dll in ("dxcompiler", "dxil", "msvcp140", "vcruntime140"):
                    check(read(f"bin/{dll}.dll"), dll)
                for notice in ("DXC/LICENSE-LLVM.txt", "DXC/LICENSE-MS.txt", "DXC/LICENSE-MIT.txt", "MSVC/RUNTIME.txt"):
                    check(read("licenses/" + notice), notice)
            for file in ("LICENSE.txt", "rt_hdr_calb_cnrm_large.tza", "rt_alb_large.tza", "rt_nrm_large.tza"):
                check(read("weights/" + file) == (ROOT / "oidn/weights" / file).read_bytes(), file)
            check(read("scriptc-licenses/scriptc-runtime.txt"), "Missing scriptc runtime license")
            declarations = [f for f in archive.getnames() if f.endswith("/LICENSE-DECLARATION.txt")]
            if declarations:
                raise ValueError(f"Review and supply Cargo license texts for {declarations}")
    print(name, VERSION, path.stat().st_size, hashlib.sha256(path.read_bytes()).hexdigest(), flush=True)
    return manifest


@contextmanager
def registry(packages):
    # Serve actual candidates plus the locked Three.js peer. No fallback to a public registry.
    routes = {}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            key = unquote(self.path[1:])
            if key not in routes:
                self.send_error(404)
                return
            payload = routes[key]
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream" if key.endswith(".tgz") else "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        url = f"http://127.0.0.1:{server.server_port}"
        for manifest, path in packages:
            name, version = manifest["name"], manifest["version"]
            routes[path.name] = data = path.read_bytes()
            dist = {"tarball": f"{url}/{path.name}", "integrity": integrity(data)}
            routes[name] = json.dumps({"name": name, "dist-tags": {"latest": version},
                                       "versions": {version: dict(manifest, dist=dist)}}).encode()
        # A single-host build has no foreign binaries. Serve metadata only so npm
        # can lock the other optional targets. Any attempt to fetch them still fails.
        for target, (system, cpu, *_) in PLATFORMS.items():
            name = f"{NAME}-{target}"
            if name != LOCAL and name not in routes:
                info = {"name": name, "version": VERSION, "os": [system], "cpu": [cpu],
                        "dist": {"tarball": f"{url}/unavailable-{target}.tgz"}}
                routes[name] = json.dumps({"name": name, "dist-tags": {"latest": VERSION},
                                           "versions": {VERSION: info}}).encode()
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield url
        finally:
            server.shutdown()
            thread.join()


def integrity(data):
    return "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()


def smoke(work, url, gpu, missing=False):
    work.mkdir()
    (work / "package.json").write_text("{}")
    config = work / "empty.npmrc"
    config.touch()
    env = {k: v for k, v in os.environ.items() if not k.lower().startswith("npm_config_")
           and k not in ("MUTRACER_BIN", "MUTRACER_OIDN_WEIGHTS", "NODE_PATH")}
    env.update(npm_config_registry=url, npm_config_userconfig=str(config), npm_config_cache=str(work / "cache"),
               npm_config_audit="false", npm_config_fund="false", npm_config_fetch_retries="0")
    def run(*args, **kw):
        return subprocess.run(args, cwd=work, env=env, text=True, **kw)

    run(NPM, "install", f"{NAME}@{VERSION}", check=True)
    base = work / "node_modules"
    wrapper = base / NAME
    shot = wrapper / "examples/assembly.mjs"
    cli = [NPM, "exec", "--offline", "--", "mutracer-node"]
    validate = [*cli, "validate", str(shot), "--preset", "draft"]
    if missing:
        run(*cli, "guide", "skill", check=True, capture_output=True)
        result = run(*cli, "doctor", "--json", capture_output=True)
        report = json.loads(result.stdout)
        check(result.returncode == report["exitCode"] == 3 and
              f"npm install {LOCAL}@{VERSION}" in report["checks"]["native"]["detail"], result.stdout)
        result = run(*validate, capture_output=True)
        check(result.returncode and f"npm install {LOCAL}@{VERSION}" in result.stderr, result.stderr)
        print("Missing platform reported with exact repair command")
        return
    lock = json.loads((work / "package-lock.json").read_bytes())["packages"]
    for target in NATIVE:
        check(lock["node_modules/" + target]["version"] == VERSION, f"Missing lock entry for {target}")
    run(NPM, "ci", "--offline", check=True)
    check({key for key in NATIVE if (base / key).exists()} == {LOCAL}, "Incorrect platform selection")
    run(*validate, check=True)
    shutil.copyfile(ROOT / "tests/scripts/node-consumer.mjs", work / "consumer.mjs")
    run("node", "consumer.mjs", VERSION, check=True)
    run(*cli, "validate", wrapper / "examples/crema.mjs", "--preset", "draft", check=True)
    run(*cli, "init", "my-scene", check=True)
    project = work / "my-scene"
    check({p.name for p in project.iterdir()} == {"package.json", "scene.mjs", "materials.mjs", "materials"},
          "Unexpected project files")
    library = wrapper / "skills/mutracer-render/assets/studio/materials"
    check({p.name: p.read_bytes() for p in (project / "materials").iterdir()} ==
          {p.name: p.read_bytes() for p in library.iterdir()}, "Incomplete material library")
    run(*cli, "validate", project / "scene.mjs", "--preset", "draft", check=True)
    run(*cli, "validate", project / "materials/swatches.mjs", "--set", "collection=surface-metal", check=True)
    run(*cli, "validate", wrapper / "examples/turntable.js", check=True)
    shutil.copyfile(ROOT / "examples/assets/chess.glb", work / "model.glb")
    run(*cli, "validate", "model.glb", "--motion", "turntable",
        "--duration", "5", "--preset", "balanced", check=True)
    if gpu:
        report = json.loads(run(*cli, "doctor", "--json", check=True, capture_output=True).stdout)
        for key in ("native", "weights", "gpu", "video"):
            check(report["checks"][key]["status"] == "ok", report)
        for output, options in [("demo.png", []), ("demo.mp4", ["--preset", "draft", "--frames", "0-2"])]:
            result = run(*cli, "demo", "--size", "320x180", *options, "-o", output, check=True, capture_output=True)
            events = [json.loads(line) for line in result.stdout.splitlines()]
            check(Path(events[0]["shot"]).name == "crema.mjs", "Incorrect demo scene")
            check(events[-1]["ok"] and not events[-1]["warnings"] and (work / output).stat().st_size > 0,
                  result.stderr)
        example = (wrapper / "animation.md").read_text(encoding="utf8").split("```js\n", 1)[1].split("```", 1)[0]
        (work / "render.mjs").write_text(example, encoding="utf8")
        run("node", "render.mjs", check=True)
        run("node", ROOT / "tests/scripts/check-node-media.mjs", check=True)
        # Run the skill against an existing GLB, without a modeling tool.
        for file in ("render.mjs", "sculta.mjs"):
            shutil.copyfile(wrapper / "skills/mutracer-render/assets" / file, work / file)
        run("node", "render.mjs", "product.png", "1", check=True)
        check((work / "product.png").stat().st_size > 0, "Empty GLB render")
        run(*cli, "still", shot, "--t", "0", "--size", "320x180", "--spp", "1", "-o", "agent.png", check=True)
        check((work / "agent.png").stat().st_size > 0, "Empty CLI still")
    # TypeScript NodeNext resolves Three.js via a sibling @types directory.
    run("node", "-e", "require('node:fs').symlinkSync(process.argv[1], 'node_modules/@types', 'junction')",
        (ROOT / "node_modules/@types").resolve(), check=True)
    for ext in ("mts", "cts"):
        (work / f"test.{ext}").write_text(
            "import {validateVideo,renderImage,renderVideo} from '@meimu/mutracer-node';"
            "import {Scene,PerspectiveCamera} from 'three';"
            "const shot={scene:new Scene(),camera:new PerspectiveCamera(),duration:1};"
            "validateVideo(shot);renderImage({...shot,output:'a.png'});renderVideo({...shot,output:'a.mp4'});")
    run("node", ROOT / "node_modules/typescript/bin/tsc", "--strict", "--noEmit", "--module", "nodenext",
        "--target", "es2022", "--types", "three",
        "test.mts", "test.cts", check=True)
    # Remove the type junction before npm cleans node_modules on Windows.
    run("node", "-e", "require('node:fs').unlinkSync('node_modules/@types')", check=True)
    run(NPM, "ci", "--offline", "--omit=optional", check=True)
    result = run(*validate, capture_output=True)
    check(result.returncode and f"npm install {LOCAL}@{VERSION}" in result.stderr, result.stderr)
    print("Checked --omit=optional diagnostic")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--all", action="store_true", help="Require exactly one wrapper and all native packages")
    parser.add_argument("--gpu", action="store_true", help="Run the packaged PNG and MP4 example")
    parser.add_argument("--published", choices=["platforms", "all"], help="Compare public npm integrity before proceeding")
    args = parser.parse_args()
    packages = [(inspect_package(path), path) for path in args.directory.glob("*.tgz")]
    names = {manifest["name"] for manifest, _ in packages}
    expected = {NAME, *NATIVE} if args.all or args.published else {NAME, LOCAL}
    check(names == expected and len(packages) == len(names), f"Expected {expected}, found {names} (check duplicates)")
    public = "https://registry.npmjs.org/"
    if args.published:
        for manifest, path in packages:
            name = manifest["name"]
            if name == NAME and args.published == "platforms":
                continue
            # Anonymous GETs check visibility and actual download availability,
            # even if the publisher has private access or a populated npm cache.
            with urlopen(f"{public}{quote(name, safe='@')}/{VERSION}", timeout=30) as response:
                dist = json.load(response)["dist"]
            expected_hash = integrity(path.read_bytes())
            check(dist["integrity"] == expected_hash, f"Registry mismatch for {name}")
            check(dist["tarball"].startswith(public), f"Unexpected registry for {name}")
            with urlopen(dist["tarball"], timeout=120) as response:
                check(integrity(response.read()) == expected_hash, f"Download mismatch for {name}")
            print(f"Verified public download of {name}@{VERSION}")
    with tempfile.TemporaryDirectory(prefix="mutracer-npm-") as directory:
        root = Path(directory)
        if args.published == "all":
            smoke(root / "public", public, args.gpu)
            return
        three = ROOT / "node_modules/three"
        peer = root / "three.tgz"
        with tarfile.open(peer, "w:gz", compresslevel=1) as archive:
            archive.add(three, arcname="package")
        packages.append((json.loads((three / "package.json").read_text()), peer))
        with registry(packages) as url:
            smoke(root / "consumer", url, args.gpu)
        with registry([(m, p) for m, p in packages if m["name"] != LOCAL]) as url:
            smoke(root / "missing", url, False, missing=True)


if __name__ == "__main__":
    main()
