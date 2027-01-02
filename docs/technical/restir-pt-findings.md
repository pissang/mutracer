# Conditional ReSTIR PT findings

Ordinary path tracing (PT) with [temporal denoising](./temporal-denoising.md)
remains the baseline. At 2 samples per pixel (spp), the native Conditional
ReSTIR PT prototype reduced low-frequency blotches in some comparisons.
It did not consistently reduce flicker after denoising. At similar export
times, ordinary PT could afford enough samples to produce steadier frames.
The implementation was not merged.

## What 2 spp pays for

A **prefix** runs from the camera to the vertex where the path splits. A
**suffix** samples the remaining transport. A reservoir stores a selected
candidate and its weight so another pixel or frame can reuse it. The
prototype builds reservoirs on separate support paths, then samples fresh
camera prefixes for the final gather.

Both samplers integrate two camera prefixes per pixel at 2 spp. In the
final comparisons, ReSTIR also traced a support path, resampled up to one
temporal and one spatial candidate, and evaluated a fresh and a borrowed
suffix for each eligible integration prefix. The reservoir count does not
measure the number of independent samples. The main
comparisons used four direct-light candidates per vertex for both samplers.

## Reuse mechanisms

- **Random replay.** The receiving prefix reuses the source's random stream
  and traces it again. Scattering, visibility, light sampling and termination
  are recomputed at the receiver. The mapping is simple, but the same random
  numbers can miss a small bright opening that the source path found.
- **Reconnection at the final gather.** The source suffix's first hit stays
  fixed and the receiving prefix connects to it. With identical proposals,
  reconnection moved more of the brightest paths and often lowered the
  variance of borrowed samples, yet full-image HDR error rose in every
  paired test. Borrowed-sample variance alone misjudges a shift.
- **Reconnection during resampling.** The geometric shift was applied to one
  pair of proposals in each of the temporal and spatial stages. After a
  shift, the cosine-hemisphere map is inverted so later replay follows the
  new direction. Compared with reconnecting only at the final gather, this
  reduced low-frequency blotches in one sequence and was otherwise level or
  worse, including on a held-out scene.
- **Fresh suffixes.** Sampling a fresh suffix on each integration prefix,
  rather than on one, reduced flicker or blotches in both sequences at extra
  cost.
- **Sharing weights.** Constant sharing, area-density balance and a
  defensive split that reserves more weight for fresh samples were compared.
  The defensive split lowered flicker in an early short test, but raised it
  once temporal and spatial reuse were combined. No rule was consistently
  better.
- **Selection probabilities.** A variant averaged two selection
  probabilities, one with the scalar contribution target and one with the
  weights before target multiplication, and divided each selected term by
  its actual discrete probability. The largest borrowed weights fell from
  several hundred to about nine without clipping. Large contributions from
  fresh paths and noise accumulated before the split remained, and the
  final images were not steadier, so the comparisons below keep the
  original probabilities.

Neighbor selection was tested separately. Screen offsets, camera
reprojection and a world-space grid of prefix endpoints changed which
paths were available. Closer endpoints could improve replay itself.
Reciprocal proposals reduced duplication without a corresponding reduction
in final noise. Shorter histories, multiple neighbors, capped proposal mass
and a biased duplicate penalty gave no consistent advantage.

## Correctness and scope

The estimator follows [GRIS](https://research.nvidia.com/labs/rtr/publication/lin2022generalized/)
and [Conditional RIS](https://research.nvidia.com/labs/rtr/publication/kettunen2023conditional/).
Neighbor selection uses prefix information. Support prefixes, suffixes
and integration prefixes draw from separate Sobol addresses. Tests confirmed
those addresses and found no change when the prefix chosen for fresh
sampling was swapped. Neither test proves conditional independence.

- Geometric reuse was limited to a split at the second surface, a shared
  diffuse lobe choice and no participating medium. Other lobe combinations
  used random replay. With moving objects, only spatial reuse used geometric
  shifts. Temporal reuse replayed the random stream.
- Both connection directions must reach the same instance, primitive and
  side. The checks use the actual offset ray origins and account for clear
  coat. The Jacobian is the ratio of target to source conditional area
  densities. If a geometric connection fails, the borrowed tail contributes
  zero and the fresh tail covers the unsupported region. A missing proposal
  leaves the existing reservoir unchanged.
- Checks covered single-candidate agreement with PT, forward and reverse
  visibility, numerical Jacobians, complementary multiple importance
  sampling weights, selection probabilities and history resets. Still-frame
  HDR error roughly halved with each fourfold increase from 16 to 256 spp,
  as for PT. Single-frame starts do not test long-history convergence.

The duplicate and neighbor tests explored individual ideas from
[ReSTIR PT Enhanced](https://research.nvidia.com/labs/rtr/publication/lin2026restirptenhanced/)
and [compatibility-guided selection](https://research.nvidia.com/labs/rtr/publication/junkins2026compatibility/).
The prototype did not implement either full algorithm, multi-bounce glossy
shifts, object-local motion transforms or reverse geometric weighting for
three neighbors.

## What reached the final image

The main comparisons used two 320×180 indoor camera moves on Apple M4 Max
with native Metal hardware ray tracing. Both samplers used an HDR window
of eight frames per side, OIDN and three frames of post stabilization per
side. Guide accumulation and virtual reflection tracking were off. The
ReSTIR comparisons below used a fresh suffix on each prefix, geometric
reuse and the original selection probabilities. Seed-specific RMS measures
variation in reprojected frame differences across seeds. Total RMS also
includes shared error, with reference noise corrected using two independent
256 spp sequences.

| Comparison | Observation |
| --- | --- |
| 2 spp, same pipeline, four seeds | ReSTIR reduced seed-specific frame-difference RMS by 5–10%. Reference-corrected total RMS fell by only 2–3%. Blind review still found the flicker unacceptable. |
| Keep ReSTIR history and run only per-frame OIDN | Seed-specific flicker rose to about three to five times that of ordinary PT with temporal denoising. Reservoir history could not replace the image window. |
| Add [stationary-surface stabilization (S8)](./temporal-flicker-ghosting.md#low-sample-path-tracing) to both at 2 spp | The largest gain came from S8. ReSTIR reduced low-frequency noise, but seed-specific flicker fell in one sequence and rose in the other. |
| S8 and the experimental [dip correction](./temporal-flicker-ghosting.md#low-sample-path-tracing) on both at 2 spp | Reference-corrected total RMS differed by less than 0.5%. ReSTIR took about 50–55% longer to export. |
| Similar export time with that same processing, two seeds | Ordinary PT at 9–10 spp had 34–35% lower seed-specific RMS than ReSTIR at 2 spp. |

Two effects limited the gains. In one variance breakdown the prefix already
dominated the error, leaving little for suffix reuse to improve. Elsewhere
the ordering reversed locally before the denoiser. In one region the ReSTIR
window varied less between seeds than PT, but after the
[3×3 OIDN input guard](./temporal-denoising.md#pipeline) it varied more.
Substituting the PT color in a frozen replay restored the PT result.
Disabling the guard or fixing the guides did not, so the spatial
distribution of the color noise caused the reversal.

## Cost

Wavefront path compaction worked with both samplers. It reduced tracing
time in paired tests while hardware traversal stayed enabled, and adds a
fixed 64 MiB queue. ReSTIR state took about 850 bytes per pixel, about
780 MB at 720p, in addition to the temporal window.

Caching prefixes and reusing hits reduced ray queries, but storing and
restoring state absorbed much of the gain. Reusing a neighbor lookup or a
compatible tail also failed to shorten export time consistently. The tail
cache required a throughput decomposition that can change later Russian
roulette decisions, so its timing only applies to that variant.

The matched timings include rendering, denoising, draining the window,
readback and writing frames. The 720p checks had too few scored frame pairs
to establish the same quality ranking at that resolution. The measured
cost ratios apply to this native prototype. Web performance remains unknown.
