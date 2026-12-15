"""RunPod Serverless worker that renders MuTracer shots with the native CLI,
or shot modules with mutracer-node."""
from __future__ import annotations

import base64
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import signal
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request

import runpod
from runpod.serverless.utils import rp_upload

EXAMPLES = Path("/opt/mutracer/examples")
DEFAULT_OUTPUT = {"still": "still.png", "preview": "preview.mp4", "render": "render.mp4"}
OUTPUT_FLAGS = {"-o", "--output", "--keep-frames", "--contact-sheet"}
# /run accepts 10 MB per job; base64 adds a third.
INLINE_LIMIT = 7 * 1024 * 1024
BUCKET_VARS = ("BUCKET_ENDPOINT_URL", "BUCKET_ACCESS_KEY_ID", "BUCKET_SECRET_ACCESS_KEY")
USER_AGENT = "MuTracer-Serverless/1.0 (+https://github.com/pissang/mutracer)"
# After the output is encoded only cleanup remains. A process that has not
# exited by then is stopped, so a stuck child cannot hold the GPU worker.
FINISH_TIMEOUT = 60
FINISHED = ("encoded", "summary")


class JobError(Exception):
    pass


def relative(name: str) -> str:
    path = PurePosixPath(name)
    if not name or path.is_absolute() or ".." in path.parts:
        raise JobError(f"{name!r} must be a relative path inside the job directory.")
    return str(path)


def download(url: str, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    # Some asset hosts reject urllib's generic user agent. Identify the worker
    # consistently for shot JSON, binary buffers and textures.
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=120) as response, target.open("wb") as out:
                length = response.headers.get("Content-Length", "")
                while chunk := response.read(1 << 20):
                    out.write(chunk)
                if not length.isdecimal() or out.tell() == int(length):
                    return
                reason = "incomplete response"
        except urllib.error.HTTPError as exc:
            exc.close()
            reason = f"HTTP {exc.code}"
            if exc.code not in (500, 502, 503, 504):
                break
        except (ConnectionError, http.client.IncompleteRead):
            reason = "interrupted connection"
        except (urllib.error.URLError, TimeoutError) as exc:
            reason = type(getattr(exc, "reason", exc)).__name__
            break
        if attempt < 2:
            time.sleep(2 ** attempt)
    # The URL may carry a signed query or a private path.
    raise JobError(f"Download failed for {target.name}: {reason}")


def prepare(job_input: dict, directory: Path) -> tuple[str, Path]:
    """Downloads the job's files and returns the CLI and the shot or module to run."""
    for name, url in (job_input.get("files") or {}).items():
        download(url, directory / relative(name))
    sources = [key for key in ("shot", "shotUrl", "example", "module", "moduleUrl") if key in job_input]
    if len(sources) != 1:
        raise JobError("Give exactly one of shot, shotUrl, example, module or moduleUrl.")
    # Modules sit beside the files, so relative asset paths resolve in the job directory.
    if "module" in job_input:
        module = directory / "shot.mjs"
        module.write_text(job_input["module"])
        return "mutracer-node", module
    if "moduleUrl" in job_input:
        module = directory / "shot.mjs"
        download(job_input["moduleUrl"], module)
        return "mutracer-node", module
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
        return "mutracer", example
    return "mutracer", shot


def status(event: dict) -> str | None:
    """A short job status for the RunPod console, or None to keep the last one."""
    kind = event.get("event")
    if kind == "device":
        adapter = event["adapter"]
        return f"rendering on {adapter['name']} ({adapter['api']})"
    if kind == "progress":
        text = f"{event['percent']}%: {event['framesDone']}/{event['framesTotal']} frames"
        if event.get("etaMs") is not None:
            text += f", about {round(event['etaMs'] / 1000)} s left"
        return text
    if kind == "encoded":
        return "encoded"
    return None


def run(job, command: list[str], finish_timeout: float = FINISH_TIMEOUT) -> tuple[list[dict], list[str]]:
    """Runs mutracer and returns its JSON events and readable log lines."""
    events = []
    finished = threading.Event()
    # The readable log goes to stderr; a file keeps a full pipe from blocking the renderer.
    stderr = tempfile.TemporaryFile("w+")
    # A session of its own lets a stuck run be stopped with all its children.
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=stderr, text=True,
                               start_new_session=True)

    def read() -> None:
        for line in process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            events.append(event)
            if event.get("event") in FINISHED:
                finished.set()
            if message := status(event):
                runpod.serverless.progress_update(job, message)

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    stopped = False
    while reader.is_alive() and not finished.is_set():
        reader.join(1)
    if finished.is_set():
        reader.join(finish_timeout)
        if reader.is_alive():
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass  # The run exited; a process outside it holds the pipe.
            stopped = True
            reader.join(5)
    code = process.wait()
    stderr.seek(0)
    log = stderr.read().splitlines()
    if stopped:
        log.append(f"mutracer: stopped after the output was ready; the process did not exit within {finish_timeout:g} s")
    summary = next((e for e in events if e.get("event") == "summary"), None)
    if code != 0 and not (stopped and (summary is None or summary.get("ok"))):
        # A native error event adds the pointer and hint to the summary's error.
        detail = next((e for e in reversed(events) if "code" in e and "message" in e), None) or (
            summary and summary.get("error"))
        raise JobError(json.dumps(detail) if detail else "\n".join(log)[-4000:] or "mutracer failed")
    return events, [line for line in log if line.startswith("mutracer: ")]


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
            cli, shot = prepare(job_input, directory)
            if command == "validate":
                events, _ = run(job, [cli, "validate", str(shot)])
                return next(e for e in events if e.get("event") == "validated")
            outputs = [directory / relative(job_input.get("output", DEFAULT_OUTPUT[command]))]
            outputs[0].parent.mkdir(parents=True, exist_ok=True)
            extra = ["-o", str(outputs[0])]
            if command == "preview" and job_input.get("contactSheet"):
                outputs.append(directory / "contact-sheet.png")
                extra += ["--contact-sheet", str(outputs[1])]
            events, log = run(job, [cli, command, str(shot), *extra, *args])
            return {
                "files": [deliver(job["id"], path) for path in outputs],
                "summary": next((e for e in events if e.get("event") == "summary"), None),
                "device": next((e for e in events if e.get("event") == "device"), None),
                "log": log,
                "events": [e for e in events if e.get("event") not in ("frame", "progress")],
                "frames": [{k: v for k, v in e.items() if k not in ("event", "path")}
                           for e in events if e.get("event") == "frame"],
            }
    except (JobError, OSError) as error:
        return {"error": str(error)}


if __name__ == "__main__":
    runpod.serverless.start({"handler": handler})
