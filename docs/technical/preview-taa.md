# Interactive preview temporal antialiasing

[Usage and limits](../temporal-denoising.md#interactive-à-trous-filter)

## Sample coordinates

The WebGPU preview cycles through 16 Halton (2, 3) offsets, within 1/16
of a render pixel on each axis. The first beauty sample and pinhole surface
guides share the offset. Additional beauty samples cover the pixel with the
same phase applied to their sampling sequence. Accumulated AOVs use the beauty
sample offsets. With depth of field, beauty samples the lens and motion uses
pinhole geometry.

The AOV reprojection subtracts the previous jitter in the projection matrix,
so the visibility check compares the tangent-plane depth at the previous
sample's location. The denoising window uses that motion to validate and pick
a nearest raw-history texel. For very small unjittered motion, it can prefer
the same texel if that sample also passes identity, revision, normal, depth
and coverage tests. The stationary history caps use unjittered motion. The
à-trous filter reconstructs its guide rays with the jittered projection.

## Resolve

The resolve uses the current à-trous result and its own ping-pong history.
It subtracts the current-to-previous jitter difference before looking up the
previous resolved image with Catmull–Rom weights. A zero-motion lookup uses
the same texel directly. Reprojection tests identity, material revision and
normal at the validated AOV landing. At a depth edge, a nearby confirmed
foreground vector can carry coverage across phases. Fast or divergent motion
and disocclusions have less history.

On frames eligible for history reuse, a bilinear tent recenters current
premultiplied radiance and coverage using the subpixel sample offset. A pixel
with rejected motion uses this reconstructed color directly. The same 3×3
neighborhood bounds previous color with YCoCg variance clipping in signed
log-compressed premultiplied color. With slow, validated motion at one sample
per frame, the resolve blends 10% reconstructed color with 90% history.
History weight falls as samples per frame increase. At 16 or more samples
per frame the render restores ordinary sampling and skips the resolve.
Crossing that threshold starts a new history epoch. Explicit cuts, gaps,
epoch changes and detected camera jumps start from the current sample.

The radiance window retains responsibility for accumulation. Its history only
receives samples accepted by the window and its own history clamp. TAA runs
after à-trous and before display composition. If the caller enables the
existing image-matching post filter, that filter sees the composed TAA result.
The viewer's progressive render has a separate accumulation and uses its
existing snapshot fade from the last preview image.

## Phase-correlated edge flicker

In two-seed comparisons, full-width synchronized jitter raised seed-shared
edge flicker in the radiance window even with pixel-center guides. Jittering
the guides raised it further. The à-trous stage could raise or lower the
shared component depending on the scene. The resolve reduced it in each
scene, with more shared flicker remaining than in à-trous with ordinary
sampling.

Reducing the amplitude of the shared beauty and guide offset curbs changes in
surface coverage before the window. Reconstructing the current sample at the
pixel center further reduces the phase dependence of the resolve. Adjusting
the blend, clip width, window coverage weights, short-history edge rules or
sequence alone did little to address both moving and stopped views. Broader
spatial reconstruction reduced stopped-frame flicker at the expense of
moving-edge error. The narrow cycle and bilinear tent preserve the edge PSNR
gains of TAA while reducing shared flicker, with residual moving-edge error
above the ordinary-sampling baseline.

## Sources

- Brian Karis, *High Quality Temporal Supersampling* (SIGGRAPH 2014). [Course slides](https://de45xmedrsdbp.cloudfront.net/Resources/files/TemporalAA_small-59732822.pdf)
- Marco Salvi, *An Excursion in Temporal Supersampling* (GDC 2016). [Variance clipping slides](https://developer.download.nvidia.com/gameworks/events/GDC2016/msalvi_temporal_supersampling.pdf)
- Lei Yang, Shiqiu Liu and Marco Salvi, *A Survey of Temporal Antialiasing Techniques* (2020). [Paper](https://www.leiy.cc/publications/TAA/TemporalAA.pdf)
- Lasse Jon Fuglsang Pedersen, *Temporal Reprojection Anti-Aliasing in INSIDE* (GDC 2016). [Presentation](https://www.gdcvault.com/play/1022970/)
- AMD, *FidelityFX Super Resolution 2.0* (GDC 2022). [Jitter and motion-vector conventions](https://gpuopen.com/gdc-presentations/2022/GDC_FidelityFX_Super_Resolution_2_0.pdf)
