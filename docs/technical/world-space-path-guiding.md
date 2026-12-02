# WebGPU world-space path guiding

The development viewer enables the two-lobe guide with `?_pathGuiding=vmf`.
The values `4`, `6` and `8` enable a cosine histogram of that width.
Interactive preview and final rendering share one world-space grid per Engine.
Guiding is off by default.

## Sampling and PDFs

Guiding applies to diffuse-dominant opaque RGB surfaces in the first two
bounces, with a further bounce available for tracing the chosen direction.
At two bounces the preview guides the first surface.

The BSDF branch covers the shading hemisphere even when the guide's normal
bucket and the shading normal differ. A guide draw outside the BSDF support
contributes zero. Next-event estimation and subsequent emitter hits use the
same mixture PDF as the sampled continuation. Sobol, ZSobol and random draws
use the interval `[0, 1 - 2^-24]`.
[Veach on multiple importance sampling](https://graphics.stanford.edu/papers/veach_thesis/)

The default internal proposal is a mixture of two von Mises–Fisher lobes.
Each lobe stores a unit mean direction, a mean resultant length and a mass.
The resultant length determines concentration. A draw selects a lobe by its
mass and inverts its polar CDF. The two normalized spherical densities are
weighted by the same probabilities when evaluating the mixture.
[Ruppert, Herholz and Lensch on spherical mixture guiding](https://doi.org/10.1145/3386569.3392421)

The optional histogram uses the hemisphere around the geometric normal
bucket. The concentric disk map and cosine lift give each bin the same
projected solid angle. The solid-angle PDF in bin `i` is
`binCount * prob[i] * cos(thetaAxis) / π`. Directions on the opposite
hemisphere have zero guide density. The row and column draws reuse their CDF
residuals to locate the sample inside the bin.
[Shirley and Chiu's concentric map](https://doi.org/10.1080/10867651.1997.10487479)

## Spatial reuse and training

The default table has 32,768 slots. One eighth is reserved for coarse cells,
whose edges are four times the length of their fine counterparts. Distance
from the camera determines the spatial level. The default 26 normal buckets
cover the face, edge and corner directions of a cube. They keep opposite
sides of thin surfaces separate. A ready fine cell supplies the proposal.
A ready coarse parent can supply it while the fine cell warms up.

Training estimates incident radiance by dividing the path contribution after
the vertex's direct lighting by the throughput leaving that vertex. At the
end of the sample, a GPU pass adds fine-cell observations to their parents.
A second pass combines the new statistics with decayed history and freezes
the distributions for the next trace.

- The spherical mixture assigns each observation to the closest lobe mean. Each
  observation contributes directional moments weighted by incident radiance
  times the bucket cosine divided by the continuation mixture PDF.
- The histogram stores sums and counts per bin. Its frozen bin means and
  effective counts use half precision. Unobserved bins use the mean of observed
  bins, and a small positive floor permits continued exploration.

Both proposals reduce their sampling share under diffuse, nearly uniform
illumination and increase it with directional concentration and accumulated
history. The mixing probability reaches at most 0.65 with default settings.

Camera motion and render restarts preserve the grid. Committed edits to the
scene, lights or environment clear it before the next trace. Inactive slots
expire after 96 updates. A stale proposal can increase variance until refreshed.

## Resource costs

At 32,768 slots the spherical mixture uses 2.38 MiB. The 4×4, 6×6 and 8×8
histograms use 7.75, 15.50 and 26.25 MiB respectively. Doubling the capacity
doubles those allocations. Guiding needs ten storage bindings with the texture
atlas. Bindless material metadata and reflected radiance each add one.
WebGL 2, spectral and caustic variants, and devices below the binding or
buffer-size limits use the baseline trace.

Lookup, training and aggregation add GPU work. The number of samples saved
depends on how strongly indirect illumination varies with direction and how
many samples have reached a cell. A nonzero per-sample radiance clamp can
change the average brightness when guiding changes the sample distribution.
