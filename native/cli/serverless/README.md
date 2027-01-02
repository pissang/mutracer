# MuTracer on RunPod Serverless

`ghcr.io/pissang/mutracer-serverless` runs the [MuTracer CLI](../README.md)
and [`mutracer-node`](../../../cli/README.md) as a RunPod Serverless worker. Workers start for queued jobs and stop when
idle, so you pay only while they start, render and wait for the idle
timeout.

## Create an endpoint

1. In RunPod, create a Serverless endpoint from a Docker image and enter
   `ghcr.io/pissang/mutracer-serverless:VERSION`. Pin an exact version or
   digest, as for the [CLI image](../README.md#run-in-a-linux-gpu-container).
2. Choose GPU classes with at least 24 GB, in order of preference. Selecting
   several classes keeps jobs from waiting when one class has no free GPUs.
3. Raise the execution timeout above the longest render you plan to run.
   The default is 600 seconds.
4. To get outputs larger than about 7 MB, such as most videos, set
   `BUCKET_ENDPOINT_URL`, `BUCKET_ACCESS_KEY_ID` and
   `BUCKET_SECRET_ACCESS_KEY` for an S3-compatible bucket.

## Send a job

```sh
curl -X POST https://api.runpod.ai/v2/ENDPOINT_ID/run \
  -H "Authorization: Bearer $RUNPOD_API_KEY" -H "Content-Type: application/json" \
  -d '{"input": {"command": "still", "example": "turntable", "args": ["--size", "640x360", "--t", "0.5"]}}'
```

Poll `https://api.runpod.ai/v2/ENDPOINT_ID/status/JOB_ID` with the same
header. For coding agents, the [RunPod skill](../skills/mutracer-runpod/SKILL.md)
wraps submitting, polling and saving files in one script.

| Input | Meaning |
| --- | --- |
| `command` | `validate`, `still` (default), `preview` or `render`. |
| `shot` | Shot JSON object. Give exactly one of `shot`, `shotUrl`, `example`, `module` and `moduleUrl`. |
| `shotUrl` | URL of a shot JSON file. |
| `example` | A bundled sample shot: `gltf-animation`, `material-sweep`, `materialx-growth`, `temporal-orbit` or `turntable`. |
| `module` | Source text of a shot module, rendered with `mutracer-node`. |
| `moduleUrl` | URL of a shot module. |
| `files` | Object mapping relative paths to URLs. Each file is downloaded beside the shot or module before rendering, so it can reference glTF, textures and MaterialX by those paths. |
| `args` | CLI options as a list of strings, such as `["--spp", "32"]`. See `mutracer <command> --help` or `mutracer-node --help`. Output paths are set by the worker. |
| `output` | Output file name. Defaults to `still.png`, `preview.mp4` or `render.mp4`. Use an `.exr` name with `--format exr`. |
| `contactSheet` | For `preview`, also return `contact-sheet.png`. |

A [shot module](../../../cli/README.md) builds the scene and its animation
in code, so a procedural scene needs no uploaded model, and a job sends only
a few kilobytes of JavaScript. The module runs in Node on the worker. It
cannot import packages, only modules passed in `files`: use the `THREE`,
`load` and `mutracer` objects that `setup()` receives, and load models and
textures from `files`.

```sh
jq -n --rawfile module shot.mjs \
  '{input: {command: "still", module: $module, args: ["--size", "640x360"]}}' > job.json
curl -X POST https://api.runpod.ai/v2/ENDPOINT_ID/run \
  -H "Authorization: Bearer $RUNPOD_API_KEY" -H "Content-Type: application/json" -d @job.json
```

`validate` returns the CLI's `validated` event. The other commands return
`files`, each with `name` and either `url` (a bucket link valid for 7 days)
or `base64`; `summary`, with timing, frame counts, GPU and traversal;
`device`, with the GPU, its driver and the resolved settings; `log`, the
readable report lines; and `events`, the other CLI events. While a job runs,
its status shows the GPU and then the progress with the time left. A failed
job returns `error`.

## Limits

- Requests to `/run` are limited to 10 MB. Put large shots and assets
  behind `shotUrl` and `files`.
- Without a bucket, outputs over about 7 MB fail with an error.
- Each job renders in a temporary directory. Frames are not kept between
  jobs, so an interrupted render starts over.
- A cold worker downloads the image and compiles GPU pipelines before its
  first frame, which adds time to the first job.
