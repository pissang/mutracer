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
same continuation density. Optional direct-light RIS changes the reservoir
target and its corresponding normalization.

The megakernel records eligible path vertices and extracts the incident
radiance from their suffix. Positive samples drive bounds, kd splits, and
the directional fit. A zero-radiance sample contributes to the region's
fluence denominator. The trainer bins samples by leaf using a two-level
prefix sum and sorts the records within each leaf before deterministic
workgroup reductions. Weighted MAP-EM uses historical sufficient statistics,
recursive component splits and chi-square merges. Moving a region's pivot
shifts both the current mixture and the historical directions. A spatial split
copies the parent's mixture and decays the copied history.

The renderer reads a frozen field while it records the next batch. Training
starts after 1 spp, then runs after intervals of 2, 4, 8, 16, and 32 spp and
every 32 spp thereafter. The trace and training are ordered on the same GPU
queue. Publishing swaps the two fields. Final and interactive targets share
the same field and never read training buffers back to JavaScript during use.

## Limits

Directions use 16-bit octahedral coordinates per axis and reductions use f32.
The fixed pools allow 1,024 leaves and 32 components per leaf. A full leaf pool
stops spatial subdivision. A full sample pool keeps the records that have
already arrived, so overflowing batches can depend on GPU scheduling order.
The reference and GPU can also retain different components within the same
PDF tolerance because their rounding and merge costs differ.

The solid-material medium path is the volume integration point. Guided
roulette uses the current path estimate and the fitted scalar incoming
radiance. The direct-light RIS weight is bounded to preserve candidates in
directions that the guide has only sparsely sampled.
