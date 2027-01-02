import {graphBins, graphSlot, WORKGROUP_SIZE} from '../continuationLayout.js';
import {MATERIAL_FLOAT_COUNT, MATERIAL_ROW_COUNT, materialLayoutFields} from '../materialLayoutSchema.js';
import {
    DENSE_DEST_BITS, DENSE_EXTRA_SHIFT, DENSE_NEEDS_FRAME, DENSE_NEEDS_NORMAL, DENSE_NEEDS_OPACITY, DENSE_NEEDS_UV,
    DENSE_TYPE_SHIFT, DENSE_WIDTH_SHIFT, DEST_SHIFT, graphRegisterBudget, MUL_ADD, OP_BITS, RAMP_EASE, RAMP_LINEAR,
    RAMP_SHARED, SCALE_CHAIN, SLOPE, SUB_BITS, SWIZZLE
} from './bytecode.js';
import {compactGraphPassDecls, compactGraphPassLoad, graphGeometryNeeds} from './compactHit.js';
import {queue, type QueueLayout} from './deferred.js';
import {varyingCategory} from './fold.js';
import {
    GRAPH_INSTRUCTION_FLOATS, graphEntryOperations, GraphOp, graphUnary, operandCode, OperandKind,
    type GraphProgram, type Operations
} from './interpreter.js';
import {graphCategories, GraphSource, graphTerminals, type GraphIR} from './ir.js';
import {terminalTypes, width} from './nodes.js';
import {noiseShader, type NoiseShaderFilter, type PerlinMode} from './noiseShader.js';
import {resultSlot, terminalNames} from './queuedResults.js';

const materialFields = materialLayoutFields();
const pad1Field = materialFields.find(f => f.name === '_padding1')!;
const pad2Field = materialFields.find(f => f.name === '_padding2')!;
const PAD1_ROW = pad1Field.row, PAD1_COMP = 'xyzw'[pad1Field.component];
const PAD2_ROW = pad2Field.row, PAD2_COMP = 'xyzw'[pad2Field.component];
const NOISE_CATEGORIES = new Set(['noise2d', 'noise3d', 'fractal3d', 'cellnoise2d', 'cellnoise3d', 'worleynoise2d', 'worleynoise3d']);

/** Complexity threshold above which deferred `graphPass` runs the dense bytecode
 * interpreter instead of emitting per-structure specialized evaluators. */
export const DEFERRED_INTERPRETER_COMPLEXITY_THRESHOLD = 320;

/** Estimate specialized `graphPass` compile complexity from unfolded dynamic nodes
 * and expensive noise subtrees across all structures. */
export function deferredGraphComplexity(structures: readonly GraphIR[]): number {
    let score = 0;
    for (const graph of structures) {
        const count = graph.nodes.length / 5;
        const uniform = new Array<boolean>(count);
        let dynamicNodes = 0, noiseNodes = 0;
        for (let i = 0; i < count; i++) {
            const category = graphCategories[graph.nodes[i * 5]];
            let isUniform = !varyingCategory(category);
            const first = graph.nodes[i * 5 + 3], end = first + graph.nodes[i * 5 + 4];
            for (let j = first; j < end; j++) {
                const kind = graph.inputs[j * 5 + 2];
                if (kind === GraphSource.Geometry || (kind === GraphSource.Node && !uniform[graph.inputs[j * 5 + 3]])) {
                    isUniform = false;
                }
            }
            uniform[i] = isUniform;
            if (!isUniform) {
                dynamicNodes++;
                if (NOISE_CATEGORIES.has(category)) noiseNodes++;
            }
        }
        score += 8 + dynamicNodes + noiseNodes * 12;
    }
    return score;
}

/** Automatically choose between the dense bytecode interpreter and specialized
 * evaluators for closed deferred `graphPass` pipelines. */
export function shouldInterpretDeferredGraphs(
    programs: readonly (GraphProgram | undefined)[] | undefined,
    mode: 'auto' | 'interpret' | 'specialize' = 'auto',
): boolean {
    if (!programs?.length || mode === 'specialize') return false;
    const queued: GraphIR[] = [];
    for (const p of programs) {
        if (!p?.queuedSurface) return false;
        queued.push(p.queuedSurface);
    }
    if (mode === 'interpret') return true;
    return deferredGraphComplexity(queued) >= DEFERRED_INTERPRETER_COMPLEXITY_THRESHOLD;
}

export interface DenseProgramEntry {
    headerRecord: number;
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

function programNeedsMask(program: GraphProgram, hasOpacity: boolean): number {
    const needs = program.queuedSurface
        ? graphGeometryNeeds(program.queuedSurface, true)
        : {uv: true, normal: true, frame: true};
    return (needs.uv ? DENSE_NEEDS_UV : 0)
        | (needs.normal ? DENSE_NEEDS_NORMAL : 0)
        | (needs.frame ? DENSE_NEEDS_FRAME : 0)
        | (hasOpacity ? DENSE_NEEDS_OPACITY : 0);
}

/** Append dense vec4f parameter and bytecode streams after the legacy material
 * records, storing vec4f offsets in unused rows of emission slot 0 (row 1) and
 * each program header (row 2). Output length is padded to whole material records. */
export function packDenseGraphTail(
    packed: Float32Array,
    bufferRecords: number,
    chunks: (number[] | Float32Array)[],
    entries: ReadonlyMap<string, DenseProgramEntry>,
    bindings: readonly [material: number, key: string, start: number][],
    emissionSlots: number,
): Float32Array {
    if (!entries.size) return packed;
    const baseVec4 = packed.length / 4;
    const tail: number[] = [];
    // Pack dense per-material parameters (1 vec4f per slot) so graphPass stays in L1/L2.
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
        packed[(bufferRecords + start) * MATERIAL_FLOAT_COUNT + 4] = paramVec4Base;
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
        const mask = programNeedsMask(entry.program, opacVec4 > 0);
        // Header rows 0..1 hold legacy counts/mask/ordinal; row 2 holds dense stream metadata.
        const headerRow2 = entry.headerRecord * MATERIAL_FLOAT_COUNT + 8;
        packed[headerRow2] = progVec4Base;
        packed[headerRow2 + 1] = surfVec4;
        packed[headerRow2 + 2] = totalVec4;
        packed[headerRow2 + 3] = mask;
    }
    const rawFloats = packed.length + tail.length;
    const alignedFloats = Math.ceil(rawFloats / MATERIAL_FLOAT_COUNT) * MATERIAL_FLOAT_COUNT;
    const out = new Float32Array(alignedFloats);
    out.set(packed);
    out.set(tail, packed.length);
    return out;
}

function denseMathHelpers(ops: Operations, specialized: readonly GraphIR[], vectorCells: boolean, perlin: PerlinMode): string {
    const hasSpec = specialized.length > 0;
    const hasOp = (op: GraphOp, ...subs: number[]) => {
        const set = ops.get(op);
        if (!set) return false;
        return subs.length ? subs.some(s => set.has(s)) : set.size > 0;
    };
    const needPlace2d = hasSpec || hasOp(GraphOp.Place2d) || hasOp(GraphOp.Image, 2, 3, 4);
    const needRotate2d = hasSpec || needPlace2d || hasOp(GraphOp.Rotate, 0);
    const needNormalmap = hasSpec || hasOp(GraphOp.Normalmap) || hasOp(GraphOp.Image, 4);
    const needHsv = hasSpec || hasOp(GraphOp.Hsv);
    const needRotate3d = hasSpec || hasOp(GraphOp.Rotate, 1);
    let code = '';
    if (needRotate2d) {
        code += `fn mx_rotate(p: vec2f, degrees: f32) -> vec2f { let a=degrees*0.017453292519943295; return vec2f(cos(a)*p.x-sin(a)*p.y,sin(a)*p.x+cos(a)*p.y); }\n`;
    }
    if (needPlace2d) {
        code += `fn mx_place2d(uv:vec2f,pivot:vec2f,scale:vec2f,angle:f32,offset:vec2f,order:f32) -> vec2f {
  if(order<0.5) { return mx_rotate((uv-pivot)/scale,angle)-offset+pivot; }
  return mx_rotate(uv-pivot-offset,angle)/scale+pivot;
}\n`;
    }
    if (needNormalmap) {
        code += `fn mx_normalmap(value:vec3f,scale:vec2f,n:vec3f,t:vec3f,b:vec3f) -> vec3f {
  var d=value*2.0-1.0; if(dot(value,value)==0.0){d=vec3f(0.0,0.0,1.0);}
  return normalize(t*d.x*scale.x+b*d.y*scale.y+n*d.z);
}\n`;
    }
    if (needHsv) {
        code += `fn mx_hsvtorgb(value:vec3f) -> vec3f {
  if(value.y<0.0001){return vec3f(value.z);}
  let h=fract(value.x)*6.0;
  let wave=abs((vec3f(h)+vec3f(0.0,4.0,2.0))-6.0*floor((vec3f(h)+vec3f(0.0,4.0,2.0))/6.0)-3.0)-1.0;
  return value.z*mix(vec3f(1.0),clamp(wave,vec3f(0.0),vec3f(1.0)),vec3f(value.y));
}
fn mx_rgbtohsv(value:vec3f) -> vec3f {
  let high=max(value.x,max(value.y,value.z));let low=min(value.x,min(value.y,value.z));let delta=high-low;
  var saturation=0.0;if(high>0.0){saturation=delta/high;}if(saturation<=0.0){return vec3f(0.0,saturation,high);}
  var hue=(value.y-value.z)/delta;
  if(value.x<high){if(value.y>=high){hue=2.0+(value.z-value.x)/delta;}else{hue=4.0+(value.x-value.y)/delta;}}
  hue/=6.0;if(hue<0.0){hue+=1.0;}return vec3f(hue,saturation,high);
}\n`;
    }
    if (hasSpec || hasOp(GraphOp.Noise)) {
        const filter: NoiseShaderFilter | undefined = hasSpec ? undefined : {
            perlin: hasOp(GraphOp.Noise, 0, 1, 2),
            cell: hasOp(GraphOp.Noise, 3, 4),
            worley: hasOp(GraphOp.Noise, 5, 6),
            wrappers: false,
            only3d: !hasOp(GraphOp.Noise, 0, 3, 5),
        };
        code += noiseShader(vectorCells, perlin, filter);
    }
    if (needRotate3d) {
        code += `fn mx_rotate3d(p:vec3f,degrees:f32,axis:vec3f) -> vec3f {
  let n=normalize(axis);let a=degrees*0.017453292519943295;let c=cos(a);let s=sin(a);
  return p*c-cross(n,p)*s+n*dot(n,p)*(1.0-c);
}\n`;
    }
    return code;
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
    extended: boolean;
    salt: number;
    vectorCells: boolean;
    perlin: PerlinMode;
}

/** Lean `graphPass` compute module backed by a flat `array<vec4f>` material
 * buffer, dense variable-width bytecode, tight register allocation, pruned math
 * and opcode switches, and warp-uniform compact attribute gating. */
export function denseGraphInterpreterModule(opts: DenseGraphModuleOptions): string {
    const {programs, specialized, specializedFunctions, recordDecl, sampleCode, matrices, layout, direct, directOperands, extended, salt, vectorCells, perlin} = opts;
    const ops = graphEntryOperations(programs, 'queued');
    const uses = (op: GraphOp, ...subs: number[]) => {
        const set = ops.get(op);
        if (!set) return false;
        return subs.length ? subs.some(s => set.has(s)) : set.size > 0;
    };
    const cases = (op: GraphOp, values: readonly string[]) => values
        .map((v, i) => uses(op, i) ? `        case ${i}: { return ${v}; }` : '')
        .filter(Boolean).join('\n');
    const maxRegs = Math.max(1, ...programs.map(p => p.registers));
    const R = graphRegisterBudget(maxRegs, extended);
    const hasOpacity = programs.some(p => p.opacity.instructions.length > 0);
    const hasCopy = uses(GraphOp.Copy);
    const hasGltfImage = uses(GraphOp.Image, 2, 3, 4);
    const maxExtraArgs = hasGltfImage ? 8
        : uses(GraphOp.Remap) ? 6
        : uses(GraphOp.Noise, 5, 6) ? 5
        : uses(GraphOp.Image, 1) ? 4
        : (uses(GraphOp.Noise, 2) || uses(GraphOp.Ramp) || uses(GraphOp.Place2d)) ? 3
        : uses(GraphOp.Normalmap) ? 2
        : (uses(GraphOp.Combine) || uses(GraphOp.If)) ? 1 : 0;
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
    const needExtra = maxExtraArgs > 0;
    const only3dNoise = !uses(GraphOp.Noise, 0, 3, 5);
    const inlineHotAlu = uses(GraphOp.Binary, 0) && uses(GraphOp.Binary, 2);
    const a = (k: number) => k < 3 ? `x${k}` : (directOperands ? `mx_extra(pc, ${k - 3}, pbase, regs)` : `mx_extra(pc, ${k - 3}, pbase, ctx, regs)`);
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
    const binaryCases = [
        !inlineHotAlu && uses(GraphOp.Binary, 0) ? '        case 0: { return fma(x, vec4f(1.0), y); }' : '',
        !inlineHotAlu && uses(GraphOp.Binary, 1) ? '        case 1: { return fma(x, vec4f(1.0), -y); }' : '',
        !inlineHotAlu && uses(GraphOp.Binary, 2) ? '        case 2: { return fma(x, y, vec4f(0.0)); }' : '',
        ...['x / y', 'x - y * floor(x / y)', 'pow(x, y)', 'min(x, y)', 'max(x, y)', 'vec4f(dot(x, y))', 'vec4f(cross(x.xyz, y.xyz), 0.0)', 'atan2(x, y)']
            .map((expr, idx) => uses(GraphOp.Binary, idx + 3) ? `        case ${idx + 3}: { return ${expr}; }` : ''),
        uses(GraphOp.Binary, 2) ? `        case ${SCALE_CHAIN}: { return fma(fma(x, y, vec4f(0.0)), ${a(2)}, vec4f(0.0)); }` : '',
        uses(GraphOp.Binary, 2) && uses(GraphOp.Binary, 1) ? `        case ${SLOPE}: { return fma(x, vec4f(fma(y.x, 1.0, -${a(2)}.x)), vec4f(0.0)); }` : '',
        !inlineHotAlu && uses(GraphOp.Binary, 0) && uses(GraphOp.Binary, 2) ? `        case ${MUL_ADD}: { return fma(fma(x, y, vec4f(0.0)), vec4f(1.0), ${a(2)}); }` : '',
    ].filter(Boolean).join('\n');
    const unaryCases = cases(GraphOp.Unary, graphUnary.map(name =>
        name === 'normalize' ? 'select(normalize(x),sign(x),w==1)' : `${name === 'ln' ? 'log' : name}(x)`));
    const execFn = /* wgsl */ `
fn mx_exec(${execParams}) -> vec4f {
  switch op {
${uses(GraphOp.Unary) ? `    case ${GraphOp.Unary}: {
      let x = x0;
      switch sub {
${unaryCases}
        default: { return x; }
      }
    }` : ''}
${uses(GraphOp.Binary) ? `    case ${GraphOp.Binary}: {
      let x = x0; let y = x1;
      switch sub {
${binaryCases}
        default: { return x; }
      }
    }` : ''}
${!inlineHotAlu && uses(GraphOp.Mix) ? `    case ${GraphOp.Mix}: { return mix(x0, x1, x2); }` : ''}
${!inlineHotAlu && uses(GraphOp.Clamp) ? `    case ${GraphOp.Clamp}: { return clamp(x0, x1, x2); }` : ''}
${hasCopy ? `    case ${GraphOp.Copy}: {
      var x = x0;
      let fw = code0 & 7;
      if (sub == 0 && fw > 1 && fw < 4 && w == 4) { x.w = 1.0; }
      return x;
    }` : ''}
${uses(GraphOp.Combine) ? `    case ${GraphOp.Combine}: {
      if (sub >= ${SWIZZLE}) {
        let k = sub - ${SWIZZLE}; let src = x0;
        var mid = src[(k / 3) % 3];
        if (k >= 27) { mid *= x1.x; }
        return vec4f(src[k % 3], mid, src[(k / 9) % 3], 0.0);
      }
      return vec4f(x0.x, x1.x, x2.x, ${a(3)}.x);
    }` : ''}
${uses(GraphOp.Extract) ? `    case ${GraphOp.Extract}: { return vec4f(x0[clamp(i32(x1.x), 0, 3)]); }` : ''}
${uses(GraphOp.If) ? `    case ${GraphOp.If}: { return select(${a(3)}, x2, select(x0.x == x1.x, x0.x > x1.x, sub == 0)); }` : ''}
${uses(GraphOp.Remap) ? `    case ${GraphOp.Remap}: {
      let lo = ${a(3)}; let hi = ${a(4)};
      var v = (x0 - x1) / (x2 - x1);
${uses(GraphOp.Remap, 1) ? `      if (sub == 1) { v = sign(v) * pow(abs(v), vec4f(1.0) / ${a(5)}); }` : ''}
      v = lo + v * (hi - lo);
      if (sub >= ${RAMP_LINEAR}) {
        if (sub == ${RAMP_SHARED}) { return mix(${a(5)}, ${a(6)}, vec4f(clamp(v.x, lo.x, hi.x))); }
        let l = ${a(5)}; let h = ${a(6)};
        if (sub == ${RAMP_EASE}) { v = select(select(smoothstep(l, h, v), vec4f(0.0), v <= l), vec4f(1.0), v >= h); }
        else { v = clamp(v, l, h); }
        return mix(${a(7)}, ${a(8)}, vec4f(v.x));
      }
${uses(GraphOp.Remap, 1) ? `      if (sub == 1 && ${a(6)}.x > 0.5) { v = clamp(v, lo, hi); }` : ''}
      return v;
    }` : ''}
${uses(GraphOp.Smoothstep) ? `    case ${GraphOp.Smoothstep}: { return select(select(smoothstep(x1, x2, x0), vec4f(0.0), x0 <= x1), vec4f(1.0), x0 >= x2); }` : ''}
${uses(GraphOp.Affine) ? `    case ${GraphOp.Affine}: {
      if (sub == 1) { return x1 - x0; }
      return (x0 - x2) * x1 + x2;
    }` : ''}
${uses(GraphOp.Luminance) ? `    case ${GraphOp.Luminance}: {
      let l = dot(x0.xyz, x1.xyz);
      return select(vec4f(vec3f(l), 0.0), vec4f(vec3f(l), x0.w), w == 4);
    }` : ''}
${uses(GraphOp.Blend) ? `    case ${GraphOp.Blend}: {
      let f = x0; let b = x1; let m = x2.x;
      var blended: vec4f;
      switch sub {
        case 0: { blended = 1.0 - (1.0 - b) / f; } case 1: { blended = b / (1.0 - f); }
        case 2: { blended = 1.0 - (1.0 - f) * (1.0 - b); }
        case 3: { blended = select(2.0 * f * b, 1.0 - 2.0 * (1.0 - f) * (1.0 - b), b >= vec4f(0.5)); }
        case 4: { blended = abs(b - f); } case 5: { blended = b + f; } default: { blended = b - f; }
      }
      let value = m * blended + (1.0 - m) * b;
      if (sub == 0) { return select(value, vec4f(0.0), abs(f) < vec4f(1e-8)); }
      if (sub == 1) { return select(value, vec4f(0.0), abs(1.0 - f) < vec4f(1e-8)); }
      return value;
    }` : ''}
${uses(GraphOp.Ramp) ? `    case ${GraphOp.Ramp}: {
      let t = x0; let x = clamp(t.x, 0.0, 1.0); let y = clamp(t.y, 0.0, 1.0);
      switch sub {
        case 0: { return select(x2, ${a(3)}, t.x >= x1.x); }
        case 1: { return select(x2, ${a(3)}, t.y >= x1.x); }
        case 2: { return mix(x2, ${a(3)}, x); }
        case 3: { return mix(x2, ${a(3)}, y); }
        default: { return mix(mix(x2, ${a(3)}, x), mix(${a(4)}, ${a(5)}, x), y); }
      }
    }` : ''}
${uses(GraphOp.Place2d) ? `    case ${GraphOp.Place2d}: { return vec4f(mx_place2d(x0.xy, x1.xy, x2.xy, ${a(3)}.x, ${a(4)}.xy, ${a(5)}.x), 0.0, 0.0); }` : ''}
${uses(GraphOp.Rotate) ? `    case ${GraphOp.Rotate}: {
${uses(GraphOp.Rotate, 0) ? `      if (sub == 0) { return vec4f(mx_rotate(x0.xy, -x1.x), 0.0, 0.0); }\n` : ''}${uses(GraphOp.Rotate, 1) ? `      return vec4f(mx_rotate3d(x0.xyz, x1.x, x2.xyz), 0.0);` : '      return vec4f(0.0);'}
    }` : ''}
${uses(GraphOp.Hsv) ? `    case ${GraphOp.Hsv}: {
      var h: vec3f;
      if (sub == 0) { h = mx_rgbtohsv(x0.xyz); }
      else if (sub == 1) { h = mx_hsvtorgb(x0.xyz); }
      else { h = mx_hsvtorgb((mx_rgbtohsv(x0.xyz) + vec3f(x1.x, 0.0, 0.0)) * vec3f(1.0, x1.y, x1.z)); }
      return vec4f(h, x0.w);
    }` : ''}
${uses(GraphOp.Noise) ? `    case ${GraphOp.Noise}: {
      let planar = ${only3dNoise ? 'false' : 'sub == 0 || sub == 3 || sub == 5'};
      let dim = ${only3dNoise ? '3' : 'select(3, 2, planar)'};
      let p = ${only3dNoise ? 'x0.xyz' : 'select(x0.xyz, vec3f(x0.xy, 0.0), planar)'};
      switch sub {
${uses(GraphOp.Noise, 0, 1, 2) ? `        case 0, 1, 2: {
          let fractal = sub == 2;
          var oct = 1; var lac = 1.0; var dimi = 1.0;
          if (fractal) {
            oct = i32(${a(3)}.x); lac = ${a(4)}.x; dimi = ${a(5)}.x;
          }
          let raw = mx_noise_octaves(p, dim, w, fractal, oct, lac, dimi);
          if (fractal) { return fma(fma(raw, x1, vec4f(0.0)), vec4f(1.0), vec4f(x2.x)); }
          return raw * x1 + vec4f(x2.x);
        }` : ''}
${uses(GraphOp.Noise, 3, 4) ? `        case 3, 4: { return vec4f(mx_cell(p, dim, -1)); }` : ''}
${uses(GraphOp.Noise, 5, 6) ? `        case 5, 6: { return vec4f(mx_worley(p, dim, w, ${a(6)}.x, i32(${a(7)}.x)), 0.0); }` : ''}
        default: { return vec4f(0.0); }
      }
    }` : ''}
${uses(GraphOp.Image) ? `    case ${GraphOp.Image}: {
      var uv = x2.xy;
${uses(GraphOp.Image, 1) ? `      if (sub == 1) { uv = (uv * ${a(3)}.xy - ${a(4)}.xy) / ${a(5)}.xy * ${a(6)}.xy; }` : ''}
${hasGltfImage ? `      if (sub >= 2) { uv = mx_place2d(uv, ${a(3)}.xy, vec2f(1.0) / ${a(4)}.xy, -${a(5)}.x, ${a(6)}.xy * vec2f(-1.0, 1.0), select(${a(7)}.x, 0.0, sub == 3)); }` : ''}
      var v = mx_image(i32(x0.x), uv, x1, color);
${uses(GraphOp.Image, 3) ? `      if (sub == 3) { v = v * ${a(8)} * ${a(9)}; }` : ''}
${hasGltfImage ? `      if (sub >= 2 && hasFactor) { v = v * ${a(10)}; }` : ''}
${uses(GraphOp.Image, 4) ? `      if (sub == 4) { v = vec4f(mx_normalmap(v.xyz, vec2f(1.0), (*ctx).normal, (*ctx).tangent, (*ctx).bitangent), 0.0); }` : ''}
      return v;
    }` : ''}
${uses(GraphOp.Geometry) ? `    case ${GraphOp.Geometry}: {
      let s = x0.x;
${uses(GraphOp.Geometry, 0) ? `      if (sub == 0) { return vec4f(select((*ctx).uv, (*ctx).uv1, s > 0.5), 0.0, 0.0); }` : ''}
${uses(GraphOp.Geometry, 1, 2, 3, 4) ? `      var v = vec4f((*ctx).position, 1.0);
      if (sub == 2) { v = vec4f((*ctx).normal, 0.0); }
      else if (sub == 3) { v = vec4f((*ctx).tangent, 0.0); }
      else if (sub == 4) { v = vec4f((*ctx).bitangent, 0.0); }
      if (s > 0.5) { return vec4f(v.xyz, 0.0); }
      var m = mx_w2l((*ctx).instance);
      if (sub == 2) { m = transpose(mx_l2w((*ctx).instance)); }
      var r = (m * v).xyz;
      if (sub != 1) { r = normalize(r); }
      return vec4f(r, 0.0);` : '      return vec4f(0.0);'}
    }` : ''}
${uses(GraphOp.Transform) ? `    case ${GraphOp.Transform}: {
      let x = x0.xyz; let src = x1.x; let dst = x2.x;
      let h = select(0.0, 1.0, sub == 0);
      var r = x;
      if (src != dst && (src == 0.0 || src == 1.0) && (dst == 0.0 || dst == 1.0)) {
        var m = mx_w2l((*ctx).instance);
        if (src == 0.0) { m = mx_l2w((*ctx).instance); if (sub == 2) { m = transpose(mx_w2l((*ctx).instance)); } }
        else if (sub == 2) { m = transpose(mx_l2w((*ctx).instance)); }
        r = (m * vec4f(x, h)).xyz;
      }
      if (sub == 2) { r = normalize(r); }
      return vec4f(r, 0.0);
    }` : ''}
${uses(GraphOp.Normalmap) ? `    case ${GraphOp.Normalmap}: { return vec4f(mx_normalmap(x0.xyz, x1.xy, x2.xyz, ${a(3)}.xyz, ${a(4)}.xyz), 0.0); }` : ''}
    default: { return vec4f(${salt}.0); }
  }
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
    let w = (bits >> ${DENSE_WIDTH_SHIFT}u) & 15;
    let extra = (bits >> ${DENSE_EXTRA_SHIFT}u) & 3;
    let typeTag = (bits >> ${DENSE_TYPE_SHIFT}u) & 3;
    let x1 = ${opCall('row0.z')};
    let x2 = ${opCall('row0.w')};
    var v: vec4f;
${uses(GraphOp.Binary, 0) && uses(GraphOp.Binary, 2) ? `    if (op == ${GraphOp.Binary} && sub <= 2) {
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
${denseMathHelpers(ops, specialized, vectorCells, perlin)}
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
