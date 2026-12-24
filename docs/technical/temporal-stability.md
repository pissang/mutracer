# Stationary-surface stabilization

[Temporal denoising usage](../temporal-denoising.md)

Thin stationary features such as stair treads, window frames and wall joints
can shimmer after the offline window, OIDN and post stabilization, because the
post radius of at most three frames cannot average enough display-space noise.
During a lighting transition the short stages also split history at every light
revision, so the same features flicker more. The stabilization radius, which
`strength` above 0.5 selects (8 at 0.75, 16 at 1), adds a long
display-space window for stationary surfaces and lets the existing HDR window
and post stage keep history through gradual lighting changes.

## Stage order

The option requires offline OIDN, a positive post radius and automatic history
invalidation. It extends the post stage:

1. The HDR window and OIDN run as before.
2. Post stabilization and the sparkle filter produce a display image.
3. A capture pass stores that image, a local illumination estimate and a
   surface key in a ring of `2R + 1` slots.
4. Once `R` later post images exist, the gather and resolve passes produce the
   output.

Both gather passes read the original post images. The long window never feeds
its own result back into the ring, so repeated bilinear resampling cannot soften
edges.

## Surface keys

The capture pass keys each pixel by a stationary-interval token, the material
ID and its revision, and keeps linear view depth beside the key. On the CPU,
`StationarySurfaces` assigns a mesh a new token whenever its transform, geometry
or geometry version changes, so the token also identifies the mesh. A mesh that
moves and returns to its old pose starts a new history instead of reconnecting
to the old one. WebGPU and Native track one interval per instance batch.
WebGPU checks the count, array identities and revisions. Native compares the
count and the transform and color data, matching meshes by ID across repacks.
Moving and hidden meshes have no token. A pixel also loses its token when a
moving mesh lies within two pixels, which keeps antialiased silhouettes out
of the window.

The window reprojects each center pixel into every slot with the camera
matrices. The projection uses linear depth instead of clip-space Z to avoid
quantization at distance, and it supports camera motion. The usual test matches
the key and accepts depth within 1.5% of the projected depth.

For perspective HDR on WebGPU and Native, depth discontinuities reject taps when estimated
foreground and background motion differ by more than half a pixel. Opposing
depth steps distinguish broken silhouettes from straight edges. On broken
silhouettes, motion follows the center surface, or a nearby stationary
foreground surface if the center sees the background. Moving views estimate
coverage from the bilinear weights of matching keys within 3% of projected
depth. A phase-dependent second difference compensates for interpolation
loss. The current 3×3 color variance bounds history and relaxes residual
rejection at high-contrast edges. On broken silhouettes, the final history
blend and detail support follow the output frame's sample count. They drop
by 25 percentage points per doubling from 4 to 32 spp, hold at 25% through
64 spp and fade to zero at 128 spp. Scaling the final blend preserves the
interpolation correction on the history that remains.

## Gather

Each tap starts with a squared-cosine weight over temporal distance times the
detail weight of the [light path](#lighting-path). The capture pass also stores
a 9×9 Gaussian-weighted local base, which separates illumination from fine
detail. The gather runs twice over the same taps:

- When lighting changed between the two frames, each tap is moved toward the
  current local base, in proportion to the change. Tap weights fall with the
  residual against the current estimate and with broad disagreement in the
  local base; large mismatches veto reuse. The first pass also averages the base
  change over nearby frames into an illumination trend. Chroma uses a narrower
  temporal kernel than luminance, so a color ramp stays in phase.
- The second pass adds the trend back to each tap and uses the first estimate as
  the guide for outlier rejection, with a tighter residual limit. Fine detail
  thus averages over the whole window while the local illumination follows only
  nearby frames.

The resolve pass adds back part of the local contrast that bilinear
reprojection blurs. The correction scales with the weakest support in the 3×3
neighborhood: the number of accepted taps and their reprojection displacement.
A static camera, whose taps need no resampling, gets no correction.

## Lighting path

Auto invalidation creates a new lighting revision for any light edit, and
adapters that rebuild the light list every frame create one even when nothing
changed. `LightPath` compares committed values instead:

- Ambient lights, directional lights, untextured rectangle lights and
  spotlights without IES profiles are compared by type, shape, color times
  intensity and, for directional lights, orientation. An equivalent list keeps
  the previous revision. A list with any other light type keeps revision-only
  checks.
- Different light types or shapes, a different number of lights, and shot cuts
  break reuse. A display settings change also starts a new epoch.
- Each frame stores the relative power and orientation change from the previous
  frame. A step of 16% or more breaks reuse. The weight between two frames sums
  the steps between them instead of comparing the endpoints, so a flash between
  two equally lit frames still breaks reuse.

The HDR window and post stage use these steps as a strict weight, and any
emission edit breaks their reuse. The long window uses a softer detail weight,
which also measures the authored emission of visible mesh materials. For it, a
large step, such as the 100% relative step of a fade through black, counts as a
small one when an adjacent step continues the same slope. An isolated jump still
breaks history.

Without a stabilization radius, the light path and the adaptive checks below are
not compiled, and every light revision splits history as before.

## Adaptive HDR and post checks

Across a lighting revision, the HDR window compares paired radiance patches. The
adaptive variant gives smooth light tracks a second, more tolerant threshold
when a tap has at least eight same-surface patches. The tracked light weight
blends between the strict and tolerant results. Reflected signals and emission
edits keep the strict test.

Post stabilization normally keeps only neighbors with the same lighting
revision. With the light path it also accepts neighbors with a positive light
weight, under stricter matching. The geometric correspondence must round-trip,
and a tap is rejected when the image match lies more than 1.25 pixels from it.
On smooth noisy regions image matching is unreliable, so the geometric match is
used whenever both the current and the source footprint are locally flat. Large
local differences still reject the tap.

## Memory and latency

Each slot holds two half-float RGBA images and a four-word key: 32 bytes per
pixel. Frames waiting for future taps retain their accumulated HDR and their
guide slot, from which their presentation inputs are packed again at output.
One more image holds the gather result. At 720p a radius of 8 needs about
690 MB, most of it in the ring. The planner halves the radius until
it fits, before it reduces the history or post radius. Latency grows by the
effective radius.

## Limits

- Moving shadows, reflections and other view-dependent effects on a stationary
  surface pass the key test and can leave trails. The lighting weights only
  track authored light changes.
- Textured rectangle lights, IES spotlights and other unsupported light types
  split history at every revision, as without the option.
- The OIDN Temporal and custom temporal implementations do not use this option.
