#!/usr/bin/env python3
"""Run one MuTracer job on a RunPod Serverless endpoint and save its files.

Reads RUNPOD_ENDPOINT_ID and RUNPOD_API_KEY from the environment.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
import sys
import time
import urllib.error
import urllib.request

API = "https://api.runpod.ai/v2"
DONE = {"COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT"}


def request(path: str, body: dict | None = None) -> dict:
    endpoint = os.environ.get("RUNPOD_ENDPOINT_ID")
    key = os.environ.get("RUNPOD_API_KEY")
    if not endpoint or not key:
        sys.exit("Set RUNPOD_ENDPOINT_ID and RUNPOD_API_KEY.")
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        f"{API}/{endpoint}/{path}",
        data=data,
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        method="GET" if body is None else "POST",
    )
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code < 500:
                sys.exit(f"RunPod returned HTTP {error.code}: {error.read().decode(errors='replace')[:500]}")
            if attempt == 4:
                raise
            time.sleep(2 ** attempt)
        except (urllib.error.URLError, TimeoutError) as error:
            if attempt == 4:
                raise
            print(f"request failed ({error}), retrying", file=sys.stderr)
            time.sleep(2 ** attempt)
    raise AssertionError


def job_input(args: argparse.Namespace) -> dict:
    job = {"command": args.command, "args": args.cli}
    sources = [s for s in (args.shot, args.shot_url, args.example, args.module, args.module_url) if s]
    if len(sources) != 1:
        sys.exit("Give exactly one of --shot, --shot-url, --example, --module or --module-url.")
    if args.module:
        job["module"] = Path(args.module).read_text()
    elif args.module_url:
        job["moduleUrl"] = args.module_url
    elif args.shot:
        job["shot"] = json.loads(Path(args.shot).read_text())
    elif args.shot_url:
        job["shotUrl"] = args.shot_url
    else:
        job["example"] = args.example
    if args.file:
        job["files"] = dict(item.split("=", 1) for item in args.file)
    if args.output_name:
        job["output"] = args.output_name
    if args.contact_sheet:
        job["contactSheet"] = True
    return job


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["validate", "still", "preview", "render"])
    parser.add_argument("--shot", help="Local shot JSON file, sent inline.")
    parser.add_argument("--shot-url", help="Public URL of a shot JSON file.")
    parser.add_argument("--example", help="Bundled example shot, such as turntable.")
    parser.add_argument("--module", help="Local shot module, sent inline and rendered with mutracer-node.")
    parser.add_argument("--module-url", help="Public URL of a shot module.")
    parser.add_argument("--file", action="append", metavar="PATH=URL",
                        help="Asset to download beside the shot or module. Repeat for each file.")
    parser.add_argument("--output-name", help="Output file name, such as shot.exr.")
    parser.add_argument("--contact-sheet", action="store_true", help="For preview, also return a contact sheet.")
    parser.add_argument("-o", "--out", default=".", help="Directory for returned files. Default: current directory.")
    parser.add_argument("--poll", type=float, default=5, help="Seconds between status checks. Default: 5.")
    parser.epilog = "Pass CLI options after --, such as: render --example turntable -- --spp 64"
    argv = sys.argv[1:]
    split = argv.index("--") if "--" in argv else len(argv)
    args = parser.parse_args(argv[:split])
    args.cli = argv[split + 1:]

    job = request("run", {"input": job_input(args)})
    job_id = job["id"]
    print(f"job {job_id}: {job['status']}", file=sys.stderr)
    last = None
    try:
        while True:
            result = request(f"status/{job_id}")
            status, output = result["status"], result.get("output")
            line = f"{status}: {output}" if isinstance(output, str) else status
            if line != last:
                print(line, file=sys.stderr)
                last = line
            if status in DONE:
                break
            time.sleep(args.poll)
    except KeyboardInterrupt:
        request(f"cancel/{job_id}", {})
        sys.exit(f"cancelled job {job_id}")

    output = result.get("output")
    if status != "COMPLETED" or not isinstance(output, dict) or "error" in output:
        error = output.get("error") if isinstance(output, dict) else result.get("error")
        print(error or json.dumps(result), file=sys.stderr)
        sys.exit(1)
    out = Path(args.out)
    for file in output.get("files", []):
        if "base64" in file:
            out.mkdir(parents=True, exist_ok=True)
            path = out / Path(file["name"]).name
            path.write_bytes(base64.b64decode(file.pop("base64")))
            file["path"] = str(path)
    print(json.dumps({k: result.get(k) for k in ("id", "status", "delayTime", "executionTime", "output")}, indent=1))


if __name__ == "__main__":
    main()
