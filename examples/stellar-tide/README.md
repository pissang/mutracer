# Stellar Tide

A rolling ball starts a chain of 2,441 dominoes. Two elevated tracks meet
before five forks spread the wave across a 32 × 60 sunrise mosaic.

## Simulate and replay

Run from this directory with Node 22 or later. The simulation needs no GPU.
It checks that both branches reach the merge and every tile falls after
contact with the ball or an earlier tile.

```sh
npm ci
npm run bake
```

With FFmpeg on your PATH, run `npm run replay` and open
`output/Stellar-Tide.html` in a recent WebGL 2 browser. The file includes the
motion and synthesized impact sounds and works offline. Press Space to play
or pause, use the arrow keys to step through the shot, or drag to orbit.
Playback speed also changes the pitch of the sound.

## Render with MuTracer

After baking, install the [Node SDK](../../docs/animation.md#node) in this
directory. For a local build, install both matching tarballs with
`npm install --no-save /path/to/wrapper.tgz /path/to/platform.tgz`.
Rendering requires a supported GPU.

```sh
node render.mjs output/closeup 32 2560 5.6
node render.mjs output/atlas 24 3840 panorama 2.7 17.8
node render.mjs output/preview.mp4 draft 800
npm run movie
```

For stills, give the filename prefix, samples per pixel, width, optional
`panorama` flag and one or more times in seconds. The video preview is silent.
`npm run movie` uses FFmpeg to add stereo sound to an 18.6-second, 1080p,
30 fps render at the balanced preset. Allow several GB for temporary frames.
Move any existing `scratch/silent.mp4` and `output/Stellar-Tide.mp4` before
rendering the movie again.

Edit the routes in `track.mjs` or collisions in `dynamics.mjs`, then bake again.
Camera changes in `lens.mjs` and color changes in `enamel.mjs` can reuse the bake.
The browser replay uses real-time lighting, so reflections and shadows differ
from the path-traced output.
