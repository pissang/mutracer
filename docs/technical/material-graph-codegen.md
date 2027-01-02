# Shared material graph specialization

`MaterialGraph` is the browser authoring facade. Its validated canonical graph
lowers to the portable `GraphIR` before expression generation and shader
specialization. `materialGraphShaderIR` returns explicit `MaterialShaderHooks`:
graph declarations, surface evaluation and an opacity capability. Empty hooks
preserve default generation byte for byte. The ray-tracing and caustic templates
own material signatures, call sites, shadow context and resolved-material layout;
no graph or MaterialX-normal pass rewrites generated WGSL. Shader compression
can strip comments and indentation without changing these insertion points.

The IR has a format version and append-only integer IDs for categories, types,
ports, outputs, geometry inputs and OpenPBR terminals. Node records contain the
category, implementation version, type and input range; input records contain the
port/type, source kind, source index and selected output. Terminal records
reference topologically ordered nodes. Parameters use four numeric components
per slot; filename parameters refer to texture slots, with -1 for no image.
Author IDs and resource objects stay at the host boundary. Validation checks
record spans, typed edges, required/defaulted ports and supported controls before
source generation.

`generateGraphIR` and `materialGraphShaderIR` are pure shared emitters; numeric
folding uses the same `evaluateNumericNode` as the browser CPU evaluator. Browser
image sampling and hit-context queries remain outside that numeric evaluator.
The required native AOT material-graph module executes these functions through
the byte ABI, checking all supported category/type combinations and complete
surface/shadow specialization. Graphs emit WGSL. Browser adapters restore resource identities and the original
parameter value shapes after generation. Native and Hydra uniform ingestion also
call `foldGraphTerminal` through the serialized AOT
runtime. It validates each reachable terminal independently and delegates numeric
operations to `evaluateNumericNode`; the C++ adapter does no new node arithmetic.
Hydra ingestion schemas/default variants are generated from `nodeInputs`, and its
Standard Surface translation and glTF/PreviewSurface boundary defaults share the
viewer's source data.

## Structure and parameters

`normalizeGraph` walks terminal inputs and node ports in canonical order,
retains only reachable nodes, assigns topological indices and removes author IDs.
Its exact key includes the implementation version, texture binding
capability and typed edges/parameter slots. A short FNV fingerprint is for
reporting; caches retain the exact key. Numeric values, booleans, strings from the
supported enums, and texture identities are data. Backend pipeline keys also
include the existing transport, vertex/BVH and resource layout features.

Uniform subtrees are evaluated on the CPU into parameter slots, rounding each
folded node to Float32. Their values never appear in shader literals. Dynamic
expressions reuse previous expressions only when their typed source references
are identical; equal values in independently editable slots are not aliases.
Helper order and generated names depend on canonical indices. Separate node
outputs retain their declared scalar ports.

Browser packing uses the existing two reserved ALPHA components for topology ID
and graph-parameter record offset. Additional records use their first vec4 for
one parameter, preserving every existing material record and the native layout.
Materials with the same topology share code and keep separate parameters.

## WebGPU trace variants

The graph plan determines which surface programs are available. The browser
chooses where to run them and whether the target needs
[viewport capture](./metal-denoising-guides.md#webgpu-trace-and-guide-dispatch).
A **lean** kernel specializes for the current scene and target. An **editing**
kernel covers more material features so compatible edits can reuse `main`.

### Surface evaluation

In automatic mode with the interpreter available and no explicit budget,
`MaterialGraphState` builds a fixed plan for the current set of structures.
The program set stays fixed while its parameters remain editable.

| Surface plan | Lean execution | Cost |
| --- | --- | --- |
| No graph | Evaluate OpenPBR directly in `main`. | No graph dispatch or material queue. |
| One eligible small structure | Emit its evaluator in `main`. | Avoid storing and reloading path state at each graph hit. |
| Larger graphs or multiple structures | On compatible layouts, suspend at a hit, evaluate the surface in `graphPass` and resume tracing. Some batches also group hits by program. | Extra storage and dispatches keep complex material code out of the trace kernel. |

[The shared inline policy](../../src/renderer/materialGraph/inlineGraph.ts) counts
reachable nodes in the lowered graph. It accepts one structure with 1–16
nodes. It excludes `fractal3d` and both 2D and 3D Worley and cell noise. A fixed
program must supply `queuedSurface`. A fully specialized single structure
can also qualify. Universal and mixed interpreter plans stay outside this
optimization. The limit bounds how much graph code a hit can add to `main`.

An inlined fixed program reads the same negative program ID, parameter
offset, scalar copies and terminal mask as its queued counterpart. Surface,
emission and opacity queries resolve that ID to the same evaluator. A change
to a numeric input can update the records without generating new code.

Queue eligibility also depends on the transport, sampling pattern, resource
layout and device limits. For example, spectral paths and deterministic
source-over blending bypass the surface queue. A plan that cannot use the
queue retains its direct or interpreted evaluation path.

### Native trace variants

Native software and hardware tracing use the same small-graph rule. Scene
preparation counts distinct structures, so many materials with different
parameters can share one inline evaluator. An inline scene requests no
material queue or graph scratch buffer. Other continuation queues, such as
the one for long surface paths, have independent eligibility rules.

The native host selects [viewport capture](./metal-denoising-guides.md#webgpu-trace-and-guide-dispatch)
per target. Ordinary and spatial renders can reuse a pipeline. The first
temporal preview of a surface scene can compile a second pipeline. Numeric
edits reuse the installed programs and update the parameter buffer. Within
a scene, targets with the same queue layout and traversal reuse generated
material code.

For queued graphs, native AOVs, picking and inline retries share a surface
decoder. An edit that changes only the surface operations can reuse those
pipelines and the main trace, compiling only the new graph evaluator.
The first compilation includes the supported surface operations. Changes
to outputs, register width, shadow or emission logic, and specialized
graphs can still require new pipelines. The editing prefetch behavior
below applies to WebGPU.

### Structural edits and undo

With [editing prefetch](../updates.md#editing-prefetch), a ready lean pipeline
takes priority. If a compatible editing pipeline serves a graph-free scene
while lean is missing, the renderer can start compiling lean once the scene
has been stable for two seconds and the compile queue is idle. When lean
serves a fixed graph first, the next update or idle job starts preparing
the shared editing pipeline so the first frame can submit promptly.

The Web editor can warm a universal evaluator before or after the first
material graph arrives. On eligible Sobol paths, the camera, paired guides,
AOVs and depth queries share one `graphPass`. Its interpreter reads the
current program and terminal mask from the material buffer. If a new
connection or output fits the warmed layout and interpreter limits, the
renderer only updates buffer data. A fixed evaluator can recompile just
`graphPass` when the trace module, queue record and bindings stay compatible.

With runtime vertex offsets, the universal queue warms two camera kernels.
The full kernel handles displacement, bevel and graph-driven opacity,
including shadow opacity. The smaller kernel can take over when none of
these features is active. It shares the evaluator, guides and AOV pipelines
with the full kernel. The first frame can use the full kernel while the
smaller one compiles. Pausing a graph edit does not switch evaluators.

AOVs and picking trace their own rays. They enqueue their own hits and
resume at the original pixel and layer, so jitter, lens sampling, cutout
thresholds and the pixel-center rule remain independent of beauty. Display
AOVs run in tiles when the shared queue cannot hold the display grid.
Shadow opacity and light-point emission still use their own coordinates
inside the trace kernel.

The camera warms only the AOV layouts it uses. A first request for a new
layout or an edit during preparation can still wait for compilation. Queue
storage, indirect dispatches and completion checks also cost time after
warmup. Measure the first usable sample and convergence separately from
GPU trace time. The [viewer test](../../tests/gpu/viewerMaterialX.ts)
checks the dispatched pipeline identities and the
[query test](../../tests/gpu/materialQuery.ts) checks layered hits and
compilation across edits.

When the universal interpreter is unavailable, eligible fixed graphs use
separate editing kernels for ordinary and displaced hits. For an ordinary
hit the Web queue saves the triangle, local hit position and all three
intersection weights. The evaluator uses the local point for
projected UVs and transforms it to world space for graph evaluation.
A round trip through world space can shift projected UVs. Recomputing
the last weight from the first two can also shift interpolated UVs.
The evaluator and trace read the same UV and tangent layout flags.
Displaced hits retain the full shading frame because the base triangle
cannot reproduce a microtriangle hit.

Idle prefetch prepares the other traversal and its matching evaluator.
Displacement requires full-precision normals, so static layouts use the
corresponding vertex offsets for each kernel. With runtime offsets, both
RGB kernels include bevel support gated by the render setting and material
radius. Static layouts can require separate bevel and tangent variants.
Spectral transport uses a separate variant in either layout.

Consider a fixed graph A followed by two changes to its connections, B and C.

| Request | Pipeline choice |
| --- | --- |
| Open A | Use lean A when ready. An eligible small A runs inline. |
| Edit A to B | If lean B is absent, select the editing pipeline when the planner requests B. A compatible queued edit reuses `main` and may compile `graphPass` for B. |
| Edit B to C, then pause | If lean C is absent, keep using the editing kernel with C's program. The pause triggers no lean compile or speculative prefetch for C. |
| Undo to A | Reuse lean A if its compatible variant is still cached. |

Reusing the kernel can reduce compilation time at the cost of slower sampling.
Even a small edited graph can keep using the queue. Reuse depends on
preparation finishing and the pipeline staying cached. A different binding
layout, transport or feature requirement can still need another `main`.
The [GPU regression](../../tests/gpu/materialQueue.ts) counts pipeline
creations separately from dispatches so a cached trace cannot hide a
missing graph evaluation.

### Reusing a queued scalar evaluator

For a single float terminal, the Web queue can reuse an evaluator across
edits to a chain of additions and an optional final gain. Each addition
must consume the preceding node and a scalar parameter. The parameters
must occupy consecutive slots at the end of the program. Folded
parameters and shared intermediate outputs limit reuse.

With runtime vertex offsets and compact hits, the evaluator reserves
15 additions and a gain in four spare rows of the first parameter record.
It can serve zero through 15 offsets without another compile. At 16, the
first block becomes part of the compiled graph and a new block starts.
The evaluator applies each offset in order, with zero for missing offsets
and one for a missing gain. Inline, shadow and light queries continue to
read the original parameters.

Graphs that read UVs, normals or tangent frames use the shorter groups
of up to three offsets, as do displaced hits and static vertex layouts.
Extending the arithmetic after interpolation changed rounding in GPU
comparisons. Edits to earlier connections or operations can still require
a new `graphPass` even when the trace is cached.

## Interpreter tier

WebGPU and native share the WGSL interpreter and program record layout.
Specialized source grows with the number of structures. Interpreter size
depends on the terminals and opcode families in use. The browser can use
measured device performance and surface usage to choose tiers. Native
builds a fixed plan in structural key order and specializes graphs that
exceed the bytecode limits.

`buildGraphProgram` lowers validated IR into three dependency-pruned programs
for surface, coverage and emission. Coverage includes both `opacity` and
`shadowOpacity`. Nodes map to opcode families with a sub-operation and a fixed
operand order. Uniform subtrees use the folded parameter slots of
`generateGraphIR`, so both tiers read one packed parameter block. Operand codes
select a parameter slot, a register or a geometry input, plus a component
selector and the declared width. Registers hold canonical vec4 values.
Scalars are splatted and vectors zero-padded. Only `convert` widening pads
`w = 1`. Register allocation follows liveness. Structures exceeding the
register budget or using a category without an opcode stay specialized.
Tests compare the CPU reference `runGraphProgram` with `evaluateGraph`
for every supported category and type combination.

Programs follow the parameter records in `materialsBuffer`. Each structure
has one header with instruction counts and the combined surface and coverage
mask split into two exact floats. Each instruction uses four rows of a record
for its header and twelve operand codes. Positive topology IDs select
specialized functions. Negative IDs address program headers. The surface
branch applies the same clamps as specialized code, gated by the terminal
mask. The default decoder shares the first four operand loads before the
opcode switch. D3D12 uses the loop described below.

The fixed register array and the operand decoding cost GPU time per evaluated
node; the interpreter variant also costs some time on hits that do not evaluate
a graph.

### Compile cost and call sites

Metal inlines every call, so each call site of the evaluator compiles another
copy of the opcode switch and its helpers, and the cost does not follow source
size. Graph emission is evaluated at sampled light points inside NEE as well as
at surface hits; a second evaluator there costs about as much compile time as
the first. The following rules apply to inline interpreter paths.

- With the interpreter and graph emission, the renderer builds a shared graph
  site. Each integrator step calls `mx_vertex` between the ray query and the
  material load. One loop with a runtime pass count runs the single
  `mx_evaluate` call for every NEE candidate's light point and then the
  surface, whose result `getMaterialPrecomputed` consumes in the same iteration.
  A light point depends only on the light table and the candidate's random
  numbers, so it is known before the vertex is shaded. The step passes the
  sampling bounce its NEE will use (`depth + 1` after a completed hit, the
  current depth otherwise), and light sampling reads the stored emission
  (`mx_nee_lookup`). The random sampling mode also reuses the site's draws.
  Estimator, candidates and structured random dimensions are unchanged.
  Fully specialized variants keep the direct path because evaluating emissive
  structures ahead of NEE costs GPU time and saves little compile time.
- Emission and opacity programs outside the shared site run in their own loops
  (`mx_run_emission`, `mx_run_opacity`) limited to their programs' opcode
  families, and only when an interpreted structure has such a program.
- Noise helpers call `mx_perlin` from one channel loop, and the interpreter
  evaluates noise and fractal octaves through one `mx_noise_octaves` call.
  D3D12 universal kernels evaluate the three cellular hash channels in vector
  lanes, sharing dimension control flow while retaining each channel's integer
  mixing and float conversion. Their Perlin lattice uses one flat corner loop
  in the original x/y/z order, retaining each weighted accumulation. Other
  variants keep the scalar helpers and nested lattice loops.

The default decoder has 16 registers. Fixed programs can use 32, and the
universal editing shader always reserves 32 so it can accept larger programs
after compilation. The upload and decoder must agree on the destination
width even for small graphs because it changes the position of the type bits.
Specialized code inlines the noise lattice at every noise node, which the
compile model counts per node.

### D3D12 compile shape

DXC inlines every call site, so the D3D12 universal kernels are shaped to expand
less code:

- The interpreter decodes each instruction's operands in one loop into a local
  `vec4` array before the opcode switch. The loop bound is the family's maximum
  port count from `graphInstructions`; absent ports decode as zero.
- The shared graph site runs the surface program and the following opacity
  program in one `mx_run` loop. At their boundary the context switches to the
  opacity entry's fixed normal and tangent frame, and each program writes its
  registers before reading them. `getMaterialPrecomputed` consumes the
  opacity; shadow queries keep their own opacity runner.
- Material texture slots are sampled in one runtime loop with a single
  atlas-filtering call site; normal, displacement and light queries keep their
  own sites. The repeat footprint reaches only `[-1, size]`, so wrapping uses
  selects instead of signed remainders, and the UDIM and footprint tests use
  eager boolean operators so inlining does not duplicate short-circuit blocks.

Bytecode, casts, register liveness, evaluation order, random streams, clamps
and texture-read order are unchanged. Metal, specialized code and native keep
their existing decoder and sampling. Consolidating scalar hash call sites, or
changing only the nested lattice bounds, gave a small compile improvement and
was not adopted. These shapes target expanded compiler work, not source size:
profile DXC and the later D3D12 pipeline creation together, because offline DXC
timing does not account for the complete browser wait.

### Unified editing queries

When the material queue is unavailable on D3D12, eligible universal RGB/BVH2
kernels place query points directly in the ray-tracing, material-sampling
and catcher templates. Each path event runs a bounded loop over the surface
query, material evaluation, selected NEE visibility query and scattering
continuation. Primary catchers use the same site for their four light
candidates. Finishing each event together keeps lanes at the same bounce.

`intersect.wgsl.ts` emits one BVH traversal with a runtime closest/any-hit mode,
sharing triangle tests, PDM stepping and surface completion with the direct
templates. Shadow opacity stays inside that traversal with its own interpreter,
so no BVH cursor is suspended across shading and alpha rejection continues the
original loops. Bevel uses its own traversal only when the scene needs it.
`primaryGuides`, `completeVertex` and `shadeVertex` keep one arithmetic source;
query points change only the surrounding control flow, and no generated function
body is parsed or rewritten.

With baked Sobol/ZSobol constants, scattering is sampled before the visibility
query, because its dimensions do not depend on traversal's hashed counter. The
query then stores only the scattering result, and NEE is accumulated on return
before that result is applied, including a rejected BSDF proposal or a volume
event. Sequential random queries keep the prepared BSDF and draw the
continuation after visibility. Visibility resumes before the continuation's
random draws, and a catcher resumes its candidate before advancing the light
loop, so no draw, BVH node or displacement step repeats. The state each shape
keeps, and the indexed arrays that simplify the loop-carried control flow, are
pinned in [megakernel value
layouts](./megakernel-value-layouts.md#editing-continuation-storage).

Count compiled call chains separately for the trace, picking and AOV entry
points. The unified editing trace keeps one BSDF prepare, evaluate and
sample site, one shared graph interpreter site and one surface texture-slot
loop. NEE and catchers keep separate light choice,
because a shared service would carry the RIS reservoir and sampled light across
extra continuations.

Keeping the opacity interpreter separate, and retaining prepared BSDF values
instead of recomputing them after visibility, spend compiler work and private
storage to avoid saving a traversal cursor. Fewer source calls do not by
themselves reduce compiler work: local arrays and extra continuations can turn
inlined instructions into address calculations, loads and PHIs, or move cost
from DXC to pipeline creation. Compare full cold pipeline time and GPU
timestamps for each shape, including the lean variant.

The templates have no D3D12 dependency, so the same switch can enable them for
a Metal measurement. Other layouts, deterministic primary alpha, spectral and
research transports, and lean and native generation keep their direct
shape and existing layouts.

## Tier planner

`planGraphTiers` chooses a tier per structure when a structure set is requested,
so one variant can mix specialized `mx_eval_N` branches with the interpreter.
The benefit of specializing a structure is its interpreter instruction count
(surface, opacity and emission programs) times its usage, the world-space area
of the visible surfaces using it. The interpreter's extra cost is linear in
executed instructions, while the scene's traversal cost, which sets the
interpreter/baked ratio of a frame, is the same for both tiers; the planner
therefore uses no fixed interpreter ratio. Screen coverage is not used.

The cost of a structure is the compile time of its specialized source: the
generated function plus its dispatch branches, at a calibrated time per KB.
Helper libraries (noise, HSV, `rotate3d`) count once. The interpreter
compiles only the opcode families its programs use (the family set is part of
its shader key), together with the helper libraries of those families; the
planner charges it by the generated size for the families of all interpretable
structures. If every structure fits the budget, the variant omits the
interpreter, because its presence slows every hit. Otherwise the interpreter's
fixed cost is charged and the remaining budget is filled greedily by benefit per
compile millisecond. A mixed variant is built only when its specialized structures
carry at least 20 % of the estimated interpreter work; below that, extra code on
every hit outweighs the gain and all structures stay interpreted. Structures the
interpreter cannot run are always specialized, even past the budget.

Specialized source also has a size cap (120 KB by default) independent of the
compile budget: inline code slows every hit of the megakernel, about 1.07× of
baked at 110 KB and 1.15× at 220 KB on the reference grid, approaching the
interpreter at a few hundred KB.

### Compile model and budgets

Compile time is modelled per device as `s × (3.8 ms/KB of graph-free kernel +
spec × KB of specialized code + interp × KB of interpreter source beyond a free
part)`. The coefficients depend on the shader compiler, which Chrome picks by
platform:

| backend | specialized | interpreter | `s` prior |
|---|---|---|---|
| Metal (macOS) | 21 ms/KB | 48 ms/KB beyond 3.6 KB | 1 |
| D3D12 (Windows) | 450 ms/KB | 300 ms/KB beyond 3.3 KB | 1.5 |
| Vulkan, unknown | as D3D12 | as D3D12 | 2 |

The reference platform (Apple M4 Max, Chrome Metal, cold caches) has `s = 1`.
D3D12 is fitted on an RTX 4060 Laptop relative to each run's own graph-free
compile (`s ≈ 1.5`): specialized code costs ≈1.7 s per grid structure, linearly up
to 173 KB, so specialized code is only practical for one or two structures there.
Unmeasured backends assume D3D12's costs, because a pessimistic guess only keeps
the interpreter while an optimistic one starts minute-long compiles.

`s` follows cold compiles that happen anyway and contain no specialized code
(graph-free kernels and interpreter variants), in log space, so it scales
machine speed without changing the shape. A specialized compile more than 1.5×
above its prediction raises this device's specialized coefficient to match it.
Nothing is compiled only to measure. A compile under a quarter of its prediction
is a driver or browser cache hit and is ignored. Time spent while another kernel
compiled is half-subtracted as queueing, and a compile overlapped for more than
60 % of its duration is ignored. The model is kept in memory per `GPUDevice`,
never persisted.

A universal editing prefetch contains interpreter code even when its scene has
no graphs. Calibration charges that shape to the interpreter; treating its empty
structure-set key as graph-free otherwise inflates device speed and future costs.
Source estimates use the decoder emitted on the current platform. Backend
coefficients and speed priors remain as listed above.

The planner works in device milliseconds. The correct-frame budget is 1 s of
graph increment. The final-variant budget is three times this device's predicted
cold graph-free compile, clamped to 1–10 s; because both sides scale with `s`,
the specialized share of a plan depends on the backend's coefficients, the
clamps, the cap and the upgrade gate below.

### Edit-aware tiers

Outside the [fixed surface path](#surface-evaluation), the adaptive
planner selects a serving variant for a new set of structures.

- If the installed variant still covers it, nothing compiles. Covered means
  every structure is specialized there or interpretable with its opcode
  families and terminals, and the installed pipeline features (frames, UV1,
  alpha, coat, ...) include the set's. Specialized functions keep their IDs, so
  a structure removed by the edit stays as dead code until the next upgrade, and
  new or changed structures run as interpreter programs.
- If a structural edit exceeds this coverage, the editing interpreter
  includes every opcode family, every plain terminal (those that change
  neither pipeline constants nor shared hooks) and every terminal seen in
  the session. It combines the old and new pipeline features. If the extra
  compile would exceed the correct-frame budget, the renderer limits the
  families to those in the set unless a prefetched interpreter covers it.
- On first load, a small set whose fully specialized variant fits the
  correct-frame budget compiles directly. Otherwise the interpreter uses
  only the set's families.

After installing a graph, the adaptive planner can prefetch an editing
interpreter with the installed pipeline features if it fits the upgrade
budget. A ready interpreter can accept compatible programs without waiting
for a debounce. An empty scene cannot supply this interpreter.

The universal editing variant can start before the scene contains graphs.
It covers all opcode families, terminals and lobes, including the features
needed for emission and opacity queries. When a new set fits, the renderer
uploads the programs and restarts accumulation. Forced tiers and structures
outside the interpreter's coverage keep their own fallback paths.

### Eager editing kernels and signature bounds

On D3D12 and Metal, editing prefetch starts loading the graph compiler
at pipeline creation. It waits one submission interval (80 ms) before
requesting a speculative universal interpreter. A fixed graph supplied
during that interval can start lean compilation immediately and warm a
compatible universal evaluator after the first frame. Disposing the
pipeline cancels the timer.

The compile queue reserves a slot for a first frame or edit. A pending
or ready universal request remains eligible if later calibration raises
its predicted cost. Adding bevel to that accepted family remains eligible
too. Other new capacities and algorithm combinations pay the budget again.
D3D12 retains the 30 s engine-prefetch ceiling, and Metal retains its existing
ceiling. Additional D3D12 requests outside the eager kernel's coverage retain the
lobe-first fallback. Unmeasured backends retain the scene-based sequence.

`universalEditingConstants` supplies an explicit, ordered source contract rather
than spreading the scene's accumulated constants. The cache key and generated
source exclude structure-set IDs and unused per-slot counts. The scene-dependent
fallback signature still controls compatibility with an old displayed graph; it
is metadata and is not part of the universal pipeline's cache identity.

| Input | Universal request rule and cost |
| --- | --- |
| `NUM_MAPS` | Atlas packing and shader capacity are at least 256 (12 KiB of metadata). Existing scene capacities round up in tens, so more than 250 entries can exceed this bound; retain the larger capacity and compile a compatible variant. Bindless metadata stays runtime storage, with its own binding-layout key. |
| TLAS/BLAS stacks | Fix both to the supported maximum of 64 entries: 512 bytes of private integer arrays in BVH2, rather than the scene's smaller arrays. This is storage size, not a register-pressure measurement. |
| Vertex offsets, formats, UV/color/tangent presence, triangle-material offset | Read the existing two uniform vec4s; CPU vertex packing is unchanged. `POSITION_OFF` is always zero in compact packing. Lean kernels retain static offsets. |
| Displacement and frames | Include displacement traversal, UV1, tangent/anisotropy and coat-normal frames. Material data gates their use. |
| Material bevel | A warmed universal queue with runtime offsets selects the full trace. Static layouts can compile on first use. `BEVEL_SAMPLES` remains an independent quality key. |
| Scene/material capabilities | Include every lobe, texture slot, shadow catcher and environment support; material data and the existing scene-feature uniform gate execution. |
| Lights | Include every analytic type and emissive triangles. Counts and light records already use runtime storage; the unused uniform-light capacity stays 64. |
| UDIM and MaterialX normal maps | Enable their readers permanently; tile/color flags and tagged normal indices select the actual behavior. Unused `NUM_UDIM_MAPS` and per-slot counts do not enter the source/key. |
| Alpha | Include scene alpha, MASK and BLEND support. The selected stochastic/deterministic blend algorithm retains a separate key. |
| BLAS layout mask | Include BVH2 alongside the scene's required layouts, so adding dynamic BVH2 geometry to a wide-layout scene reuses its kernel. Other layout families still need another variant. |
| Dispersion, caustics, sampling pattern, bevel samples | Retain algorithm/quality keys; forcing a different algorithm can change sample streams or output. Caustic/research kernels keep their existing requests. |
| `USE_RR`, `RR_MAX` | Keep the existing invariant settings: true and 12. They are not scene-dependent. |
| Graph shader key | Every terminal and opcode family, independent of installed structures; only the measurement salt changes between cold trials. Forced tiers or uninterpretable structures keep their fallback. |
| Binding mode, baked constants and backend | Retain resource/compiler compatibility keys. Device loss or another Engine/device needs its own pipeline objects; identical source can reuse persistent driver/browser caches. |

Compiling all four BLAS layouts into one eager kernel was rejected because the
resulting inlined traversal/opacity copies made cold compilation substantially
longer and delayed the first frame. Every material query mode remains included;
additional BLAS layouts use compatible fallback variants. The bounded kernel does
not guarantee one pipeline for every possible scene or render configuration.

The signature rules and existing runtime vertex layout apply to Metal as well as
D3D12. The D3D12 decoder, shared surface/opacity loop, universal query mode and
texture-slot loop are selected through `graphCompilerBackend()`. No resolved
material, BSDF, surface-interaction, path or host buffer layout changes. Metal
keeps its decoder and direct query shape unless explicitly enabled for a
measurement. Vulkan keeps static vertex offsets until it is measured.

Within a compatible feature set, parameter, transform and visibility edits
reuse the pipeline. Parameters live in material records and tier decisions
stay fixed while the structure set is unchanged.

### Upgrades

The adaptive planner starts a tier upgrade when all four conditions hold.

1. The structure set has been unchanged for 2 s.
2. Its predicted compile, including the graph-free part, is at most 10 s. A WebGPU
   compile cannot be cancelled and an edit discards it; on a driver that
   serializes compiles an edit's own compile would also wait behind it.
3. No other pipeline compile is running or queued, so upgrades never pile up.
4. `(remaining − compile) × gain > 1.5 × compile`. Remaining time is the samples
   left to the render target times the measured wall time per sample; without a
   target it is the time already rendered on this view, at most 60 s. Gain is the
   expected per-sample saving: 0.2 for removing all interpreter work (measured
   0.07–0.35 by scene) and half of that times the planner coverage for a mixed
   variant, which keeps the interpreter's presence cost.

Compiles that render an edit correctly never wait behind background work in the
pass's compile queue: they start first, and upgrades and the prefetch start only
while a compile slot stays free for an edit. A structure change while the upgrade
compiles discards its result. When the
upgrade installs, the serving variant stays cached and the two are compared on
the same view in interleaved phases (final, serving, serving, final, final,
serving), each at least 250 ms and 8 samples. GPU timestamps decide when each
variant has at least three over its phases, read back through a small pool of
buffers attributed to the variant that traced them (the readback can stall for a
whole phase behind a deep queue). Wall time per sample is the fallback, but
Render's realtime pacing derives it from its own estimate and can invert small
differences. The upgrade stays if it is at
least 3 % faster. Otherwise the serving variant returns, the structure set is not
upgraded again, and the device cap drops to 70 % of the rejected variant's
specialized source (at least 16 KB). The measured gain replaces the 0.2 prior for
later decisions in the scene.

An internal measurement switch (`setMaterialGraphPlanner`) can force one tier,
replace the compile model, budgets or policy constants, fix `s`, plan with
another backend's coefficients to simulate a slower compiler, salt the
interpreter source, and observe installations, upgrade decisions and compile
samples.

## Compilation and installation

Native raw descriptors preserve authored IDs separately from the exact structural
key. Parameters, texture references and IDs do not alter generated source. The
existing scene-preparation thread seeds fallback graphs from the installed scene,
prepares a candidate and publishes through the existing cancellation boundary.
No frame planner or second scheduler is introduced. Native material buffers use
the same parameter packing as the browser. Sparse material packets include graph
metadata so incremental edits update diagnostics without rebuilding pipelines.

The native pipeline cache admits a candidate only after its GPU error scopes
succeed. A failed graph compilation keeps the old scene and target accumulation;
a first failure prepares the authored constants through the same scene path.
An installed target can continue dispatching while a graph candidate is pending,
provided its other inputs match. Publication may retire that target between the
readiness check and dispatch; that single stale-target status retries on the next
tick. Metal uses process-local source/pipeline caches. The optional wgpu cache
is Vulkan-only; graphs add no disk-cache format.

`MaterialGraphState` snapshots requested and installed plans. Backend caches
still own scheduling. Parameter/assignment changes covered by the installed
structure set can install without compiling. Interactive changes to the set
can wait for a short debounce. A ready universal interpreter or a blocking
offline request for a fixed plan can skip that wait. When layouts match,
WebGPU can continue tracing with the old variant and its parameter records
until it installs the new records and pipeline together.

WebGPU compiles serving and upgrade variants through the same queue.
Switching tiers for unchanged structures keeps accumulation. Different
evaluation orders can change rounding, especially in chains of procedural
noise and arithmetic. A small HDR difference can persist in temporal
history. Compare matched sample sequences and reset history before comparing
steady variants. Test the transition separately to catch switching artifacts.

Only a plan matching the current request can install. Validation/compile failures
retain the successful plan and appear in the existing engine diagnostics. A
successful structural installation advances a generation observed independently
by each render target, restarting its accumulation without changing the shared
display schedule. WebGPU uses the existing bounded variant and shader caches.

Geometry inputs use the hit's local/world transforms and primary tangent frame.
The browser specialization enables frame construction only for reachable frame
inputs, normal/anisotropy terminals, or graph materials with constant anisotropy.
Lobe, transmission and UV1 capabilities likewise follow reachable terminals and
inputs; editable selectors retain all of their possible UV sets.
The material template returns the shading normal. A connected coat normal
also writes its direction through a pointer to the hit context. Explicit calls
cover surface integration, volume integration,
picking and AOV entry points. Native hardware traversal supplies its candidate
instance to the same opacity boundary. MaterialX normal slots use the template's
post-transform normal hook, including light-tracing and photon emitters.
`MXResult` contains only the scene's reachable terminals and the fallback fields
needed to recompute emission. Ordinary material hits skip graph evaluation.
The MaterialX frame flag shares the existing direction flag word: bit 0 selects
texture/rotation directions, bit 1 selects the MaterialX frame. Keep this value
struct's size stable; a separate graph boolean caused a substantial Metal kernel
slowdown even on hits without a graph. The allocation mechanism is driver-dependent.
MaterialX normalmap defaults use world-space geometry;
explicit geometry nodes default to object space. Image nodes reuse the existing
texture decoding, filtering and UDIM path.

The browser library lowers image networks during material preparation when
existing slots preserve their operations. The authored graph/material remain
unchanged. Slot plans support fixed UV sets, affine scale/offset, channel
selection, uniform gain and default world-space normalmap frames. Source Texture
UV transforms follow graph coordinates; color decoding remains at the sample
site. Nonzero bias, nonlinear math, scalar sRGB decoding, projected UVs,
conflicting combined maps, transmission-medium or glTF anisotropy conversion
contexts, and unavailable resources retain the graph. Additional coat, specular
and fuzz slots require bounded image channels to preserve their clamp order.

Channel variants are cached by source identity/version and swizzle; sampler
variants additionally include UV, wrap, encoding and normal-frame metadata.
Raw pixel arrays are reordered without changing their component type. DOM
images use the atlas's Canvas color conversion and a CPU pixel readback. Each
source is read once per preparation batch. Nonopaque sources retain the graph
because Canvas alpha composition/resizing would otherwise change channel
values. Failed copies retain the graph until source invalidation. Logical samplers over the same derived pixels share atlas
storage or bindless GPU images. Gains do not enter the image-cache key.

Lowered plans use internal material snapshots. Gain-only edits repack parameters;
resource/sampler changes rebuild texture metadata without graph compilation.
A transition to graph evaluation stages authored and retained slot images while
the requested shader compiles. Packing selects installed slot overrides or the
authored rows before applying graph outputs, so disconnecting a terminal restores
its authored constants/maps at installation. Slot snapshots override only connected
inputs; unconnected material edits remain live. Reachable coat, transmission and
metal slot capabilities stay enabled through zero-gain edits, avoiding a new
program when a compatible gain crosses zero. A table retains capabilities needed
by either staged result until its resources are rebuilt. Validation failures retain
the installed result. The normal frame uses
an internal half-integer normal-map index, so truncation still addresses the
original texture. No public Texture option or native descriptor is required.
The ordinary cotangent normal path remains unchanged.

## Current boundaries

The typed graph API rejects unknown categories, input variants and terminal
semantics as whole graphs. WebGPU and native evaluate lit emission at surface
hits and sampled light points. The interpreter shares the evaluation site.
Emission and coat absorption can use UV0/UV1, position, interpolated vertex
normals and the sampled instance transforms. Both paths use the same fallback
slots and apply coat absorption once. Projected UVs, tangents and normal maps
in those branches trigger located diagnostics and constant fallback.
Unrelated branches retain the full surface context. Unlit emission stays
outside the light distribution.

The light proposal uses fallback emission RGB or unit white when luminance is
at most 1e-8. CPU triangle selection weights its luminance by world-space area.
Material packing writes the same RGB to `materialsBuffer.emission` for
emissive-hit MIS. The graph and coat change the emitted contribution while
the proposal PDF stays fixed. Concentrated emission can increase variance.
Visible instance bindings include black fallback emitters. Graph edits and
changes to transport or membership refresh the light distribution.

WebGPU and native store the GPU instance slot in the seventh texel of an
emissive triangle. The other three components contain the vertex indices
needed for interpolated normals. Collection keeps the source instance ordinal
and remaps it after visibility changes or reordering. Invalid transforms are
omitted. Light tracing and photon mapping use constant lit emission.

Coverage is evaluated before alpha texture factors and mode resolution.
The coverage program has two optional outputs. Shadow traversal prefers
`shadowOpacity` when present and otherwise uses `opacity`. Both use the same
UV and position context. Frame-dependent coverage is rejected. Automatic
coverage enables alpha traversal. Subsurface, volume, displacement and
tangent terminals are unsupported.

Environment graphs specialize their numeric parameters. Lighting and camera
misses use the rotated unit direction as position. Light sampling still uses
the original environment map distribution.

Keep official numerical-reference files and experiment data outside the source
tree. Tests compare behavior and GPU HDR output, not snapshots of template text.
