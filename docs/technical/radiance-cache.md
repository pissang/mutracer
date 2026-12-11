# World-space radiance cache

The WebGPU path tracer stores outgoing indirect radiance after local emission
and next-event estimation. An eligible hit is an opaque, diffuse-dominant
surface outside a medium. It can query the cache after the first scattering
event, and at the tail of a path that reaches its bounce limit. A hit adds the
stored BSDF continuation multiplied by the current path throughput. A miss
keeps tracing normally. Wavelength-specific paths after a spectral split
trace their own continuations.

A 32,768-slot table uses 0.25 m cells in world space, doubled at successive
camera-distance levels. The key includes the cell level and one of 26
face-normal buckets. Bounded probing handles collisions, and cells with no
observations expire after 96 updates. The table can be reused across camera
moves and bounce budgets. Transport settings that change the stored estimate
use separate tables.

One in 16 paths records up to three eligible vertices. The training path can
extend by two bounces, and uses the cache at its own tail. Each observation
subtracts the radiance accumulated through the vertex's direct lighting and
divides the remainder by the throughput at that vertex. The color channels
accumulate in floating point through atomic compare-and-exchange. For a ready
cell with a positive mean, an observation above 1,024 times the largest mean
channel is scaled down uniformly across its channels. An update after each
complete sample combines up to 4,096 observations per cell, using an exponential
moving average with retention 0.88. A cell is readable after 16 observations.
The accumulation switches to full tracing after the configured sample limit.

## Why this configuration

Early lookup and tail reuse recover part of the indirect transport that a
two-bounce preview would otherwise miss. Training several vertices per path
feeds the recursive tail without making the full set of preview rays longer.
In the preview evaluation, this combination reduced brightness-normalized
flicker on the Staircase wall compared with tracing alone. The preceding
evaluation increased final sample counts from 16 to 256 in five scenes and
measured a median gain of 0.64 dB per doubling after OIDN. That shallow slope
limits the visible payoff of spending the trace savings on more final samples.

## Limits

Each cell averages nearby diffuse responses over its normal bucket. Lighting
boundaries and view-dependent transport can lose detail. The Kitchen window
lintel showed a brightness bias of about 1% in the preceding low-sample
evaluation. Local bias can reach several percent near lighting boundaries.
Mirror-dominated paths benefit only if they reach an eligible diffuse surface.

The observation clamp is 1,024 times the largest channel of the cell mean, so
it catches mainly extreme values. Small, bright lights can still produce
patches in the cached lighting nearby. The clamp can dim indirect features
when rare bright paths carry much of the lighting. Bias from early cached
samples can linger as full tracing takes over. Atomic slot claims and capped
writes can make pixel values vary between runs with the same sampling sequence.

During Metal replay, writes from another render target since the checkpoint
cause the shared cache table to be cleared, so the replay loses the warmed cache.

Using the cache at primary hits or for direct light, and other attempts to
speed up the preview with it, are covered in
[temporal preview performance](./preview-performance.md).
