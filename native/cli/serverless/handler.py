"""RunPod Serverless worker that renders MuTracer shots with the native CLI."""
from __future__ import annotations

import base64
import json
import os
from pathlib import Path, PurePosixPath
import subprocess
import tempfile
import urllib.request

import runpod
from runpod.serverless.utils import rp_upload

EXAMPLES = Path("/opt/mutracer/examples")
DEFAULT_OUTPUT = {"still": "still.png", "preview": "preview.mp4", "render": "render.mp4"}
OUTPUT_FLAGS = {"-o", "--output", "--keep-frames", "--contact-sheet"}
# /run accepts 10 MB per job; base64 adds a third.
INLINE_LIMIT = 7 * 1024 * 1024
BUCKET_VARS = ("BUCKET_ENDPOINT_URL", "BUCKET_ACCESS_KEY_ID", "BUCKET_SECRET_ACCESS_KEY")


class JobError(Exception):
    pass


def relative(name: str) -> str:
    path = PurePosixPath(name)
    if not name or path.is_absolute() or ".." in path.parts:
        raise JobError(f"{name!r} must be a relative path inside the job directory.")
    return str(path)


def download(url: str, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(url, timeout=120) as response, open(target, "wb") as out:
        while chunk := response.read(1 << 20):
            out.write(chunk)


def prepare(job_input: dict, directory: Path) -> Path:
    for name, url in (job_input.get("files") or {}).items():
        download(url, directory / relative(name))
    sources = [key for key in ("shot", "shotUrl", "example") if key in job_input]
    if len(sources) != 1:
        raise JobError("Give exactly one of shot, shotUrl or example.")
    shot = directory / "shot.json"
    if "shot" in job_input:
        shot.write_text(json.dumps(job_input["shot"]))
    elif "shotUrl" in job_input:
        download(job_input["shotUrl"], shot)
    else:
        example = EXAMPLES / f"{relative(job_input['example'])}.json"
        if not example.is_file():
            names = sorted(p.stem for p in EXAMPLES.glob("*.json"))
            raise JobError(f"Unknown example. Available: {', '.join(names)}.")
        return example
    return shot


def run(job, command: list[str]) -> list[dict]:
    events, total = [], None
    # Warnings go to stderr; a file keeps a full pipe from blocking the renderer.
    stderr = tempfile.TemporaryFile("w+")
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=stderr, text=True)
    for line in process.stdout:
        try:
            event = json.loads(line)
        except ValueError:
            continue
        events.append(event)
        if event.get("event") == "plan":
            total = event.get("cost", {}).get("frames")
        elif event.get("event") == "frame":
            done = sum(e.get("event") == "frame" for e in events)
            runpod.serverless.progress_update(job, f"frame {done}/{total}" if total else f"frame {done}")
    if process.wait() != 0:
        stderr.seek(0)
        detail = next((e for e in reversed(events) if "code" in e and "message" in e), None)
        raise JobError(json.dumps(detail) if detail else stderr.read().strip()[-4000:] or "mutracer failed")
    return events


def deliver(job_id: str, path: Path) -> dict:
    if all(os.environ.get(name) for name in BUCKET_VARS):
        return {"name": path.name, "url": rp_upload.upload_file_to_bucket(path.name, str(path), prefix=job_id)}
    size = path.stat().st_size
    if size > INLINE_LIMIT:
        raise JobError(f"{path.name} is {size} bytes. Set {', '.join(BUCKET_VARS)} to upload outputs.")
    return {"name": path.name, "base64": base64.b64encode(path.read_bytes()).decode()}


def handler(job):
    job_input = job["input"]
    command = job_input.get("command", "still")
    args = [str(a) for a in job_input.get("args", [])]
    try:
        if command not in ("validate", *DEFAULT_OUTPUT):
            raise JobError("command must be validate, still, preview or render.")
        if OUTPUT_FLAGS.intersection(a.split("=")[0] for a in args):
            raise JobError("Set outputs with output and contactSheet, not args.")
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            shot = prepare(job_input, directory)
            if command == "validate":
                events = run(job, ["mutracer", "validate", str(shot)])
                return next(e for e in events if e.get("event") == "validated")
            outputs = [directory / relative(job_input.get("output", DEFAULT_OUTPUT[command]))]
            outputs[0].parent.mkdir(parents=True, exist_ok=True)
            extra = ["-o", str(outputs[0])]
            if command == "preview" and job_input.get("contactSheet"):
                outputs.append(directory / "contact-sheet.png")
                extra += ["--contact-sheet", str(outputs[1])]
            events = run(job, ["mutracer", command, str(shot), *extra, *args])
            return {
                "files": [deliver(job["id"], path) for path in outputs],
                "events": [e for e in events if e.get("event") != "frame"],
            }
    except (JobError, OSError) as error:
        return {"error": str(error)}


if __name__ == "__main__":
    runpod.serverless.start({"handler": handler})
