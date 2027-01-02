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

1. Call `mt_context_submit` to request samples without dispatching GPU work.
2. Call `mt_job_poll` from any thread to submit bounded batches and observe
   completion. Normal polls do not wait for the GPU. Recovery can block
   while the renderer restores the last completed samples.
3. After `mt_job_cancel`, keep polling until the job completes, cancels or fails.

Completed samples stay accumulated, and a later job continues them. While a job
is active, blocking render, reset, readback and destroy are rejected; a commit
can prepare alongside it and drains it on publication.
[examples/job-host.c](../examples/job-host.c) shows polling from several
threads, cancellation and resuming.

Metal HWRT can retry once per accumulation after a detected intersection
miss or a reported tracing hang. If sampling recovers from a reported hang
and completes a batch, one more retry is available for a later interruption.
A failed retry stops the job.

On an observed Metal queue, sampling resumes after the last successful batch
with the original sample sequence. The renderer can also repeat a dropped
upload of sampling or caustic parameters. Keep polling with a positive sample
budget. During blocking convergence, a hang confined to surface AOV tracing
restarts only those AOVs. Both paths preserve earlier temporal frames.

On observed queues, the renderer saves completed samples before each
subsequent batch. This uses GPU bandwidth and 96 extra bytes per pixel per
render target. Light tracing adds 32 bytes per pixel, reflected radiance
adds 16 bytes per pixel.

Hang recovery requires a responsive device and an observed queue that still
accepts work. Use an SDK-created queue or import one with `Engine::on_metal`
or `mt_engine_create_metal`. An ordinary host-created wgpu queue passed to
`Engine::on_device` does not expose these errors. A detected intersection
miss on that queue restarts sampling from zero. Cancelling before the
previous samples are rebuilt fails the job. Forward device-loss notifications
when providing your own wgpu device.

A failed shared upload, checkpoint or history copy fails the job, as do
other execution errors and failures during cancellation or replay. Failed
batches earn no samples. Discard the failed image and commit the scene again
with the Context API or create a new `Render` with the Engine API.

Device loss is terminal. On Windows D3D12/Vulkan, wgpu reports the loss through
its callback and the job fails with `MT_ERROR_UNAVAILABLE`. Recreate the
device and engine or context before rendering again.

Large blocking batches use more temporary memory on Metal. Polling with smaller
batches bounds this cost.

## Threads

Calls may come from any thread. Short operations serialize, and an overlapping
call can return `MT_ERROR_BUSY`; retry it. There is no fixed limit on the number
of contexts, but GPU memory is finite.
