# Native video stdio protocol v1

Launch `mutracer serve --stdio` with binary pipes. Requests go to stdin,
replies to stdout, and diagnostic logs to stderr. A client sends `hello` first
and waits for its reply. Send one request at a time, then read all progress
messages and its final `ok`, `frame`, `frames` or `error` reply before sending another.

A header is one UTF-8 JSON object terminated by LF. It contains `type`, a client
`id` (unsigned 32-bit integer) and the fields for that message. Replies echo
the id. A payload header also carries `bytes` (unsigned 32-bit integer). The
header's LF is immediately followed by a 4-byte little-endian unsigned length
and exactly that many raw bytes. The two lengths must agree. The next header
starts immediately after the payload. For example, an asset with 5 bytes has
prefix `05 00 00 00`, then the 5 asset bytes. An absent `bytes` field means
there is no length prefix or payload. Read from one buffered stream throughout.

The worker accepts payloads up to `maxPayloadBytes` (512 MiB). For scene
requests in `descriptor-v9` or `descriptor-delta` format, use
`maxDescriptorBytes` (1,536 MiB) for both the packet and the reconstructed
descriptor. Reject a `hello` reply if `maxDescriptorBytes` is missing or
is not a positive unsigned 32-bit integer.

## Requests

| Type | Fields | Final reply |
| --- | --- | --- |
| `hello` | `protocol: 1` | `ok` with `protocol`, `shotVersion`, `descriptorVersions`, `capabilities`, `maxHeaderBytes`, `maxPayloadBytes` and `maxDescriptorBytes` |
| `scene` | `format: "shot-json" \| "descriptor-v9" \| "descriptor-delta"`, `bytes`, optional `baseDir` for shot JSON and `skipSceneHash` (default `false`) | `ok` with `sceneHash` unless skipped. Replaces the scene and clears prior edits. |
| `camera` | `bytes`, a 128-byte `mt_camera_v4` record | `ok`; replaces the current descriptor's camera until the next `scene`. Send it instead of the whole descriptor when only the camera moves |
| `asset` | `name`, `format: "gltf" \| "image" \| "hdr" \| "exr"`, and either `path` or `bytes` | `ok`; registers a resource for later scene input |
| `decode` | `format: "image" \| "hdr" \| "exr"`, `bytes` | `ok` with dimensions and an image payload |
| `edit` | `changes`, an array of replacements with `path` (JSON pointer) and `value`; paths identify existing animatable properties in a shot JSON scene | `ok`; validates and applies the whole batch |
| `check` | Same fields as `render` | `ok` with `denoiserWeights` hashes for external weights. Validates without GPU work |
| `cut` | No additional fields | `ok`. Starts a new history segment before the next frame. |
| `flush` | No additional fields | `frames`. Repeat until `done` is true. |
| `render` | `frame` (zero-based), optional `t` (seconds), optional `settings` | `frame` with `frame`, `format`, `width`, `height`, `elapsedMs`, `timing` (`prepareMs`, `convergeMs`, `encodeMs`; null for temporal renders) and image `bytes`, or a `frames` batch |

`decode` returns row-major RGBA8 for `image` and little-endian RGBA float32
for `hdr` and `exr`.

A render can emit `progress` with `frame`, `samples` and `targetSamples`
before its final reply. A `check` or `render` can also emit `progress` with a
nonfatal `warning` object containing `code`, `pointer`, `message` and `hint`.
The same warnings are listed in the `check` reply's `warnings` array. Warnings
do not change the operation's exit status. The `structured-warnings`
capability identifies this format. A `frame` payload is an encoded PNG or EXR
image.
Omit `t` to use the shot's frame time. Supply explicit time and settings for
descriptor input.

`settings` accepts `size`, `spp`, `denoise`, `upscale`, `seed`, `seedValue`,
`sampleSequence`, `sampleSequenceOffset`, `temporal`, `render`, `display`, `format`, `pngCompression`
and `tracer`. The temporal, render and display objects use the
[shot output fields](shot.md#output-and-animation). A supplied object
replaces its corresponding shot setting as a group. When omitted, the
group comes from the shot or uses the v1 defaults for a descriptor.
For descriptor input, display tracks are evaluated at the supplied `t`.

With `oidn3-temporal`, set `denoise: "oidn3Temporal"` and the desired `spp`.
The sequence produces one output per input. Set `settings.temporal.warmupFrames`
to override the [initial warmup](../guide.md#oidn-3-temporal). Send `cut` before a hard cut and
`flush` to end the sequence before changing render settings.

With `temporal-offline`, set `denoise: "temporal"`.
Submit consecutive frame indices with the same render settings. A `frames` reply has a `frames` array and the effective
`latency`. The first render reply includes the device plan in `plan`.
Compare `plan.temporal.requested` with `plan.temporal.selected` to check
for a reduction. Each array entry has `frame`, `format`, `offset` and `bytes`
into the reply payload. An empty batch has no binary prefix. Consume each
reply before sending the next request. Flush to completion before replacing
a shot or changing the render settings.

With `async-png`, set `settings.pngCompression` to `fast`, `balanced`, `high`
or `none` for PNG outputs. Render replies use ordered `frames` batches, and
may be empty while GPU readback or CPU encoding completes. Each output's
`timing` can contain `submitMs`, `gpuWaitMs` and `encodeMs`. The GPU
wait can overlap later submissions. Call `flush` until `done` is true.
Omit `pngCompression` for legacy synchronous replies.

With `descriptor-delta`, send a complete descriptor or replace word spans in
the last descriptor. The packet contains four little-endian u32 values (version 1, full flag 1 for complete or 0 for incremental,
descriptor length in words, span count), followed by sorted, nonoverlapping
spans. Each span starts with its word offset and word count, then the
replacement words. For a complete descriptor, send one span covering the entire descriptor.
The reconstructed descriptor is validated before publication.
A previous `camera` override is cleared on scene publication. Include the
current camera record when the last descriptor's camera was overridden.
With `optional-scene-hash`, set `skipSceneHash: true` if the client does
not need `sceneHash`.

Check for `render-settings`, `display-settings`, `frame-sample-sequence`,
`oidn-clean-aux-large`, `check-settings` and `descriptor-camera` in
`hello.capabilities` before using those features. Large additionally needs the
three [weight files](shot.md#output-and-animation). A `check` reply can be included
in the frame reuse key so a change to external weights invalidates the cache.

An embedded asset is referenced by `asset:<name>` in a shot
path. Use a server-local path for glTF with external dependencies. Paths in a
shot resolve relative to `baseDir`, defaulting to the server's working directory.

An `error` reply has `code` and `message`, with `pointer` and `hint` when
available. Codes match file mode (2 validation, 3 asset, 4 budget, 5 GPU).
Feature-dependent operations require the capability advertised by `hello`.
A rejected scene or edit preserves the current scene. Framing errors and
truncated payloads terminate the stream. Keep stdin open until the final render
reply. Closing it ends the session and stops an active render.

## Restarting a worker

Render requests use the same frame index, seed and sample sequence rules as
file mode. After a terminal GPU failure a restarted worker requires `hello`
and the assets and scene again, plus the edits or camera needed for the next
frame. Clients that write image payloads to disk use a temporary file and rename
after a complete reply. Reuse a frame only when the scene, assets, edits,
camera, time and effective render settings match. The scene reply hash, when requested, covers shot JSON and its files or the complete descriptor.
