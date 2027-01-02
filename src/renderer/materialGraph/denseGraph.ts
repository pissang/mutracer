import {graphBins, graphSlot, WORKGROUP_SIZE} from '../continuationLayout.js';
import {MATERIAL_ROW_COUNT, materialLayoutFields} from '../materialLayoutSchema.js';
import {
    DENSE_DEST_BITS, DENSE_EXTRA_SHIFT, DENSE_NEEDS_FRAME, DENSE_NEEDS_NORMAL, DENSE_NEEDS_UV,
    DENSE_TYPE_SHIFT, DENSE_WIDTH_SHIFT, DEST_SHIFT, EXTENDED_REGISTERS, graphRegisterBudget, MUL_ADD, OP_BITS, SUB_BITS
} from './bytecode.js';
import {compactGraphPassDecls, compactGraphPassLoad, graphGeometryNeeds} from './compactHit.js';
import {queue, type QueueLayout} from './deferred.js';
import {maxProgramRegisters} from './fixed.js';
import {
    GRAPH_INSTRUCTION_FLOATS, graphEntryOperations, GraphOp, graphOperationSwitch, operationFilter, operandCode, OperandKind,
    type GraphProgram, type OperationFilter
} from './interpreter.js';
import {graphTerminals, type GraphIR} from './ir.js';
import {terminalTypes, width} from './nodes.js';
import {graphMathHelpers} from './mathShader.js';
import type {PerlinMode} from './noiseShader.js';
import {resultSlot, terminalNames} from './queuedResults.js';

const materialFields = materialLayoutFields();
const pad1Field = materialFields.find(f => f.name === '_padding1')!;
const pad2Field = materialFields.find(f => f.name === '_padding2')!;
const PAD1_ROW = pad1Field.row, PAD1_COMP = 'xyzw'[pad1Field.component];
const PAD2_ROW = pad2Field.row, PAD2_COMP = 'xyzw'[pad2Field.component];
// Approximate generated code size per distinct topology, independent of
// material instance count and parameter values. A noise loop costs more than
// an ALU node. Keep a conservative crossover between small and large shaders.
const STRUCTURE_COST = 8, NOISE_LOOP_COST = 12, INTERPRETER_THRESHOLD = 320;

export function shouldInterpretDeferredGraphs(
    programs: readonly (GraphProgram | undefined)[] | undefined,
    mode: 'auto' | 'interpret' | 'specialize' = 'auto',
): boolean {
    if (!programs?.length || mode === 'specialize') return false;
    let score = 0, registerBanks = 1;
    for (const p of programs) {
        if (!p?.queuedSurface) return false;
        // All lanes pay for the widest register file. Require more generated
        // code to offset that cost, especially for long chains of cheap ALU ops.
        registerBanks = Math.max(registerBanks, Math.ceil(p.registers / EXTENDED_REGISTERS));
        score += STRUCTURE_COST + p.dynamicNodes + NOISE_LOOP_COST * p.noiseNodes;
    }
    return mode === 'interpret' || score >= INTERPRETER_THRESHOLD * registerBanks;
}

export interface DenseProgramEntry {
    header: Float32Array;
    program: GraphProgram;
    surface: number[];
    opacity: number[];
}

function encodeDenseInstruction(code: number[], at: number, out: number[]): number {
    const op = code[at], sub = code[at + 1], dst = code[at + 2], typeWord = code[at + 3];
    const w = typeWord & 15, tid = typeWord >> 4;
    const typeTag = tid === 1 ? 1 : tid === 2 ? 2 : (tid === 3 || tid === 4) ? 3 : 0;
    let maxK = -1;
    for (let k = 10; k >= 0; k--) {
        if (code[at + 4 + k] >= 0) { maxK = k; break; }
    }
    const extra = maxK <= 2 ? 0 : maxK <= 6 ? 1 : 2;
    const header = op | (sub << OP_BITS) | (dst << DEST_SHIFT) | (w << DENSE_WIDTH_SHIFT)
        | (extra << DENSE_EXTRA_SHIFT) | (typeTag << DENSE_TYPE_SHIFT);
    out.push(header, code[at + 4], code[at + 5], code[at + 6]);
    if (extra >= 1) out.push(code[at + 7], code[at + 8], code[at + 9], code[at + 10]);
    if (extra >= 2) out.push(code[at + 11], code[at + 12], code[at + 13], code[at + 14]);
    return 1 + extra;
}

function programNeedsMask(program: GraphProgram): number {
    const needs = program.queuedSurface
        ? graphGeometryNeeds(program.queuedSurface, true)
        : {uv: true, normal: true, frame: true};
    return (needs.uv ? DENSE_NEEDS_UV : 0)
        | (needs.normal ? DENSE_NEEDS_NORMAL : 0)
        | (needs.frame ? DENSE_NEEDS_FRAME : 0);
}

/** Append dense vec4f parameter and bytecode streams after the legacy material
 * records, storing vec4f offsets in unused rows of emission slot 0 (row 1) and
 * each program header (row 2). Output length is padded to whole material records. */
export function denseGraphTail(
    bufferRecords: number,
    chunks: (number[] | Float32Array)[],
    entries: ReadonlyMap<string, DenseProgramEntry>,
    bindings: readonly [material: number, key: string, start: number][],
    emissionSlots: number,
) {
    const baseVec4 = (bufferRecords + chunks.length) * MATERIAL_ROW_COUNT;
    const tail: number[] = [];
    // One vec4f per parameter, instead of a full material record per load.
    for (const [, key, start] of bindings) {
        const entry = entries.get(key);
        if (!entry) continue;
        const paramVec4Base = baseVec4 + tail.length / 4;
        const count = entry.program.parameterWidths.length;
        for (let i = 0; i < count; i++) {
            const v = chunks[start + emissionSlots + i];
            tail.push(v?.[0] ?? 0, v?.[1] ?? 0, v?.[2] ?? 0, v?.[3] ?? 0);
        }
        // Emission slot 0 only occupies row 0 (emissionColor); row 1 holds denseParamVec4Base.
        // Do not mutate the original emission color, which can alias the scene.
        const color = chunks[start];
        chunks[start] = [color[0], color[1], color[2], 0, paramVec4Base];
    }
    // Pack variable-width (1..3 vec4f) bytecode per program for surface + opacity.
    for (const entry of entries.values()) {
        const progVec4Base = baseVec4 + tail.length / 4;
        let surfVec4 = 0, opacVec4 = 0;
        for (let at = 0; at < entry.surface.length; at += GRAPH_INSTRUCTION_FLOATS) {
            surfVec4 += encodeDenseInstruction(entry.surface, at, tail);
        }
        for (let at = 0; at < entry.opacity.length; at += GRAPH_INSTRUCTION_FLOATS) {
            opacVec4 += encodeDenseInstruction(entry.opacity, at, tail);
        }
        const totalVec4 = surfVec4 + opacVec4;
        const mask = programNeedsMask(entry.program);
        // Header rows 0..1 hold legacy counts/mask/ordinal; row 2 holds dense stream metadata.
        entry.header.set([progVec4Base, surfVec4, totalVec4, mask], 8);
    }
    return tail;
}

function denseMathHelpers(uses: OperationFilter, hasSpec: boolean, vectorCells: boolean, perlin: PerlinMode) {
    const place2d = hasSpec || uses(GraphOp.Place2d) || uses(GraphOp.Image, 2, 3, 4);
    return graphMathHelpers({
        rotate2d: place2d || uses(GraphOp.Rotate, 0),
        place2d,
        normalmap: hasSpec || uses(GraphOp.Normalmap) || uses(GraphOp.Image, 4),
        hsv: hasSpec || uses(GraphOp.Hsv),
        rotate3d: hasSpec || uses(GraphOp.Rotate, 1),
        noise: hasSpec || (uses(GraphOp.Noise) && {
            perlin: uses(GraphOp.Noise, 0, 1, 2),
            cell: uses(GraphOp.Noise, 3, 4),
            worley: uses(GraphOp.Noise, 5, 6),
            only3d: !uses(GraphOp.Noise, 0, 3, 5),
        }),
    }, vectorCells, perlin);
}

export interface DenseGraphModuleOptions {
    programs: readonly GraphProgram[];
    specialized: readonly GraphIR[];
    specializedFunctions: string;
    recordDecl: string;
    sampleCode: string;
    matrices: string;
    layout: QueueLayout;
    direct: boolean;
    directOperands: boolean;
    salt: number;
    vectorCells: boolean;
    perlin: PerlinMode;
}

/** Lean `graphPass` compute module backed by a flat `array<vec4f>` material
 * buffer, dense variable-width bytecode, tight register allocation, pruned math
 * and opcode switches, and warp-uniform compact attribute gating. */
export function denseGraphInterpreterModule(opts: DenseGraphModuleOptions): string {
    const {programs, specialized, specializedFunctions, recordDecl, sampleCode, matrices, layout, direct, directOperands, salt, vectorCells, perlin} = opts;
    const ops = graphEntryOperations(programs, 'queued');
    const uses = operationFilter(ops);
    const R = graphRegisterBudget(maxProgramRegisters(programs));
    const hasOpacity = programs.some(p => p.opacity.instructions.length > 0);
    const hasCopy = uses(GraphOp.Copy);
    const hasGltfImage = uses(GraphOp.Image, 2, 3, 4);
    const allGraphs = specialized.concat(programs.map(p => p.queuedSurface!));
    const compact = !!layout.compactHit;
    const allNeeds = compact ? allGraphs.map(g => graphGeometryNeeds(g, layout.frames)) : [];
    const unionNeeds = compact ? {
        uv: allNeeds.some(n => n.uv),
        normal: allNeeds.some(n => n.normal),
        frame: allNeeds.some(n => n.frame),
    } : {uv: false, normal: false, frame: false};
    const compactDecls = compact ? compactGraphPassDecls(allNeeds, layout.compactVertex ?? {compactVertices: true}, layout.frames) : '';
    const needMatrices = compact || specialized.length > 0 || !directOperands || uses(GraphOp.Geometry, 1, 2, 3, 4) || uses(GraphOp.Transform);
    const inlineHotAlu = uses(GraphOp.Binary, 0) && uses(GraphOp.Binary, 2);
    // Derive the decoder signature from the operands emitted by this switch.
    let needExtra = false;
    const operand = (k: number) => {
        if (k < 3) return `x${k}`;
        needExtra = true;
        return `mx_extra(pc, ${k - 3}, pbase, ${directOperands ? '' : 'ctx, '}regs)`;
    };
    const operations = graphOperationSwitch({
        uses, operand, ctx: '(*ctx)', code0: 'code0', hasFactor: 'hasFactor', inlineHotAlu, salt,
    });
    const execParams = [
        'op: i32, sub: i32, w: i32, color: bool',
        ...(hasCopy ? ['code0: i32'] : []),
        ...(hasGltfImage ? ['hasFactor: bool'] : []),
        'x0: vec4f, x1: vec4f, x2: vec4f',
        ...(needExtra ? [`pc: i32, pbase: i32, regs: ptr<function, array<vec4f, ${R}>>`] : []),
        'ctx: ptr<function, MXContext>',
    ].join(', ');
    const execArgs = [
        'op, sub, w, typeTag == 3',
        ...(hasCopy ? ['row0.y'] : []),
        ...(hasGltfImage ? ['extra == 2 && i32(materialsVec4[pc + 2].w) >= 0'] : []),
        'x0, x1, x2',
        ...(needExtra ? ['pc, pbase, &regs'] : []),
        '&ctx',
    ].join(', ');
    const specParameter = specialized.length
        ? `fn mx_parameter(base: i32, slot: i32) -> vec4f { return materialsVec4[(base + slot) * ${MATERIAL_ROW_COUNT}]; }\n`
        : '';
    // Keep instance index instead of mat4x4f transforms in MXContext so the
    // main interpreter loop and noise octaves do not hold 32 live matrix floats.
    const ctxFields = 'uv: vec2f, uv1: vec2f, position: vec3f, instance: i32, normal: vec3f, tangent: vec3f, bitangent: vec3f';
    const storeCases = layout.fields
        .map(field => `    case ${graphTerminals.indexOf(field)}: { ${resultSlot(field, '(*h)', graphSlot('index', 'outputs'))} = v${width(terminalTypes[field]) === 1 ? '.x' : '.xyz'}; }`)
        .join('\n');
    const execFn = /* wgsl */ `
fn mx_exec(${execParams}) -> vec4f {
${operations}
}`;

    const opDecoder = directOperands
        ? `fn mx_op(code: i32, pbase: i32, regs: ptr<function, array<vec4f, ${R}>>) -> vec4f {
  if (code < 0) { return vec4f(0.0); }
  let index = code >> 8u;
  if ((code & ${operandCode(OperandKind.Register, 0, 0, 0)}) != 0) { return (*regs)[index]; }
  return materialsVec4[pbase + index];
}`
        : `fn mx_geometry(index: i32, ctx: ptr<function, MXContext>) -> vec4f {
  switch index {
    case 0: { return vec4f((*ctx).uv, 0.0, 0.0); }
    case 1: { return vec4f((mx_w2l((*ctx).instance) * vec4f((*ctx).position, 1.0)).xyz, 0.0); }
    case 2: { return vec4f((*ctx).normal, 0.0); }
    case 3: { return vec4f((*ctx).tangent, 0.0); }
    default: { return vec4f((*ctx).bitangent, 0.0); }
  }
}
fn mx_op(code: i32, pbase: i32, ctx: ptr<function, MXContext>, regs: ptr<function, array<vec4f, ${R}>>) -> vec4f {
  if (code < 0) { return vec4f(0.0); }
  let index = code >> 8u;
  let kind = (code >> 6u) & 3;
  let selector = (code >> 3u) & 7;
  var v: vec4f;
  if (kind == 0) { v = materialsVec4[pbase + index]; }
  else if (kind == 1) { v = (*regs)[index]; }
  else { v = mx_geometry(index, ctx); }
  if (selector == 0) { return mx_canon(v, code & 7); }
  if (selector == 5) { return vec4f(v.xyz, 0.0); }
  return vec4f(v[selector - 1]);
}`;
    const extraHelper = needExtra ? (directOperands
        ? `fn mx_extra(pc: i32, k: i32, pbase: i32, regs: ptr<function, array<vec4f, ${R}>>) -> vec4f {
  return mx_op(i32(materialsVec4[pc + 1 + (k >> 2u)][k & 3]), pbase, regs);
}`
        : `fn mx_extra(pc: i32, k: i32, pbase: i32, ctx: ptr<function, MXContext>, regs: ptr<function, array<vec4f, ${R}>>) -> vec4f {
  return mx_op(i32(materialsVec4[pc + 1 + (k >> 2u)][k & 3]), pbase, ctx, regs);
}`) : '';
    const opCall = (codeExpr: string) => directOperands ? `mx_op(${codeExpr}, pbase, &regs)` : `mx_op(${codeExpr}, pbase, &ctx, &regs)`;
    const runFn = /* wgsl */ `
fn mx_store(index: u32, terminal: i32, v: vec4f) {
  let h = &${graphSlot('index')};
  switch terminal {
${storeCases}
    default: {}
  }
}
fn mx_run(progStart: i32, surfaceEnd: i32, progEnd: i32, pbase: i32, index: u32, initialCtx: MXContext) {
  var ctx = initialCtx;
  var regs: array<vec4f, ${R}>;
  var pc = progStart;
  while (pc < progEnd) {
${hasOpacity ? `    if (pc == surfaceEnd) { ctx.normal = vec3f(0.0, 0.0, 1.0); ctx.tangent = vec3f(1.0, 0.0, 0.0); ctx.bitangent = vec3f(0.0, 1.0, 0.0); }` : ''}
    let row0 = vec4i(materialsVec4[pc]);
    let bits = row0.x;
    let op = bits & ${(1 << OP_BITS) - 1};
    let sub = (bits >> ${OP_BITS}u) & ${(1 << SUB_BITS) - 1};
    let x0 = ${opCall('row0.y')};
    if (op == ${GraphOp.Store}) { mx_store(index, sub, x0); pc += 1; continue; }
    let dst = (bits >> ${DEST_SHIFT}u) & ${(1 << DENSE_DEST_BITS) - 1};
    let w = (bits >> ${DENSE_WIDTH_SHIFT}u) & 7;
    let extra = (bits >> ${DENSE_EXTRA_SHIFT}u) & 3;
    let typeTag = (bits >> ${DENSE_TYPE_SHIFT}u) & 3;
    let x1 = ${opCall('row0.z')};
    let x2 = ${opCall('row0.w')};
    var v: vec4f;
${inlineHotAlu ? `    if (op == ${GraphOp.Binary} && sub <= 2) {
      v = fma(x0, vec4f(1.0), x1);
      if (sub == 1) { v = fma(x0, vec4f(1.0), -x1); }
      else if (sub == 2) { v = fma(x0, x1, vec4f(0.0)); }
    } else if (op == ${GraphOp.Binary} && sub == ${MUL_ADD}) {
      v = fma(fma(x0, x1, vec4f(0.0)), vec4f(1.0), x2);
    }${uses(GraphOp.Mix) ? ` else if (op == ${GraphOp.Mix}) {
      v = mix(x0, x1, x2);
    }` : ''}${uses(GraphOp.Clamp) ? ` else if (op == ${GraphOp.Clamp}) {
      v = clamp(x0, x1, x2);
    }` : ''} else {
      v = mx_exec(${execArgs});
    }` : `    v = mx_exec(${execArgs});`}
${hasCopy ? `    if (op == ${GraphOp.Copy} && sub == 0) {
      if (typeTag == 2) { v = vec4f(select(0.0, 1.0, v.x != 0.0)); }
      else if (typeTag == 1) { v = vec4f(trunc(v.x)); }
    }` : ''}
    regs[clamp(dst, 0, ${R - 1})] = mx_canon(v, w);
    pc += 1 + extra;
  }
}`;

    const position = compact ? '(mx_l2w_m * vec4f((*h).position, 1.0)).xyz' : '(*h).position';
    const nonCompactTangents = layout.frames ? 'normalize((*h).geomT), normalize((*h).geomB)' : 'vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0)';
    const specDispatch = specialized.length ? specialized.map((g, i) => {
        const output = graphSlot('index', 'outputs');
        const store = terminalNames(g).map(f => `${resultSlot(f, '(*h)', output)} = r.${f};`).join(' ');
        const specLoad = compact ? compactGraphPassLoad(allNeeds[i], layout.compactVertex, {materialsVec4: true}) + '\n' : '';
        return `  if (rawId == ${i + 1}) {
    let base = i32(materialsVec4[mat * ${MATERIAL_ROW_COUNT} + ${PAD2_ROW}].${PAD2_COMP}) + 2;
${specLoad}    let r = mx_eval_${i + 1}(base, ${compact ? `mx_uv, mx_uv1, ${position}, mx_n, mx_gt, mx_gb` : `(*h).uv.xy, (*h).uv.zw, (*h).position, (*h).normal, ${nonCompactTangents}`}, mx_w2l_m, mx_l2w_m, MXResult());
    ${store}
  }`;
    }).join('\n') : '';

    return /* wgsl */ `
@group(0) @binding(1) var<storage, read> instancesBuffer: array<vec4f>;
@group(0) @binding(3) var<storage, read> materialsVec4: array<vec4f>;
${compactDecls}${queue(layout)}
${sampleCode}${specParameter}${needMatrices ? matrices : ''}${specialized.length ? recordDecl : ''}
${denseMathHelpers(uses, specialized.length > 0, vectorCells, perlin)}
${specializedFunctions}
struct MXContext { ${ctxFields}, }
fn mx_canon(v: vec4f, w: i32) -> vec4f { if (w == 1) { return vec4f(v.x); } return select(vec4f(0.0), v, vec4i(1, 2, 3, 4) <= vec4i(w)); }
${opDecoder}
${extraHelper}
${execFn}
${runFn}
@compute @workgroup_size(${WORKGROUP_SIZE},${WORKGROUP_SIZE},1)
fn graphPass(@builtin(global_invocation_id) g: vec3u) {
  let lane = graphLane(g);${direct ? '' : `
  if (lane < ${graphBins}u) { atomicStore(&graphQ.bins[lane], 0u); }`}
  if (graphQ.first + lane >= graphQ.attempted) { return; }
${direct ? '  let index = graphIndex(graphQ.first + lane);' : '  let index = readGraphIndex(sortedTicket(lane));'}
  let h = &${graphSlot('index')};
${layout.splitPair ? `  if ((*h).layer == 0) { atomicAdd(&graphQ.medium, 1u); return; }\n` : ''}  let mat = (*h).material;
  let rawId = i32(materialsVec4[mat * ${MATERIAL_ROW_COUNT} + ${PAD1_ROW}].${PAD1_COMP});
  if (rawId == 0${specialized.length ? ` || rawId > ${specialized.length}` : ' || rawId > 0'}) { atomicAdd(&graphQ.mismatch, 1u); return; }
  let instance = (*h).instance;
${compact || specialized.length ? `  let mx_w2l_m = mx_w2l(instance);
  let mx_l2w_m = mx_l2w(instance);` : ''}
  if (rawId < 0) {
    let progMeta = vec4i(materialsVec4[(-rawId) * ${MATERIAL_ROW_COUNT} + 2]);
    let emitRec = i32(materialsVec4[mat * ${MATERIAL_ROW_COUNT} + ${PAD2_ROW}].${PAD2_COMP});
    let pbase = i32(materialsVec4[emitRec * ${MATERIAL_ROW_COUNT} + 1].x);
${compact ? `    let mx_needs = u32(progMeta.w);
${compactGraphPassLoad(unionNeeds, layout.compactVertex, {materialsVec4: true, needsMask: 'mx_needs'})}` : ''}
    let ctx = MXContext(${compact ? `mx_uv, mx_uv1, ${position}, instance, mx_n, mx_gt, mx_gb` : `(*h).uv.xy, (*h).uv.zw, (*h).position, instance, (*h).normal, ${nonCompactTangents}`});
    mx_run(progMeta.x, progMeta.x + progMeta.y, progMeta.x + progMeta.z, pbase, index, ctx);
  }${specDispatch ? `\n${specDispatch}` : ''}
  atomicAdd(&graphQ.medium, 1u);
}
`;
}
