# OpenPGL path guiding on WebGPU

For setup and settings, see [path guiding in the API reference](../api.md#path-guiding).

The port follows [OpenPGL devel at 6a759d09](https://github.com/OpenPathGuidingLibrary/openpgl/tree/6a759d09b186d69085e958a526e365444a4c366c).
It fits a parallax-aware von Mises–Fisher mixture per leaf of a world-space
kd tree. Surface and material-medium vertices use independent fields. The
CPU_4 reference uses deterministic kd-leaf lookup.

## Sampling and training

Surface vertices use RIS by default, following Cycles. The `'mixture'`
sampler instead picks between the BSDF and the learned distribution times a
cosine approximation. For medium scattering the guide uses the product with
OpenPGL's Henyey–Greenstein oracle and evaluates the actual phase function
against the mixed PDF. Next-event estimation and emitter-hit MIS use the
same continuation density for the mixture. The surface RIS sampler evaluates one BSDF direction and one guide direction. Its target is the mean
BSDF response times a blend of the unprojected incoming directional density
and a uniform hemisphere density. The contributions use the reciprocal of the
selected target times half the sum of the two RIS weights. Both light-sampled
and emitter-hit MIS use the equal mixture of the two candidate densities.
Rejected directions have zero reservoir weight and still count toward the two
candidates. Guide probability controls the target blend. Surface eligibility
uses an OpenPBR lobe-weighted roughness in this mode. The surface query caches
the product masses and
evaluates the PDF as the incoming mixture times the shared cosine lobe. Sampling
reconstructs the selected product component. When the component weight threshold
is enabled, the same retained masses determine the CDF and PDF. Direct-light RIS
uses the normalized incoming direction PDF to change the reservoir target and
its corresponding normalization.

The megakernel records eligible path vertices and extracts incident radiance
from their suffix. It stores local NEE after visibility and MIS independently
of the camera-path throughput. A BSDF-hit or escaping ray contributes its
emission at the endpoint. Dark escapes and depth-limited queries preserve the
terminal position for zero-radiance samples. The recorder applies RR at the
vertex that launches the next ray. The corresponding OpenPGL
`PrepareSamples(true, true, true)` invocation compensates its direct endpoint
for that survival probability. Cycles can evaluate some direct hits on
terminated paths and passes `false` for the last argument.
Positive samples drive bounds, kd splits, and the directional fit. The scalar
fluence averages the recorded maximum RGB channel divided by its clamped direction
PDF over positive and zero-radiance samples. It includes samples that EM cannot
assign. The estimate weights each observation by the inverse of its pool's
retention probability. A split decays both the weight and count of inherited
fluence observations. The trainer bins samples by leaf using a two-level
prefix sum and sorts each leaf before deterministic workgroup reductions.
Weighted MAP-EM uses historical sufficient statistics, recursive component
splits and chi-square merges. Moving a region's pivot
shifts both the current mixture and the historical directions. A spatial split
copies the parent's mixture and decays the copied history.

The renderer reads a frozen field while it records the next batch. Training
starts after 1 spp, then uses intervals of 2, 4, 8, 16, and 32 spp. The
configured batch limit caps that progression, and a fixed update interval can
replace it. The training budget shortens the
last batch and switches the render to a read-only sampling pipeline. The trace
and training are ordered on the same GPU queue. Publishing swaps the two fields.
Final and interactive targets share the field. Training needs no JavaScript GPU
readback.

The spatial leaf threshold sets the directional update thresholds, following
the OpenPGL public configuration. Split and partial refit use one eighth of
the spatial threshold. Merge uses one quarter.

## What determines quality

Field resolution matters more than the sampler or schedule. Splits and fits
use only retained positive surface samples. When the recorder kept positive
samples only through a small overflow reserve, fields had a handful of leaves
and guiding increased variance in open interiors. With independent uniform
retention of positive samples, a field trained on 1M samples per batch recovers
most of the gain of a field trained offline by OpenPGL on every recorded
sample. Larger pools still help scenes that regress, at a memory and fitting
cost. Updating more often with the same per-batch pool gives more total
samples but not more useful leaves, and it was worse than the doubling
schedule. Per-batch volume, not update count, limits the field.

The RIS sampler is consistently better than the one-sample mixture at equal
samples. The mixture spends half of its directions on the field even where the
field is poor. RIS falls back to BSDF-like behavior there.

At equal sample counts the default is roughly neutral across the evaluation
scenes. It helps where indirect light arrives through narrow openings and costs
up to about half a decibel in open diffuse interiors. After freezing, a traced
sample costs about 1.3 times the unguided one, and training adds about a third
during the training budget. Equal-time gains therefore need about 1 dB at equal
samples, which only scenes dominated by narrow indirect paths reach. Cycles shows
a similar pattern on CPU: large equal-sample gains in such scenes, small
equal-time gains.

Guided roulette needs a pixel contribution estimate that does not depend on the
current path. Using the path's own accumulated radiance chose very small
survival probabilities on bright prefixes, and a few pixels then dominated the
error.

Evaluation needs references well above the tested sample count. A reference
with only a few times more samples adds its own noise to every measurement and
pulls differences toward zero. Scenes dominated by fireflies need several
independent sequences or a robust error metric.

## Limits

Directions use 16-bit octahedral coordinates per axis and reductions use f32.
The fixed pools allow 1,024 leaves and up to 32 components per leaf. The
configured training component limit caps initialization and component growth. A
full leaf pool stops spatial subdivision. With uniform retention, the recorder
ranks actual samples by a pseudorandom priority derived from the path and
event index. Positive surface
records get the configured capacity. Zero-radiance surface samples, positive
volume samples and zero-radiance volume samples have independent quotas. The
GPU prunes at the first priority outside each quota, dropping ties at that
boundary. This gives the same retained records across chunk boundaries and
arrival orders. Only the retained positive records count toward spatial splits
and directional fitting. The reference and GPU can retain different directional
components because of rounding and merge costs.

The solid-material medium path is the volume integration point. Guided
roulette multiplies the directional PDF by the fitted scalar incoming fluence
to estimate suffix radiance. It reads the mean of at least 16 completed
beauty samples at the same pixel as the contribution estimate. Standard
roulette applies while either estimate is unavailable. Guided survival is
bounded below by 0.05 and half the standard survival. OpenPGL can estimate
RGB radiance per lobe and denoise its image-space pixel estimate. The running
beauty mean reuses existing accumulation and requires no extra buffer. The
direct-light RIS weight is bounded to preserve candidates in directions that
the guide has only sparsely sampled.
