---
name: mutracer-runpod
description: Render MuTracer shots or scene modules on a remote GPU through a RunPod Serverless endpoint. Use when there is no local GPU, or to render stills, previews and videos on RunPod with RUNPOD_ENDPOINT_ID and RUNPOD_API_KEY.
---

The endpoint runs the [MuTracer serverless worker](../../serverless/README.md).
Read `RUNPOD_ENDPOINT_ID` and `RUNPOD_API_KEY` from the environment. Never
print the key or write it to files, prompts or logs. Author shots as in the
[MuTracer video skill](../mutracer-video/SKILL.md); `mutracer schema` and
`mutracer guide` describe the fields when the CLI is installed.

Use `scripts/runpod_job.py`. It needs only Python 3, submits one job, prints
the status while the job runs, saves returned files and prints the result
without file data.

```sh
python3 scripts/runpod_job.py validate --shot shot.json
python3 scripts/runpod_job.py still --shot shot.json -o out/ -- --size 1280x720 --t 1.5
python3 scripts/runpod_job.py render --shot shot.json --file assets/chair.glb=https://example.com/chair.glb -o out/ -- --spp 128
python3 scripts/runpod_job.py preview --module shot.mjs -o out/
```

1. Validate the shot first. Validation uses no GPU time and reports the frame
   count and pixel samples. Fix errors by their `pointer` and `hint`.
2. Render a small still to check framing and lighting, then a `preview`, then
   the final `render`. Pass CLI options after `--`; the worker sets output
   paths, so do not pass `-o`, `--keep-frames` or `--contact-sheet`.
3. Read `summary`: `ok`, `elapsedMs`, frame counts, `adapter` and `traversal`.
   `device` gives the GPU, driver and resolved settings, and `log` the readable
   report. For shot modules, `frames` lists each frame's `timing`. A failed job exits with status 1 and prints the error, which ends
   with a JSON line holding `code`, `pointer`, `message` and `hint`.

The shot comes from `--shot FILE`, `--shot-url URL` or `--example NAME`.
Assets the shot references by relative path must be public URLs passed as
`--file PATH=URL`; the worker downloads them beside the shot.

A [shot module](../../../../cli/README.md) (`--module FILE` or
`--module-url URL`) builds the scene and animation in JavaScript and renders
with `mutracer-node`. Prefer it for procedural scenes: the request carries only
the code, with no model to upload. The module cannot import packages, only
modules passed with `--file`; use the `THREE`, `load` and `mutracer` objects
that `setup()` receives. Check it locally with `node --check shot.mjs`, then
validate it on the endpoint.

Limits:

- A request is at most 10 MB, so put large shots and assets behind URLs.
- Without a bucket configured on the endpoint, each output file must be under
  about 7 MB. Keep videos short or small, or split them with `--frames A-B`.
- Each job is limited by the endpoint's execution timeout. Split long renders
  with `--frames` and join the MP4s afterwards.
- Workers are billed from start to stop. A cold worker adds about 30 seconds
  before the first frame. Do not resubmit a job that is still queued; the
  script cancels its job when interrupted.
