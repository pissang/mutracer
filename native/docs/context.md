# Context API

[mutracer-context.h](../include/mutracer-context.h) is the lower-level C API
under the [engine](engine.md): one context holds one committed scene, one
resolution and one accumulation. Use it for a single fixed-size image, or to
drive sampling with polling jobs. The header documents every call, state and
error.

## Render

`create → commit → render → read_pixels → destroy`:

1. `mt_context_create` (or `mt_context_create_with_backend`).
2. `mt_context_commit` a [binary descriptor](scene-format.md); `mt_scene_encode`
   produces one from a [Scene](scene.md). Width, height and quality flags come
   from the descriptor. `mt_context_commit_with_settings` changes sampling,
   bounces and seed; the defaults differ from the engine's.
3. `mt_context_render` adds samples and blocks until they finish.
4. `mt_context_read_pixels` copies linear HDR, normal or albedo pixels: bottom
   row first, raw per-sample averages.

[examples/minimal-host.c](../examples/minimal-host.c) is a complete program.

## Update

Commit the edited descriptor again. [Supported edits](scene.md#edit-a-scene)
commit incrementally; render settings and resolution changes need full
preparation. Every successful commit restarts accumulation, and a rejected
commit keeps the previous scene.

A full commit prepares on a library thread while the old scene keeps rendering,
but the committing call blocks; commit from a worker to keep a UI responsive.
Old and new resources coexist briefly. `mt_context_cancel_commit` stops it.

## Jobs

Jobs request samples without blocking:

1. `mt_context_submit` records a request; it does no GPU work.
2. Call `mt_job_poll` from any thread to submit bounded batches and observe
   completion. Polling never waits for the GPU but still spends CPU time
   preparing batches, so latency is not fixed.
3. After `mt_job_cancel`, keep polling until the in-flight batch finishes and
   the job reports cancelled or complete.

Completed samples stay accumulated, and a later job continues them. While a job
is active, blocking render, reset, readback and destroy are rejected; a commit
can prepare alongside it and drains it on publication.
[examples/job-host.c](../examples/job-host.c) shows polling from several
threads, cancellation and resuming.

A reported Metal execution error fails the sampling job, even during
cancellation. This check is available on SDK-created queues and through
`Engine::on_metal` or `mt_engine_create_metal`. A host-created wgpu queue
passed to `Engine::on_device` does not expose Metal command-buffer errors.
The host must forward device-loss notifications.

The SDK does not retry execution errors or credit the failed batch. Earlier
counts remain available, but the image may contain partial writes. Commit the
scene again with the Context API or create a new `Render` with the Engine API.

During a [Metal HWRT restart](../README.md#ray-tracing-backends), keep polling
with a positive sample budget. Progress can pause while the renderer rebuilds
previous samples, including those from earlier jobs. A restart also clears the
radiance cache, which can slow other renders sharing it. The retry allowance
resets when a new accumulation starts. Cancelling before the previous samples
have been restored fails the job. Discard the failed accumulation.

Device loss is terminal. On Windows D3D12/Vulkan, wgpu reports the loss through
its callback and the job fails with `MT_ERROR_UNAVAILABLE`. Recreate the
device and engine or context before rendering again.

Large blocking batches use more temporary memory on Metal. Polling with smaller
batches bounds this cost.

## Threads

Calls may come from any thread. Short operations serialize, and an overlapping
call can return `MT_ERROR_BUSY`; retry it. There is no fixed limit on the number
of contexts, but GPU memory is finite.
