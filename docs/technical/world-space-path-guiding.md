# WebGPU world-space path guiding

The development viewer enables the experiment with `?_pathGuiding=4` or
`?_pathGuiding=8`. Both interactive preview and final rendering use the same
world-space grid within an Engine. The default is off.

## Sampling and PDFs

A spatial cell stores an incident-radiance histogram with 16 or 64 equal
solid-angle bins. The equal-area octahedral parameterization maps each bin to
a square patch. Sample the row and column by their weights and use the
residuals to place the sample uniformly in the selected patch. The solid-angle
PDF is the bin's probability multiplied by `binCount / (4π)`.
[Clarberg's equal-area mapping](https://fileadmin.cs.lth.se/graphics/research/papers/2008/simdmapping/clarberg_simdmapping08_preprint.pdf)

Eligible vertices are diffuse-dominant opaque RGB surface events in the first
one or two bounces. A two-bounce preview guides only the first surface.
At an eligible vertex, a dedicated Sobol dimension selects between the
existing BSDF and the histogram. Guiding draws use the full unit interval
for both selection and CDF sampling. Either choice uses the weighted sum
of both PDFs. Next-event estimation uses this same mixture as its
competing continuation density. Light hits use the saved continuation density
for analytic emitters, emissive geometry and the environment. Guided
directions outside the shading hemisphere contribute zero and end that
continuation. [Veach, Chapter 9, §9.2.4](https://graphics.stanford.edu/papers/veach_thesis/)

## Spatial reuse and training

The default 65,536-slot table reserves 8,192 slots for coarse cells and
57,344 for fine cells. Coarse cells have four times the fine cell edge length.
Distance selects the spatial level. The dominant axis of the view-facing
geometric normal distinguishes opposite sides of a surface. The lookup tries
the fine cell, then the coarse parent if the fine distribution is cold.

Each eligible path records throughput and radiance after the vertex's direct
lighting. At path termination the radiance difference divided by the recorded
throughput estimates the suffix incident radiance. Only this observation is
bounded and quantized. The trace writes observations to fine cells. After
the final tile, an aggregation dispatch adds the fine observations to their
coarse parents. A second dispatch freezes the new PDFs and clears the
observations. Early observations form a running mean. An exponential moving
average then tracks new observations, with a uniform floor for exploration.

Camera motion and render restarts preserve the grid. Committed scene, light
or environment edits clear it before the next guided trace. Inactive slots
expire after 96 updates. The grid remains a sampling proposal throughout its
lifetime, so a stale distribution can raise variance while the traced scene
determines all radiance.

## Resource costs

The table consumes 15.25 MiB with 4×4 bins or 53.75 MiB with 8×8 bins.
Guiding needs ten storage bindings per compute stage with the texture atlas.
Bindless material metadata and reflected radiance each raise that requirement
by one. WebGL 2, spectral and caustic variants, and devices below the binding or
buffer-size limits use the baseline trace. Larger histograms can resolve
narrower illumination directions and increase memory traffic. Whether the
sample savings pay for lookup, training and aggregation depends on the scene
and the sample budget.

## Compatibility with legacy sampling

The existing BSDF and light samplers remap several variates away from the
unit-interval endpoints. Their PDFs use the full-domain formulas. Changing
the continuation mixture can therefore change the energy error from those
legacy proposals, even when the histogram PDF matches its own sampler.
The fixed-distribution comparison with the unchanged baseline is the gate
for evaluating a new guiding revision.
