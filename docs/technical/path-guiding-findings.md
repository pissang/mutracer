# Path guiding findings

This note records the evaluation of directional path guiding for the WebGPU
path tracer: what was built, what it gained and why it was not adopted. The
implementation was not merged.

## What was evaluated

- **Spatial structure.** The world-space hash grid had 32,768 slots, with one
  eighth reserved for coarse cells four times larger. Camera distance chose
  the level, and 26 normal buckets kept opposite sides of thin surfaces apart.
  A GPU pass after each sample aggregated new observations and froze the
  proposals for the next trace.
- **Proposals.**
  - A two-lobe von Mises–Fisher mixture
    ([Ruppert, Herholz and Lensch](https://doi.org/10.1145/3386569.3392421)).
  - Cosine-weighted hemispherical histograms with 4×4, 6×6 and 8×8 bins, using
    [Shirley and Chiu's concentric map](https://doi.org/10.1080/10867651.1997.10487479).
- **Combination with the BSDF.**
  - One-sample MIS against the full OpenPBR BSDF. The guide share was capped at
    0.65 and adapted to directional concentration and accumulated history.
  - Next-event estimation and emitter hits used the same mixture PDF.
- **Training signal.** The path contribution after the vertex's own NEE,
  divided by the throughput leaving the vertex.
- **Variants.**
  - Restricting the guide share to the diffuse lobe.
  - BSDF-only MIS densities.
  - Indirect-only training.
  - Parallax-corrected lobe targets with a distance prior on concentration.
  - Stochastic mixtures of several jittered cells.
- **Reference.** A local, unpublished port of
  [Markov chain path guiding](https://doi.org/10.1145/3728296) (Alber, Hanika
  and Dachsbacher 2025). Its code is GPL-3.0 and was never merged.

## Results

Comparisons used paired renders at equal sample counts against 512 spp
references, on eleven interior and open scenes at 4 to 64 spp.

- **The online guide gained little.**
  - The best configuration (vMF, diffuse-lobe share and four jittered cells)
    gained about 0.1 dB at 64 spp on a window-lit kitchen.
  - Across all eleven scenes, the earlier default had a negative median.
    Open scenes such as the Cornell box regressed.
  - Overhead was about 5% per sample.
- **The ceiling was low.** A guide trained for 1024 spp, frozen and measured
  with an independent sample stream gained only about 0.1 to 0.2 dB at 64 spp.
  The gap to a useful gain was therefore not a learning-speed problem.
- **The MCPG reference port lost.**
  - Even tuned, it lost about 2 dB at 64 spp. Raising its BSDF share was the
    largest single improvement.
  - The method is designed for a renderer without NEE, where the guide must
    find emitters itself.
- **Glossy surfaces were the main source of regressions.**
  - Replacing a whole-BSDF draw with a guide draw took samples away from the
    specular lobe.
  - Scaling the guide share by the diffuse-lobe selection probability removed
    most of that regression.
- **Parallax targets and the distance prior lowered quality.** Averaging
  hit points within a lobe blends unrelated targets.

## Why it did not pay off here

NEE with light sampling, OIDN and temporal accumulation already remove most
of the variance that a directional guide can address.

In these interiors, paths with two or more bounces carry about 60 to 70% of
the variance. A guide only changes which direction the next bounce takes, and
the rest of the path still has to be traced and remains noisy. At 16 to
64 spp each cell also receives too few observations to learn a sharp
distribution.

## Lessons

- Measure the ceiling with a frozen, converged guide before tuning online
  learning.
- Decompose the error by bounce depth and direct versus indirect light to
  find the dominant term.
- Bias gates with several measures per run need a multiple-comparison
  correction. With six measures and an uncorrected |z| ≈ 2 threshold, a run
  of an unbiased estimator crosses about a quarter of the time. Every single
  crossing seen passed again with independent seeds.
- Never let a guide draw displace a glossy lobe. Restrict guiding to the
  diffuse component, or sample the product with the BSDF.
- Guiding methods designed without NEE, which spend most samples on the guide,
  do not transfer to an integrator that already samples lights.

The evaluation also found a sampler bias. The Sobol and random sequences had
been clamped to `[0.0005, 0.9995]`, which brightened the white furnace by
0.16%. The fix, sampling `[0, 1 - 2^-24]`, was merged separately.

## Follow-up

Path termination with a world-space radiance cache addresses the
long-path variance directly. In the same scenes, it gained 1.3 to 2.5 dB at
64 spp while reducing GPU time per sample by a third or more. It is evaluated
separately because a cache introduces bias and must still converge with the
sample count.
