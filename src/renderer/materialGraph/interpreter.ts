import {LANES, PREFIX, OP_BITS, SUB_BITS, DEST_SHIFT, DEFAULT_REGISTERS, typeShift, RAMP_SHARED, SWIZZLE, RAMP_LINEAR, RAMP_EASE, SCALE_CHAIN, SLOPE, MUL_ADD} from './bytecode.js';
// MaterialX 1.39.4 stdlib semantics; see THIRD_PARTY_NOTICES.md and LICENSES/MaterialX-*.txt.
import {varyingCategory} from './fold.js';
import {width} from './types.js';
import {terminalTypes} from './nodes.js';
import {GraphSource, graphCategories, graphGeometry, graphOutputs, graphPorts, graphTerminals, graphTypes, type GraphIR} from './ir.js';

/** Opcode families used by a program's entries. */
export function graphProgramFamilies(program: GraphProgram, into = new Set<GraphOp>(), entries: readonly ('surface' | 'opacity' | 'emission')[] = ['surface', 'opacity', 'emission']) {
    for (const name of entries) {
        const entry = name === 'surface' ? program.surface : name === 'opacity' ? program.opacity : program.emission;
        for (let at = 0; at < entry.instructions.length; at += GRAPH_INSTRUCTION_FLOATS) if (entry.instructions[at] !== GraphOp.Store) into.add(entry.instructions[at]);
    }
    return into;
}
/** Helper libraries an interpreter with these families needs. */
export function graphInterpreterHelpers(families: ReadonlySet<GraphOp>) {
    return {noise: families.has(GraphOp.Noise), hsv: families.has(GraphOp.Hsv), rotate3d: families.has(GraphOp.Rotate)};
}
/** Fixed register file of the WGSL interpreter. Structures needing more live
 * values than this keep the specialized path. */
export const GRAPH_INTERPRETER_REGISTERS = DEFAULT_REGISTERS;
/** Operand slots per instruction record (three vec4 rows after the header). */
export const GRAPH_INTERPRETER_OPERANDS = 12;
/** Floats per instruction: header vec4 plus operand codes. */
export const GRAPH_INSTRUCTION_FLOATS = 4 + GRAPH_INTERPRETER_OPERANDS;

export enum GraphOp {
    Store = 0, Unary, Binary, Mix, Clamp, Copy, Combine, Extract, If, Remap, Smoothstep, Affine,
    Luminance, Blend, Ramp, Place2d, Rotate, Hsv, Noise, Image, Geometry, Transform, Normalmap
}
type Ports = readonly (string | null)[];
const op = (o: GraphOp, sub: number, ports: Ports) => ({op: o, sub, ports});
const family = (o: GraphOp, names: readonly string[], ports: Ports | ((name: string) => Ports)) =>
    Object.fromEntries(names.map((name, sub) => [name, op(o, sub, typeof ports === 'function' ? ports(name) : ports)]));
export const graphUnary = ['abs', 'acos', 'asin', 'ceil', 'cos', 'exp', 'floor', 'ln', 'round', 'sign', 'sin', 'sqrt', 'tan', 'normalize'] as const;
const binaryNames = ['add', 'subtract', 'multiply', 'divide', 'modulo', 'power', 'min', 'max', 'dotproduct', 'crossproduct', 'atan2'] as const;
const blendNames = ['burn', 'dodge', 'screen', 'overlay', 'difference', 'plus', 'minus'] as const;
const noiseNames = ['noise2d', 'noise3d', 'fractal3d', 'cellnoise2d', 'cellnoise3d', 'worleynoise2d', 'worleynoise3d'] as const;
const gltfPorts = ['file', 'default', 'texcoord', 'pivot', 'scale', 'rotate', 'offset', 'operationorder', 'color', 'geomcolor', 'factor'];
/** Category → opcode family, sub-operation and operand port order. */
export const graphInstructions: Readonly<Record<string, {op: GraphOp; sub: number; ports: Ports}>> = {
    ...family(GraphOp.Unary, graphUnary, ['in']),
    ...family(GraphOp.Binary, binaryNames, (name): Ports => name === 'atan2' ? ['iny', 'inx'] : ['in1', 'in2']),
    mix: op(GraphOp.Mix, 0, ['bg', 'fg', 'mix']),
    clamp: op(GraphOp.Clamp, 0, ['in', 'low', 'high']),
    ...family(GraphOp.Copy, ['convert', 'constant', 'dot', 'separate2', 'separate3', 'separate4'], (name): Ports => [name === 'constant' ? 'value' : 'in']),
    ...family(GraphOp.Combine, ['combine2', 'combine3', 'combine4'], ['in1', 'in2', 'in3', 'in4']),
    extract: op(GraphOp.Extract, 0, ['in', 'index']),
    ...family(GraphOp.If, ['ifgreater', 'ifequal'], ['value1', 'value2', 'in1', 'in2']),
    ...family(GraphOp.Remap, ['remap', 'range'], ['in', 'inlow', 'inhigh', 'outlow', 'outhigh', 'gamma', 'doclamp']),
    smoothstep: op(GraphOp.Smoothstep, 0, ['in', 'low', 'high']),
    ...family(GraphOp.Affine, ['contrast', 'invert'], ['in', 'amount', 'pivot']),
    luminance: op(GraphOp.Luminance, 0, ['in', 'lumacoeffs']),
    ...family(GraphOp.Blend, blendNames, ['fg', 'bg', 'mix']),
    splitlr: op(GraphOp.Ramp, 0, ['texcoord', 'center', 'valuel', 'valuer']),
    splittb: op(GraphOp.Ramp, 1, ['texcoord', 'center', 'valuet', 'valueb']),
    ramplr: op(GraphOp.Ramp, 2, ['texcoord', null, 'valuel', 'valuer']),
    ramptb: op(GraphOp.Ramp, 3, ['texcoord', null, 'valuet', 'valueb']),
    ramp4: op(GraphOp.Ramp, 4, ['texcoord', null, 'valuetl', 'valuetr', 'valuebl', 'valuebr']),
    place2d: op(GraphOp.Place2d, 0, ['texcoord', 'pivot', 'scale', 'rotate', 'offset', 'operationorder']),
    ...family(GraphOp.Rotate, ['rotate2d', 'rotate3d'], ['in', 'amount', 'axis']),
    ...family(GraphOp.Hsv, ['rgbtohsv', 'hsvtorgb', 'hsvadjust'], ['in', 'amount']),
    ...family(GraphOp.Noise, noiseNames, (name): Ports => [name.endsWith('2d') ? 'texcoord' : 'position', 'amplitude', 'pivot', 'octaves', 'lacunarity', 'diminish', 'jitter', 'style']),
    image: op(GraphOp.Image, 0, ['file', 'default', 'texcoord']),
    tiledimage: op(GraphOp.Image, 1, ['file', 'default', 'texcoord', 'uvtiling', 'uvoffset', 'realworldimagesize', 'realworldtilesize']),
    gltf_image: op(GraphOp.Image, 2, gltfPorts),
    gltf_colorimage: op(GraphOp.Image, 3, gltfPorts),
    gltf_normalmap: op(GraphOp.Image, 4, gltfPorts),
    ...family(GraphOp.Geometry, ['texcoord', 'position', 'normal', 'tangent', 'bitangent'], (name): Ports => [name === 'texcoord' ? 'index' : 'space']),
    ...family(GraphOp.Transform, ['transformpoint', 'transformvector', 'transformnormal'], ['in', 'fromspace', 'tospace']),
    normalmap: op(GraphOp.Normalmap, 0, ['in', 'scale', 'normal', 'tangent', 'bitangent']),
};
const categoryOf = new Map(Object.entries(graphInstructions).map(([name, i]) => [i.op * 64 + i.sub, name]));

/** Operand code: ((index * 4 + kind) * 8 + selector) * 8 + width; -1 is absent.
 * Kinds: 0 parameter slot, 1 register, 2 geometry. Selector 0 is the whole value
 * at `width`, 1–4 one component (splat), 5 the RGB components. */
export enum OperandKind { Parameter = 0, Register = 1, Geometry = 2 }
export function operandCode(kind: OperandKind, index: number, selector: number, w: number) { return ((index * 4 + kind) * 8 + selector) * 8 + w; }
export function operandKind(code: number) { return ((code >> 6) & 3) as OperandKind; }
export function decodeOperand(code: number) {
    return {width: code & 7, selector: (code >> 3) & 7, kind: operandKind(code), index: code >> 8};
}
/** Normalize geometry operands in a private browser instruction copy. The
 * logical register budget stays unchanged; the interpreter seeds extra slots. */
export function lowerBrowserGeometryOperands(record: number[], registers = DEFAULT_REGISTERS) {
    for (let k = 4; k < GRAPH_INSTRUCTION_FLOATS; k++) {
        const code = record[k];
        if (code >= 0 && operandKind(code) === OperandKind.Geometry)
            record[k] = operandCode(OperandKind.Register, registers + (code >> 8), (code >> 3) & 7, code & 7);
    }
}
function selector(output: string) { return output === 'out' ? 0 : output === 'outcolor' ? 5 : 'xyzwrgba'.indexOf(output.slice(3)) % 4 + 1; }
const geometryWidth = (name: string) => name === 'texcoord' ? 2 : 3;

/** One entry point: instructions plus the terminals it writes. */
export interface GraphProgramEntry { instructions: number[]; terminals: string[] }
export interface GraphProgram {
    /** Original structure for the compiled surface pass. */
    queuedSurface?: GraphIR;
    surface: GraphProgramEntry;
    opacity: GraphProgramEntry;
    emission: GraphProgramEntry;
    /** All operands read whole parameter slots or canonical registers. */
    directOperands: boolean;
    /** Width of each live parameter slot, including folded terminal values. */
    parameterWidths: number[];
    /** Highest register count over the three entries. */
    registers: number;
    /** Counts for estimating specialized code size, before splitting entry points. */
    dynamicNodes: number;
    noiseNodes: number;
}
const emissionTerminals = ['emissionColor', 'emissionLuminance', 'coatWeight', 'coatColor'];
/** Why a structure cannot use the interpreter, or undefined when it can. */
export type GraphProgramResult = {program: GraphProgram; reason?: undefined} | {program?: undefined; reason: string};

/** Compile validated IR into interpreter programs. Uniform subtrees use the same
 * folded parameter slots as `generateGraphIR`, so one packed parameter block
 * serves both tiers. */
export function buildGraphProgram(graph: GraphIR, maxRegisters = GRAPH_INTERPRETER_REGISTERS): GraphProgramResult {
    const count = graph.nodes.length / 5, base = graph.parameters.length / 4;
    const folded: number[] = [];
    let foldedCount = 0, noiseNodes = 0;
    for (let i = 0; i < count; i++) {
        const category = graphCategories[graph.nodes[i * 5]];
        if (!graphInstructions[category]) return {reason: `unsupported category ${category}`};
        let uniform = !varyingCategory(category);
        for (let j = graph.nodes[i * 5 + 3]; j < graph.nodes[i * 5 + 3] + graph.nodes[i * 5 + 4]; j++) {
            const kind = graph.inputs[j * 5 + 2];
            if (kind === GraphSource.Geometry || kind === GraphSource.Node && folded[graph.inputs[j * 5 + 3]] < 0) uniform = false;
        }
        if (!uniform && graphInstructions[category].op === GraphOp.Noise) noiseNodes++;
        folded.push(uniform ? base + foldedCount++ : -1);
    }
    const terminals: {name: string; node: number; output: string}[] = [];
    for (let i = 0; i < graph.terminal.length; i += 3)
        terminals.push({name: graphTerminals[graph.terminal[i]], node: graph.terminal[i + 1], output: graphOutputs[graph.terminal[i + 2]]});
    // Inspect the operands that survive folding, including terminal stores.
    let directOperands = true;
    const parameterWidths = new Array<number>(base + foldedCount).fill(0);
    const parameter = (slot: number, component: number, w: number) => {
        // A shared slot with multiple views must be decoded at the read site.
        if (parameterWidths[slot] && parameterWidths[slot] !== w) directOperands = false;
        parameterWidths[slot] = w;
        return operandCode(OperandKind.Parameter, slot, component, w);
    };
    const entry = (names: (name: string) => boolean): GraphProgramEntry | string => {
        const roots = terminals.filter(t => names(t.name));
        const reachable = new Array<boolean>(count).fill(false);
        const stack = roots.map(t => t.node);
        while (stack.length) {
            const n = stack.pop()!;
            if (reachable[n]) continue;
            reachable[n] = true;
            if (folded[n] >= 0) continue;
            for (let j = graph.nodes[n * 5 + 3]; j < graph.nodes[n * 5 + 3] + graph.nodes[n * 5 + 4]; j++)
                if (graph.inputs[j * 5 + 2] === GraphSource.Node) stack.push(graph.inputs[j * 5 + 3]);
        }
        const live = (n: number) => reachable[n] && folded[n] < 0;
        // Liveness: last instruction (node index) that reads each value; terminals are
        // stored right after their source, so they do not extend a lifetime.
        const lastUse = new Array<number>(count).fill(-1);
        for (let n = 0; n < count; n++) if (live(n))
            for (let j = graph.nodes[n * 5 + 3]; j < graph.nodes[n * 5 + 3] + graph.nodes[n * 5 + 4]; j++)
                if (graph.inputs[j * 5 + 2] === GraphSource.Node) lastUse[graph.inputs[j * 5 + 3]] = n;
        const nodeWidth = (n: number) => width(graphTypes[graph.nodes[n * 5 + 2]]);
        const registerOf = new Array<number>(count).fill(-1), free: number[] = [];
        let used = 0;
        const instructions: number[] = [];
        const source = (n: number, output: string, w: number) => {
            if (output !== 'out') directOperands = false;
            return folded[n] >= 0
                ? parameter(folded[n], selector(output), output === 'out' ? nodeWidth(n) : w)
                : operandCode(OperandKind.Register, registerOf[n], selector(output), output === 'out' ? nodeWidth(n) : w);
        };
        const store = (t: typeof terminals[number]) => {
            const record = new Array<number>(GRAPH_INSTRUCTION_FLOATS).fill(-1);
            record[0] = GraphOp.Store; record[1] = graphTerminals.indexOf(t.name); record[2] = 0; record[3] = 0;
            record[4] = source(t.node, t.output, width(terminalTypes[t.name]));
            instructions.push(...record);
        };
        for (const t of roots) if (folded[t.node] >= 0) store(t);
        for (let n = 0; n < count; n++) {
            if (!live(n)) continue;
            const category = graphCategories[graph.nodes[n * 5]], typeId = graph.nodes[n * 5 + 2];
            const info = graphInstructions[category];
            const record = new Array<number>(GRAPH_INSTRUCTION_FLOATS).fill(-1);
            const inputs = new Map<string, number>();
            for (let j = graph.nodes[n * 5 + 3]; j < graph.nodes[n * 5 + 3] + graph.nodes[n * 5 + 4]; j++) inputs.set(graphPorts[graph.inputs[j * 5]], j);
            for (const [k, port] of info.ports.entries()) {
                const j = port === null ? undefined : inputs.get(port);
                if (j === undefined) continue;
                const w = width(graphTypes[graph.inputs[j * 5 + 1]]), kind = graph.inputs[j * 5 + 2], index = graph.inputs[j * 5 + 3];
                if (kind === GraphSource.Geometry) directOperands = false;
                record[4 + k] = kind === GraphSource.Parameter ? parameter(index, 0, w)
                    : kind === GraphSource.Geometry ? operandCode(OperandKind.Geometry, index, 0, geometryWidth(graphGeometry[index]))
                    : source(index, graphOutputs[graph.inputs[j * 5 + 4]], w);
            }
            // Operands are read before the destination is written, so registers whose
            // last reader is this node can be reused as its destination.
            for (let j = graph.nodes[n * 5 + 3]; j < graph.nodes[n * 5 + 3] + graph.nodes[n * 5 + 4]; j++) {
                const parent = graph.inputs[j * 5 + 3];
                if (graph.inputs[j * 5 + 2] === GraphSource.Node && lastUse[parent] === n && registerOf[parent] >= 0 && !free.includes(registerOf[parent])) free.push(registerOf[parent]);
            }
            free.sort((a, b) => a - b);
            const dest = free.length ? free.shift()! : used++;
            if (used > maxRegisters) return `needs more than ${maxRegisters} registers`;
            registerOf[n] = dest;
            record[0] = info.op; record[1] = info.sub; record[2] = dest; record[3] = typeId * 16 + width(graphTypes[typeId]);
            instructions.push(...record);
            for (const t of roots) if (t.node === n) store(t);
            // A value nobody reads (terminal only) frees its register immediately.
            if (lastUse[n] < 0) free.push(dest);
        }
        return {instructions, terminals: roots.map(t => t.name)};
    };
    const coverage = (name: string) => name === 'opacity' || name === 'shadowOpacity';
    const surface = entry(name => !coverage(name)), opacity = entry(coverage), emission = entry(name => emissionTerminals.includes(name));
    for (const e of [surface, opacity, emission]) if (typeof e === 'string') return {reason: e};
    const programs = [surface, opacity, emission] as GraphProgramEntry[];
    const registers = Math.max(0, ...programs.flatMap(p => {
        const r: number[] = [];
        for (let i = 0; i < p.instructions.length; i += GRAPH_INSTRUCTION_FLOATS) if (p.instructions[i] !== GraphOp.Store) r.push(p.instructions[i + 2] + 1);
        return r;
    }));
    return {program: {surface: programs[0], opacity: programs[1], emission: programs[2], directOperands, parameterWidths, registers, dynamicNodes: count - foldedCount, noiseNodes}};
}

/** Terminal presence mask, split into two exactly representable floats. */
export function graphTerminalMask(names: readonly string[]) {
    let low = 0, high = 0;
    for (const name of names) {
        const bit = graphTerminals.indexOf(name);
        if (bit < 16) low |= 1 << bit; else high |= 1 << (bit - 16);
    }
    return [low, high];
}

type Numeric = number[];
/** Canonical register form: scalars splat, vectors zero-padded. */
export function canonical(value: Numeric, w: number): Numeric {
    if (w === 1) return [value[0], value[0], value[0], value[0]];
    return [0, 1, 2, 3].map(i => i < w ? value[i] ?? 0 : 0);
}
/** CPU reference of the WGSL interpreter loop. `evaluate` performs one node with
 * declared-width inputs; geometry supplies texcoord/objectPosition/normal/tangent/bitangent. */
export function runGraphProgram(entry: GraphProgramEntry, parameter: (slot: number) => Numeric,
    geometry: (name: string) => Numeric, evaluate: (category: string, type: string, inputs: Record<string, Numeric>) => Numeric): Record<string, Numeric> {
    const registers: Numeric[] = [], result: Record<string, Numeric> = {};
    const operand = (code: number) => {
        if (code < 0) return undefined;
        const {width: w, selector: s, kind, index} = decodeOperand(code);
        const value = kind === OperandKind.Parameter ? canonical(parameter(index), 4) : kind === OperandKind.Register ? registers[index] : canonical(geometry(graphGeometry[index]), 4);
        if (s === 0) return canonical(value, w).slice(0, w);
        if (s === 5) return value.slice(0, 3);
        return [value[s - 1]];
    };
    for (let i = 0; i < entry.instructions.length; i += GRAPH_INSTRUCTION_FLOATS) {
        const r = entry.instructions.slice(i, i + GRAPH_INSTRUCTION_FLOATS);
        if (r[0] === GraphOp.Store) { result[graphTerminals[r[1]]] = operand(r[4])!.slice(0, width(terminalTypes[graphTerminals[r[1]]])); continue; }
        const category = categoryOf.get(r[0] * 64 + r[1])!, type = graphTypes[r[3] >> 4], ports = graphInstructions[category].ports;
        const inputs: Record<string, Numeric> = {};
        ports.forEach((port, k) => { const value = port === null ? undefined : operand(r[4 + k]); if (port && value) inputs[port] = value; });
        registers[r[2]] = canonical(evaluate(category, type, inputs), r[3] & 15);
    }
    return result;
}

export type Operations = ReadonlyMap<GraphOp, ReadonlySet<number>>;

/** Exact operations for a closed entry. Fused instructions added during
 * packing must stay unconditional within their original opcode families. */
export function graphEntryOperations(programs: readonly (GraphProgram | undefined)[], entry: 'emission' | 'opacity' | 'queued'): Operations {
    const ops = new Map<GraphOp, Set<number>>();
    const collect = (code: number[]) => {
        for (let i = 0; i < code.length; i += GRAPH_INSTRUCTION_FLOATS) {
            const op = code[i];
            if (op === GraphOp.Store) continue;
            let subs = ops.get(op);
            if (!subs) {
                subs = new Set();
                ops.set(op, subs);
            }
            subs.add(code[i + 1]);
        }
    };
    for (const program of programs) {
        if (!program) continue;
        if (entry === 'queued') collect(program.surface.instructions);
        collect((entry === 'emission' ? program.emission : program.opacity).instructions);
    }
    return ops;
}

export type OperationFilter = (op: GraphOp, ...subs: number[]) => boolean;

export function operationFilter(ops?: Operations, families?: ReadonlySet<GraphOp>): OperationFilter {
    return (op: GraphOp, ...subs: number[]) => {
        if (families && !families.has(op)) return false;
        if (!ops) return true;
        const set = ops.get(op);
        if (!set) return false;
        // Keep the basic arithmetic family stable across shadow/light query edits.
        return !subs.length || subs.some(s => (families && op === GraphOp.Binary && s < 4) || set.has(s));
    };
}

interface OperationInputs {
    uses: OperationFilter;
    operand: (k: number) => string;
    ctx: string;
    code0: string;
    hasFactor: string;
    inlineHotAlu?: boolean;
    salt: number;
}

// Packed rewrites are selected by the original operation families. Only read
// operands present in the current variant: dense instructions have no padding.
export function graphOperationSwitch(inputs: OperationInputs) {
    const {uses, operand: a, ctx, code0, hasFactor, inlineHotAlu, salt} = inputs;
    const hasCopy = uses(GraphOp.Copy);
    const hasGltfImage = uses(GraphOp.Image, 2, 3, 4);
    const only3dNoise = !uses(GraphOp.Noise, 0, 3, 5);
    const cases = (op: GraphOp, values: readonly string[]) => values
        .map((v, i) => uses(op, i) ? `        case ${i}: { return ${v}; }` : '')
        .filter(Boolean).join('\n');
    // The dense hot path handles MUL_ADD directly. Legacy and query
    // decoders dispatch it here, alongside the other packed binary ops.
    const binaryCases = [
        !inlineHotAlu && uses(GraphOp.Binary, 0) ? '        case 0: { return fma(x, vec4f(1.0), y); }' : '',
        !inlineHotAlu && uses(GraphOp.Binary, 1) ? '        case 1: { return fma(x, vec4f(1.0), -y); }' : '',
        !inlineHotAlu && uses(GraphOp.Binary, 2) ? '        case 2: { return fma(x, y, vec4f(0.0)); }' : '',
        ...['x / y', 'x - y * floor(x / y)', 'pow(x, y)', 'min(x, y)', 'max(x, y)', 'vec4f(dot(x, y))', 'vec4f(cross(x.xyz, y.xyz), 0.0)', 'atan2(x, y)']
            .map((expr, idx) => uses(GraphOp.Binary, idx + 3) ? `        case ${idx + 3}: { return ${expr}; }` : ''),
        uses(GraphOp.Binary, 2) ? `        case ${SCALE_CHAIN}: { return fma(fma(x, y, vec4f(0.0)), ${a(2)}, vec4f(0.0)); }` : '',
        uses(GraphOp.Binary, 2) && uses(GraphOp.Binary, 1) ? `        case ${SLOPE}: { return fma(x, vec4f(fma(y.x, 1.0, -${a(2)}.x)), vec4f(0.0)); }` : '',
        !inlineHotAlu && uses(GraphOp.Binary, 2) && uses(GraphOp.Binary, 0) ? `        case ${MUL_ADD}: { return fma(fma(x, y, vec4f(0.0)), vec4f(1.0), ${a(2)}); }` : '',
    ].filter(Boolean).join('\n');
    const unaryCases = cases(GraphOp.Unary, graphUnary.map(name =>
        name === 'normalize' ? 'select(normalize(x),sign(x),w==1)' : `${name === 'ln' ? 'log' : name}(x)`));
    return /* wgsl */ `  switch op {
${uses(GraphOp.Unary) ? `    case ${GraphOp.Unary}: {
      let x = ${a(0)};
      switch sub {
${unaryCases}
        default: { return x; }
      }
    }` : ''}
${uses(GraphOp.Binary) ? `    case ${GraphOp.Binary}: {
      let x = ${a(0)}; let y = ${a(1)};
      switch sub {
${binaryCases}
        default: { return x; }
      }
    }` : ''}
${!inlineHotAlu && uses(GraphOp.Mix) ? `    case ${GraphOp.Mix}: { return mix(${a(0)}, ${a(1)}, ${a(2)}); }` : ''}
${!inlineHotAlu && uses(GraphOp.Clamp) ? `    case ${GraphOp.Clamp}: { return clamp(${a(0)}, ${a(1)}, ${a(2)}); }` : ''}
${hasCopy ? `    case ${GraphOp.Copy}: {
      var x = ${a(0)};
      let fw = ${code0} & 7;
      if (sub == 0 && fw > 1 && fw < 4 && w == 4) { x.w = 1.0; }
      return x;
    }` : ''}
${uses(GraphOp.Combine) ? `    case ${GraphOp.Combine}: {
      if (sub >= ${SWIZZLE}) {
        let k = sub - ${SWIZZLE}; let src = ${a(0)};
        var mid = src[(k / 3) % 3];
        if (k >= 27) { mid *= ${a(1)}.x; }
        return vec4f(src[k % 3], mid, src[(k / 9) % 3], 0.0);
      }
${uses(GraphOp.Combine, 2) ? `      if (sub == 2) { return vec4f(${a(0)}.x, ${a(1)}.x, ${a(2)}.x, ${a(3)}.x); }
` : ''}      return vec4f(${a(0)}.x, ${a(1)}.x, ${a(2)}.x, 0.0);
    }` : ''}
${uses(GraphOp.Extract) ? `    case ${GraphOp.Extract}: { return vec4f(${a(0)}[clamp(i32(${a(1)}.x), 0, 3)]); }` : ''}
${uses(GraphOp.If) ? `    case ${GraphOp.If}: { return select(${a(3)}, ${a(2)}, select(${a(0)}.x == ${a(1)}.x, ${a(0)}.x > ${a(1)}.x, sub == 0)); }` : ''}
${uses(GraphOp.Remap) ? `    case ${GraphOp.Remap}: {
      let lo = ${a(3)}; let hi = ${a(4)};
      var v = (${a(0)} - ${a(1)}) / (${a(2)} - ${a(1)});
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
${uses(GraphOp.Smoothstep) ? `    case ${GraphOp.Smoothstep}: { return select(select(smoothstep(${a(1)}, ${a(2)}, ${a(0)}), vec4f(0.0), ${a(0)} <= ${a(1)}), vec4f(1.0), ${a(0)} >= ${a(2)}); }` : ''}
${uses(GraphOp.Affine) ? `    case ${GraphOp.Affine}: {
      if (sub == 1) { return ${a(1)} - ${a(0)}; }
      return (${a(0)} - ${a(2)}) * ${a(1)} + ${a(2)};
    }` : ''}
${uses(GraphOp.Luminance) ? `    case ${GraphOp.Luminance}: {
      let l = dot(${a(0)}.xyz, ${a(1)}.xyz);
      return select(vec4f(vec3f(l), 0.0), vec4f(vec3f(l), ${a(0)}.w), w == 4);
    }` : ''}
${uses(GraphOp.Blend) ? `    case ${GraphOp.Blend}: {
      let f = ${a(0)}; let b = ${a(1)}; let m = ${a(2)}.x;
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
      let t = ${a(0)}; let x = clamp(t.x, 0.0, 1.0); let y = clamp(t.y, 0.0, 1.0);
      switch sub {
        case 0: { return select(${a(2)}, ${a(3)}, t.x >= ${a(1)}.x); }
        case 1: { return select(${a(2)}, ${a(3)}, t.y >= ${a(1)}.x); }
        case 2: { return mix(${a(2)}, ${a(3)}, x); }
        case 3: { return mix(${a(2)}, ${a(3)}, y); }
        default: { return mix(mix(${a(2)}, ${a(3)}, x), mix(${a(4)}, ${a(5)}, x), y); }
      }
    }` : ''}
${uses(GraphOp.Place2d) ? `    case ${GraphOp.Place2d}: { return vec4f(mx_place2d(${a(0)}.xy, ${a(1)}.xy, ${a(2)}.xy, ${a(3)}.x, ${a(4)}.xy, ${a(5)}.x), 0.0, 0.0); }` : ''}
${uses(GraphOp.Rotate) ? `    case ${GraphOp.Rotate}: {
${uses(GraphOp.Rotate, 0) ? `      if (sub == 0) { return vec4f(mx_rotate(${a(0)}.xy, -${a(1)}.x), 0.0, 0.0); }\n` : ''}${uses(GraphOp.Rotate, 1) ? `      return vec4f(mx_rotate3d(${a(0)}.xyz, ${a(1)}.x, ${a(2)}.xyz), 0.0);` : '      return vec4f(0.0);'}
    }` : ''}
${uses(GraphOp.Hsv) ? `    case ${GraphOp.Hsv}: {
      var h: vec3f;
      if (sub == 0) { h = mx_rgbtohsv(${a(0)}.xyz); }
      else if (sub == 1) { h = mx_hsvtorgb(${a(0)}.xyz); }
      else { h = mx_hsvtorgb((mx_rgbtohsv(${a(0)}.xyz) + vec3f(${a(1)}.x, 0.0, 0.0)) * vec3f(1.0, ${a(1)}.y, ${a(1)}.z)); }
      return vec4f(h, ${a(0)}.w);
    }` : ''}
${uses(GraphOp.Noise) ? `    case ${GraphOp.Noise}: {
      let planar = ${only3dNoise ? 'false' : 'sub == 0 || sub == 3 || sub == 5'};
      let dim = ${only3dNoise ? '3' : 'select(3, 2, planar)'};
      let p = ${only3dNoise ? `${a(0)}.xyz` : `select(${a(0)}.xyz, vec3f(${a(0)}.xy, 0.0), planar)`};
      switch sub {
${uses(GraphOp.Noise, 0, 1, 2) ? `        case 0, 1, 2: {
          let fractal = sub == 2;
          var oct = 1; var lac = 1.0; var dimi = 1.0;
${uses(GraphOp.Noise, 2) ? `          if (fractal) {
            oct = i32(${a(3)}.x); lac = ${a(4)}.x; dimi = ${a(5)}.x;
          }` : ''}
          let raw = mx_noise_octaves(p, dim, w, fractal, oct, lac, dimi);
          if (fractal) { return fma(fma(raw, ${a(1)}, vec4f(0.0)), vec4f(1.0), vec4f(${a(2)}.x)); }
          return raw * ${a(1)} + vec4f(${a(2)}.x);
        }` : ''}
${uses(GraphOp.Noise, 3, 4) ? `        case 3, 4: { return vec4f(mx_cell(p, dim, -1)); }` : ''}
${uses(GraphOp.Noise, 5, 6) ? `        case 5, 6: { return vec4f(mx_worley(p, dim, w, ${a(6)}.x, i32(${a(7)}.x)), 0.0); }` : ''}
        default: { return vec4f(0.0); }
      }
    }` : ''}
${uses(GraphOp.Image) ? `    case ${GraphOp.Image}: {
      var uv = ${a(2)}.xy;
${uses(GraphOp.Image, 1) ? `      if (sub == 1) { uv = (uv * ${a(3)}.xy - ${a(4)}.xy) / ${a(5)}.xy * ${a(6)}.xy; }` : ''}
${hasGltfImage ? `      if (sub >= 2) { uv = mx_place2d(uv, ${a(3)}.xy, vec2f(1.0) / ${a(4)}.xy, -${a(5)}.x, ${a(6)}.xy * vec2f(-1.0, 1.0), select(${a(7)}.x, 0.0, sub == 3)); }` : ''}
      var v = mx_image(i32(${a(0)}.x), uv, ${a(1)}, color);
${uses(GraphOp.Image, 3) ? `      if (sub == 3) { v = v * ${a(8)} * ${a(9)}; }` : ''}
${hasGltfImage ? `      if (sub >= 2 && ${hasFactor}) { v = v * ${a(10)}; }` : ''}
${uses(GraphOp.Image, 4) ? `      if (sub == 4) { v = vec4f(mx_normalmap(v.xyz, vec2f(1.0), ${ctx}.normal, ${ctx}.tangent, ${ctx}.bitangent), 0.0); }` : ''}
      return v;
    }` : ''}
${uses(GraphOp.Geometry) ? `    case ${GraphOp.Geometry}: {
      let s = ${a(0)}.x;
${uses(GraphOp.Geometry, 0) ? `      if (sub == 0) { return vec4f(select(${ctx}.uv, ${ctx}.uv1, s > 0.5), 0.0, 0.0); }` : ''}
${uses(GraphOp.Geometry, 1, 2, 3, 4) ? `      var v = vec4f(${ctx}.position, 1.0);
      if (sub == 2) { v = vec4f(${ctx}.normal, 0.0); }
      else if (sub == 3) { v = vec4f(${ctx}.tangent, 0.0); }
      else if (sub == 4) { v = vec4f(${ctx}.bitangent, 0.0); }
      if (s > 0.5) { return vec4f(v.xyz, 0.0); }
      var m = mx_w2l(${ctx}.instance);
      if (sub == 2) { m = transpose(mx_l2w(${ctx}.instance)); }
      var r = (m * v).xyz;
      if (sub != 1) { r = normalize(r); }
      return vec4f(r, 0.0);` : '      return vec4f(0.0);'}
    }` : ''}
${uses(GraphOp.Transform) ? `    case ${GraphOp.Transform}: {
      let x = ${a(0)}.xyz; let src = ${a(1)}.x; let dst = ${a(2)}.x;
      let h = select(0.0, 1.0, sub == 0);
      var r = x;
      if (src != dst && (src == 0.0 || src == 1.0) && (dst == 0.0 || dst == 1.0)) {
        var m = mx_w2l(${ctx}.instance);
        if (src == 0.0) { m = mx_l2w(${ctx}.instance); if (sub == 2) { m = transpose(mx_w2l(${ctx}.instance)); } }
        else if (sub == 2) { m = transpose(mx_l2w(${ctx}.instance)); }
        r = (m * vec4f(x, h)).xyz;
      }
      if (sub == 2) { r = normalize(r); }
      return vec4f(r, 0.0);
    }` : ''}
${uses(GraphOp.Normalmap) ? `    case ${GraphOp.Normalmap}: { return vec4f(mx_normalmap(${a(0)}.xyz, ${a(1)}.xy, ${a(2)}.xyz, ${a(3)}.xyz, ${a(4)}.xyz), 0.0); }` : ''}
    default: { return vec4f(${salt}.0); }
  }`;
}

export interface GraphInterpreterRunner {
    fields: readonly string[];
    families: ReadonlySet<GraphOp>;
    operations?: Operations;
    operandLoop?: boolean;
}
interface DecoderOptions {
    registers?: number;
    operations?: Operations;
    operandLoop?: boolean;
    sharedOpacity?: boolean;
    indexedResults?: boolean;
    geometryRegisters?: boolean;
    directOperands?: boolean;
}

/** Fixed WGSL interpreter. Its size depends only on the terminal set, never on
 * the number of structures. Requires `mx_parameter`, `mx_image`, `mx_w2l`,
 * `mx_l2w`, the math helpers and `MXResult` with `fields`. Each of `runners`
 * adds an `mx_run_<name>` loop limited to its terminals and opcode families:
 * emission and opacity are evaluated at several call sites (light sampling,
 * shadow rays), where every inlined copy of the full surface loop costs compile time.
 * `operandLoop` (default false) shares one decoder per instruction.
 * `geometryRegisters` uses extra slots beyond the logical register budget.
 * With `directOperands`, registers and packed parameters already have
 * the requested width. By default all sub-operations are available. */
export function graphInterpreterShader(fields: readonly string[], salt = 0, families?: ReadonlySet<GraphOp>,
    runners: Readonly<Record<string, GraphInterpreterRunner>> = {}, options: DecoderOptions = {}) {
    const {operandLoop, sharedOpacity, indexedResults, directOperands} = options;
    const geometryRegisters = options.geometryRegisters && operandLoop;
    const registers = options.registers ?? DEFAULT_REGISTERS;
    const R = registers + (geometryRegisters ? graphGeometry.length : 0);
    const operandCounts = Array<number>(GraphOp.Normalmap + 1).fill(1);
    for (const instruction of Object.values(graphInstructions))
        operandCounts[instruction.op] = Math.max(operandCounts[instruction.op], instruction.ports.length);
    // The packed scale chain and slope consume a third operand.
    operandCounts[GraphOp.Binary] = 3;
    operandCounts[GraphOp.Remap] = 9;
    const storeFor = (fields: readonly string[]) => fields.map(field => `    case ${graphTerminals.indexOf(field)}: { (*result).${field} = v${width(terminalTypes[field]) === 1 ? '.x' : '.xyz'}; }`).join('\n');
    // Only the opcode families the programs use are compiled: unused cases cost
    // compile time and registers on every hit.
    const runner = (s: string, fields: readonly string[], families: ReadonlySet<GraphOp> | undefined,
        ops?: Operations, decodePrefix = operandLoop) => {
        // Decode the operand prefix once per instruction when repeated inlining
        // dominates. Otherwise share four loads and read later operands on demand.
        const a = (k: number) => decodePrefix ? `(*args)[${k}]` : k < 4 ? `x${k}` : `mx_arg(rec,${k},base,ctx,regs)`;
        const scalar = ['x + y', 'x - y', 'x * y', 'x / y'];
        const operations = graphOperationSwitch({
            uses: operationFilter(ops, families), operand: a, ctx: 'ctx',
            code0: 'mx_code(rec, 0)', hasFactor: 'mx_code(rec, 10) >= 0', salt,
        });
        const store = storeFor(fields);
        // The editable decoder accepts arbitrary selectors and geometry. Folded
        // stores and scalar arithmetic need neither the general operand decoder
        // nor the full opcode switch. Keep the instruction stream unchanged.
        const editable = !s && !directOperands && !sharedOpacity && !ops && !!families?.has(GraphOp.Binary);
        const operandMask = operandCode(OperandKind.Parameter, 1, 0, 0) - 1;
        return /* wgsl */`fn mx_exec${s}(rec: i32, op: i32, sub: i32, w: i32, color: bool, ${decodePrefix ? `args: ptr<function, array<vec4f, ${GRAPH_INTERPRETER_OPERANDS}>>, ctx: MXContext` : `x0: vec4f, x1: vec4f, x2: vec4f, x3: vec4f, base: i32, ctx: MXContext, regs: ptr<function, array<vec4f, ${R}>>`}) -> vec4f {
${operations}
}
fn mx_store${s}(terminal: i32, v: vec4f, result: ptr<function, MXResult>) {
${indexedResults ? `  if(${fields.length === graphTerminals.length ? `(terminal>=0)&(terminal<${graphTerminals.length})` : fields.map(field => `terminal==${graphTerminals.indexOf(field)}`).join('|') || 'false'}) { (*result).values[terminal]=v; }` : `  switch terminal {
${store}
    default: {}
  }`}
}
/** Runs \`count\` instruction records starting at record \`program\`. */
fn mx_run${s}(program: i32, count: i32, base: i32, ${sharedOpacity && !s ? 'initialContext: MXContext, opacityStart: i32' : 'ctx: MXContext'}, result: ptr<function, MXResult>) {
${sharedOpacity && !s ? `  var ctx = initialContext;` : ''}
${editable ? `  if (count == 1) {
    let store = vec4i(mx_codes(program));
    if ((store.x & ${(1<<OP_BITS)-1}) == ${GraphOp.Store} && store.y >= 0 && (store.y & ${operandMask & ~7}) == 0) {
      mx_store((store.x >> ${OP_BITS}u) & ${(1<<SUB_BITS)-1}, mx_canon(mx_parameter(base, store.y >> 8u), store.y & 7), result);
      return;
    }
  }
` : ''}  var regs: array<vec4f, ${R}>;${geometryRegisters ? `
  regs[${registers}]=vec4f(ctx.uv,0.0,0.0);
  regs[${registers + 1}]=mx_geometry(1,ctx);
  regs[${registers + 2}]=vec4f(ctx.normal,0.0);
  regs[${registers + 3}]=vec4f(ctx.tangent,0.0);
  regs[${registers + 4}]=vec4f(ctx.bitangent,0.0);` : ''}
  for(var pc = 0; pc < count; pc++) {
${sharedOpacity && !s ? `    if(pc == opacityStart) { ctx.normal = vec3f(0.0,0.0,1.0); ctx.tangent = vec3f(1.0,0.0,0.0); ctx.bitangent = vec3f(0.0,1.0,0.0);${geometryRegisters ? ` regs[${registers + 2}]=vec4f(ctx.normal,0.0); regs[${registers + 3}]=vec4f(ctx.tangent,0.0); regs[${registers + 4}]=vec4f(ctx.bitangent,0.0);` : ''} }` : ''}
    let rec = program + pc;
    let row = vec4i(mx_codes(rec));
    let bits = row.x;
    let header = vec4i(bits & ${(1<<OP_BITS)-1}, (bits >> ${OP_BITS}u) & ${(1<<SUB_BITS)-1}, (bits >> ${DEST_SHIFT}u) & ${registers-1}, bits >> ${typeShift(registers)}u);
${editable ? `    if (header.x == ${GraphOp.Binary} && header.y < ${scalar.length} && (header.w & 15) == 1 &&
        (row.y & ${operandMask}) == ${operandCode(OperandKind.Register,0,0,1)} && (row.z & ${operandMask}) == ${operandCode(OperandKind.Parameter,0,0,1)}) {
      let x = regs[row.y >> 8u].x;
      let y = mx_parameter(base, row.z >> 8u).x;
      var value = ${scalar[0]};
${scalar.slice(1).map((expression,i) => `      if (header.y == ${i + 1}) { value = ${expression}; }`).join('\n')}
      regs[header.z] = vec4f(value);
      continue;
    }
` : ''}${decodePrefix ? `    var args: array<vec4f, ${GRAPH_INTERPRETER_OPERANDS}>;
    let counts = array<i32,${operandCounts.length}>(${operandCounts.join(",")});
    for(var k=0;k<counts[clamp(header.x,0,${operandCounts.length-1})];k++){ args[k]=mx_arg(rec,k,base,${geometryRegisters ? '' : 'ctx,'}&regs); }
    if(header.x == ${GraphOp.Store}) { mx_store${s}(header.y,args[0],result); continue; }
` : `    let codes = vec4i(row.yzw, mx_code(rec, 3));
    let x0 = mx_operand(codes.x, base, ctx, &regs);
    if(header.x == ${GraphOp.Store}) { mx_store${s}(header.y, x0, result); continue; }
    let x1 = mx_operand(codes.y, base, ctx, &regs); let x2 = mx_operand(codes.z, base, ctx, &regs); let x3 = mx_operand(codes.w, base, ctx, &regs);
`}    let w = header.w & 15; let tid = header.w >> 4u;
    var v = mx_exec${s}(rec, header.x, header.y, w, tid == 3 || tid == 4, ${decodePrefix ? "&args, ctx" : "x0, x1, x2, x3, base, ctx, &regs"});
    if(header.x == ${GraphOp.Copy} && header.y == 0) {
      if(tid == 2) { v = vec4f(select(0.0, 1.0, v.x != 0.0)); } else if(tid == 1) { v = vec4f(trunc(v.x)); }
    }
    regs[clamp(header.z, 0, ${registers - 1})] = mx_canon(v, w);
  }
}
`;
    };
    return /* wgsl */`
struct MXContext { uv: vec2f, uv1: vec2f, position: vec3f, instance: i32, normal: vec3f, tangent: vec3f, bitangent: vec3f, }
fn mx_canon(v: vec4f, w: i32) -> vec4f { if(w == 1) { return vec4f(v.x); } return select(vec4f(0.0), v, vec4i(1, 2, 3, 4) <= vec4i(w)); }
fn mx_codes(rec: i32) -> vec4f {
  let i = rec / ${LANES};
  if(rec % ${LANES} == 0) { return vec4f(materialsBuffer[i].color, materialsBuffer[i].matType); }
  return vec4f(materialsBuffer[i].roughness, materialsBuffer[i].normalMapIndex, materialsBuffer[i].normalMapScale);
}
fn mx_code(rec: i32, k: i32) -> i32 {
  if(k < ${PREFIX}) { return i32(mx_codes(rec)[k + 1]); }
  let i = rec / ${LANES};
  var row: vec4f;
  if(rec % ${LANES} == 0) {
    if(k < ${PREFIX+4}) { row = vec4f(materialsBuffer[i].metallic, materialsBuffer[i].anisotropy, materialsBuffer[i].diffuseMapIndex, materialsBuffer[i].mrtMapIndex); }
    else { row = vec4f(materialsBuffer[i].emission, materialsBuffer[i].emissiveMapIndex); }
  } else {
    if(k < ${PREFIX+4}) { row = vec4f(materialsBuffer[i].ior, materialsBuffer[i].transmission, materialsBuffer[i].mediumType, materialsBuffer[i].thin); }
    else { row = vec4f(materialsBuffer[i].bevel, materialsBuffer[i].dispersion, materialsBuffer[i].thinFilmThickness, materialsBuffer[i].mapAlphaUsage); }
  }
  return i32(row[(k - ${PREFIX}) & 3]);
}
fn mx_geometry(index: i32, ctx: MXContext) -> vec4f {
  switch index {
    case 0: { return vec4f(ctx.uv, 0.0, 0.0); }
    case 1: { return vec4f((mx_w2l(ctx.instance) * vec4f(ctx.position, 1.0)).xyz, 0.0); }
    case 2: { return vec4f(ctx.normal, 0.0); }
    case 3: { return vec4f(ctx.tangent, 0.0); }
    default: { return vec4f(ctx.bitangent, 0.0); }
  }
}
fn mx_operand(code: i32, base: i32, ${geometryRegisters ? '' : 'ctx: MXContext, '}regs: ptr<function, array<vec4f, ${R}>>) -> vec4f {
  if(code < 0) { return vec4f(0.0); }
  let index = code >> 8u;
  ${directOperands ? `if((code & ${operandCode(OperandKind.Register, 0, 0, 0)}) != 0) { return (*regs)[index]; }
  return mx_parameter(base, index);` : `let kind = (code >> 6u) & 3; let selector = (code >> 3u) & 7;
  var v: vec4f;
  if(kind == 0) { v = mx_parameter(base, index); } else ${geometryRegisters ? '{ v = (*regs)[index]; }' : 'if(kind == 1) { v = (*regs)[index]; } else { v = mx_geometry(index, ctx); }'}
  if(selector == 0) { return mx_canon(v, code & 7); }
  if(selector == 5) { return vec4f(v.xyz, 0.0); }
  return vec4f(v[selector - 1]);`}
}
fn mx_arg(rec: i32, k: i32, base: i32, ${geometryRegisters ? '' : 'ctx: MXContext, '}regs: ptr<function, array<vec4f, ${R}>>) -> vec4f {
  return mx_operand(mx_code(rec, k), base, ${geometryRegisters ? '' : 'ctx, '}regs);
}
` + runner('', fields, families, options.operations) + Object.entries(runners).map(([name, r]) => runner(`_${name}`, r.fields, r.families, r.operations, operandLoop || r.operandLoop)).join('');
}
