---
name: mutracer-video
description: Use for MuTracer video export in a browser or Node app, native JSON shots, and animation timing, cuts or encoding issues. For local renders from a subject or model, start with mutracer-render when available.
---

## Choose the input

- For a WebGPU editor, use `renderVideo` from `@meimu/mutracer/video` with
  `mp4box` and WebCodecs H.264. For PNGs, import `renderFrames` from
  `@meimu/mutracer/video/frames`. Pause playback and restore the pose in `finally`.
- For live Three.js objects in Node 22+, call `validateVideo` and
  `renderVideo` from `@meimu/mutracer-node`. For a still, call `renderImage`.
  Check `npm ls @meimu/mutracer-node three` in the project. Install a published
  version with `npm install @meimu/mutracer-node` and keep optional dependencies
  enabled. Use Three.js 0.185.x and install ffmpeg on Linux for MP4.
- For an editable clip, keep a trusted `.mjs` module with `output`,
  `setup({THREE, load})` and `frame({t, frame, scene, camera})`. Modules
  execute with Node permissions. Use the package's `examples/assembly.mjs`
  for a mechanical cut, `turntable.js` for a product, `indoor.js` for a room
  or `material-sweep.js` for changing finishes. Keep their relative imports.
- For JSON, use the native CLI. Run `mutracer guide` and `mutracer schema`.
  For a project-local npm installation, prefix these commands with
  `npx --no-install`. Use `mutracer`
  and a JSON file in the commands below. Use metres, degrees, seconds and
  linear RGB. Keep geometry and textures in external assets.

## Render and review

Use procedural geometry or the user's local assets. Name the objects, set
the requested size, frame rate and duration, and assign absolute poses at
time `t`. Use `mixer.setTime(t)` for glTF. Mark hard cuts in
`output.temporal.cuts` with zero-based indices. For vector motion blur in
a shot module or JSON, set `output.temporal.motionBlur` to `{"shutterAngle":120}`
and render with `--preset balanced`, `high` or `final`. Review the result at
that preset because `draft` skips blur.

1. Run `npx --no-install mutracer-node validate shot.mjs --preset draft`. Check the frame
   count, sample cost, model and warnings. Fix invalid inputs at the reported
   locations. For framing, use `npx --no-install mutracer-node still shot.mjs --t 0 -o still.png`.
2. Run `npx --no-install mutracer-node render shot.mjs --preset draft -o draft.mp4`. Review
   motion at normal speed, the first and last frames and both sides of cuts.
   Check bright reflections and abrupt color changes. If the user requested
   only a quick draft, deliver it with the editable shot.
3. Adjust the source if necessary and repeat with fresh output paths. Keep
   the approved shot unchanged and switch to `--preset balanced` or the
   requested quality for the final MP4. Check actual traversal, warnings,
   encoded frame count, playback duration and size before delivery.

## Example requests

- Add cancellable MP4 export to my Three.js editor and restore playback afterwards.
- Make an editable two-second assembly animation with a cut at one second. Render it on my local GPU.
- Keep the timing of my existing shot, change the finish to brushed copper and render the revised clip.
