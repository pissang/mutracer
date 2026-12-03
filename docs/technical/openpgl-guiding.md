# OpenPGL path guiding on WebGPU

For setup and settings, see [path guiding in the API reference](../api.md#path-guiding).

The port follows [OpenPGL devel at 6a759d09](https://github.com/OpenPathGuidingLibrary/openpgl/tree/6a759d09b186d69085e958a526e365444a4c366c).
It fits a parallax-aware von Mises–Fisher mixture per leaf of a world-space
kd tree. Surface and material-medium vertices use independent fields. The
CPU_4 reference uses deterministic kd-leaf lookup.

## Sampling and training

The renderer samples a mixture of the BSDF and the learned distribution times
a cosine approximation. For medium scattering the guide uses the product with
OpenPGL's Henyey–Greenstein oracle and evaluates the actual phase function
against the mixed PDF. Next-event estimation and emitter-hit MIS use the
same continuation density for the mixture. The optional surface RIS sampler
evaluates one BSDF direction and one guide direction. Its target is the mean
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
assign. A split decays both the weight and count of the inherited fluence
observations. The trainer bins samples by leaf using a two-level prefix sum and
sorts the records within each leaf before deterministic workgroup reductions. Weighted MAP-EM uses historical sufficient statistics,
recursive component splits and chi-square merges. Moving a region's pivot
shifts both the current mixture and the historical directions. A spatial split
copies the parent's mixture and decays the copied history.

The renderer reads a frozen field while it records the next batch. Training
starts after 1 spp, then uses intervals of 2, 4, 8, 16, and 32 spp. The
configured batch limit caps that progression. The training budget shortens the
last batch and switches the render to a read-only sampling pipeline. The trace
and training are ordered on the same GPU queue. Publishing swaps the two fields.
Final and interactive targets share the field. Training needs no JavaScript GPU
readback.

The spatial leaf threshold sets the directional update thresholds, following
the OpenPGL public configuration. Split and partial refit use one eighth of
the spatial threshold. Merge uses one quarter.

## Limits

Directions use 16-bit octahedral coordinates per axis and reductions use f32.
The fixed pools allow 1,024 leaves and up to 32 components per leaf. The
configured training component limit caps initialization and component growth. A
full leaf pool stops spatial subdivision. For an overflowing sample pool, the recorder selects
potential event slots per sample without regard to dispatch order. It uses a
permutation and rotation of the slot indices. Only selected slots with qualifying
events enter the alternate pool. It can retain fewer records than capacity when
paths end early or encounter ineligible vertices. An interrupted tiled sample can
exhaust the alternate pool, in which case the trainer skips the batch. Batches
within capacity use the primary pool in full. An overflowing primary counter
stops accepting reservations once the trace observes that the pool is full.
Unselected events can then skip suffix reconstruction. The reference and GPU can retain
different directional components because of rounding and merge costs.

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
