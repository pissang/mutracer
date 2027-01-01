# Megakernel value layouts

Changes to `OpenPbrResolvedMaterial`, `OpenPbrPreparedBsdf`, `SurfaceInteraction`,
`Path` and `MXResult` need both the CPU layout contract and the informational
GPU benchmark:

```bash
npx vitest run tests/unit/shaderValueLayouts.test.ts
node tests/scripts/benchmark-megakernel.mjs --repeats 5 --output /tmp/megakernel.json
```

Compare the same machine, browser, scene and sample stream before and after the
change. Keep raw repeats; use GPU timestamps alongside wall time to distinguish
GPU work from preparation and scheduling noise. Performance has no pass/fail
threshold. A layout-contract update records a deliberate compiler-input change;
it does not establish that the new layout is fast. Member reordering still needs
the GPU comparison even when the size contract passes.

## Contracts

The test reflects generated default and graph-specialized WGSL with compact and
uncompressed vertices, with and without scene alpha. The profiles below
include scene alpha. Omitting it removes one resolved-material member without
changing its byte total. Alpha continuation keeps the scattering origin and
stores the lower bound and source order in `Ray`. The corresponding hit values
fit in `SurfaceInteraction` padding.

| Value type | Frames off: members / bytes | Tangent and coat frames: members / bytes |
| --- | --- | --- |
| `OpenPbrResolvedMaterial` | 41 / 272 | 51 / 400 |
| `OpenPbrPreparedBsdf` | 22 / 528 | 25 / 736 |
| `Ray` | 4 / 32 | 4 / 32 |
| `SurfaceInteraction` | 23 / 192 | 28 / 272 |
| `Path` | 11 / 96 | 11 / 96 |

Compact material queues add one `barycentricZ` member in the padding
after `mediumType`. The byte sizes above stay unchanged. The compact
`GraphHit` stores all three weights and the local hit point on WebGPU
and both native tracers. Recomputing the third weight from the first two
can change UV interpolation through rounding. Projected UVs use the local
point directly, avoiding a round trip through world space. Two additional
scalar outputs still fit in 64 bytes. A third scalar needs another 16-byte row.

WebGPU spatial light selection adds the unoffset scattering position to
`Path` (12 members, 112 bytes) for replaying the selection probability on a
light hit. The ordinary power sampler keeps the layout above.

The native fog variant stores one additional boolean in the padding of
each of `SurfaceInteraction` and `Path`. Their byte sizes stay unchanged.
Only scenes with active fog extend the trace uniform with a 16-byte
count block and eight 96-byte box records.

The test also pins boolean counts because replacing a boolean with an integer
can change compilation even when member count and byte size stay constant.
WGSL gives `bool` and `u32` the same 4-byte size and alignment. The reflection
library reports zero bytes for non-host-shareable booleans, so the size check
substitutes `u32` in declarations. See the
[WGSL layout rules](https://gpuweb.github.io/gpuweb/wgsl/#alignment-and-size).

In browser RGB kernels with transmission support and no volumes, a 32-byte
`GuidePair` in `RayTraceAuxiliary` carries the missing albedo, normal, blend
share and eligibility flag. The extra walk uses the prepared BSDF at the
camera vertex. Only the blended guides reach the continuation queue. The
trace buffer bindings and the value layouts in the table stay unchanged.

## Editing continuation storage

Unified editing queries retain the existing value layouts above. Their private
`MaterialQueryState` contains the original face normal, facing cosine, shading
normal and medium-event flag. With known Sobol/ZSobol constants it also stores a
48-byte scattering result and the discrete-event flag: 96 bytes, or 192 WGSL
bytes for the two-element indexed array. The prepared BSDF stays local and dies
before visibility traversal. Structured continuation dimensions are independent
of traversal's hashed samples; NEE accumulation and throughput/direction updates
still wait for visibility to return.

Sequential random queries retain the prepared BSDF instead: 768 bytes with the
tangent/coat profile, or 1536 bytes for the array. Queries without a known
sampling constant keep that form too. `PendingSceneQuery` and `CatcherQueryState`
remain 80 and 16 bytes. Known structured queries index two-element private arrays
of those records (160 and 32 WGSL bytes); random and unknown-constant queries
keep the scalar records. No second surface interaction or suspended traversal is
retained.
`editingQueries.test.ts` pins these layouts and binding compatibility. Compare
real-GPU editing and direct output with `npm run test:editing-queries` before
changing their lifetime or representation, and record timestamp benchmarks
separately for the edited scenes.
WGSL allocation sizes do not establish actual GPU registers, spills or occupancy.

The D3D12 universal graph interpreter represents its complete `MXResult` as
29 vector slots (464 WGSL bytes). The named layout uses 29 fields (224 bytes).
Terminal bytecode already carries the slot index, so Store writes the slot
directly. Consumers retain the terminal's scalar or RGB interpretation.
Other shapes keep named fields. The logical instruction register budget stays
at 16. Five additional browser slots hold the context's UV, object position,
normal, tangent and bitangent. CPU packing redirects geometry operands to those
slots, and the shared opacity boundary refreshes its three frame values.
Shader installation repacks the private instruction copies for the installed
shape. Its shader key distinguishes the slot encoding from an equal family/terminal
union in a natural shape. Cached logical programs retain their portable encoding.
This representation needs both cold compilation and GPU timestamp comparisons:
eager context loads
and indexed values can change rendering cost even when compilation improves.
Compare full-frame timestamps at matching sample indices across interleaved
variants, including arithmetic-only graphs as well as complex materials.

The unified RGB integrator also uses a two-element **function-local**
`SurfaceInteraction` array, indexed at runtime through the guard value of four.
Only slot zero is live under that contract. Its nominal 544 WGSL bytes replace a
272-byte scalar local. Traversal and shading use the same slot.
`editingQueries.test.ts` compares the complete value definitions and bindings of
both generated shapes, including bevel, displacement and production formatting.
Use the editing/direct HDR and timestamp comparisons when changing this storage:
less scalar promotion and fewer PHIs need not mean a smaller DXIL binary.

With known structured sampling, the same slot selects two-element function
arrays for the resolved material and path: 800 and 192 nominal WGSL bytes with
the tangent/coat profile, versus 400 and 96 for their scalar locals. Neither
value type changes. Primary-surface instrumentation keeps scalar material/path
locals so its local names retain their meaning. The extra array elements do not
carry another material or path; compare both HDR output and GPU timestamps when
changing their addressability.

The optional offline radiance variant adds a `vec3f` reflected value to the
sample auxiliary result, the direct-light candidate and the continuation
result. It uses the unchanged `Path` and `OpenPbrPreparedBsdf` values.
The native target binds one additional 16 B/px accumulation buffer. See the
[reflection window](./temporal-reflection-motion.md) for the GPU comparison.

## Compiler sensitivity and measured headroom

On Apple M4 Max / Chrome Metal, one leading boolean added to either resolved
materials or prepared BSDFs can make the no-graph kernel several times slower.
The effect remains with an unused field and with independently consumed runtime
values. Appending an unused boolean does not reproduce that cliff in the same
profiles. Leading numeric fields, including up to sixteen members, do not show
the same catastrophic transition, although live guards and larger values add
work. There is no supported universal margin measured in spare scalars: type,
position and compiler variant matter. A leading boolean has no demonstrated
safe margin on this configuration. Preserve existing flag words rather than
assuming an extra boolean is cheap.

Dawn's `dump_shaders` and `disable_symbol_renaming` toggles expose the generated
MSL. The slow boolean and fast numeric variants can have identical Metal ABI
sizes/alignment, so aggregate byte size alone does not explain the difference.
Spilling and occupancy remain unconfirmed. `maxTotalThreadsPerThreadgroup` is
not a pressure metric here: Dawn writes `max_total_threads_per_threadgroup(64)`
into the MSL. Recompiling without that annotation reports 1024 for both fast and
slow variants, but also changes the compilation conditions.

The evidence supports guarding compiler inputs and measuring real pipelines.
It does not establish a benefit for splitting kernels or adopting wavefront
execution. Other GPUs, drivers and compiler versions remain unmeasured; keep
platform-specific pipeline dumps and experiment data outside the repository.
