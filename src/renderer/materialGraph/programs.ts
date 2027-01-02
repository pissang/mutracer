import {packSurfaceOffsets, packSurfaceScalars} from './surfaceParameters.js';
import {extendedProgram} from './fixed.js';
import {MATERIAL_FLOAT_COUNT} from '../materialLayoutSchema.js';
import {graphCategories, graphTerminals, type GraphIR} from './ir.js';
import {terminalTypes} from './nodes.js';
import {generateGraphIR} from './generate.js';
import type {GraphCompileModel} from './planner.js';
import {graphMathShaderIR} from './specialize.js';
import {graphInterpreterHelpers, graphInterpreterShader, graphProgramFamilies, GraphOp, lowerBrowserGeometryOperands, graphTerminalMask, GRAPH_INSTRUCTION_FLOATS, type GraphProgram} from './interpreter.js';
import {optimizeEntry, alphaTerminal, shadowTerminal} from './optimize.js';
import {DEFAULT_REGISTERS, EXTENDED_REGISTERS, LANES, packInstruction} from './bytecode.js';

/** Categories that pull shared helper libraries into specialized code. */
const graphHelperCategories: Record<string, string[]> = {
    noise: ['noise2d', 'noise3d', 'fractal3d', 'cellnoise2d', 'cellnoise3d', 'worleynoise2d', 'worleynoise3d'],
    hsv: ['rgbtohsv', 'hsvtorgb', 'hsvadjust'], rotate3d: ['rotate3d']
};
export function graphSourceEstimate(ir: GraphIR, model: GraphCompileModel) {
    const nodes: string[] = [], terminals: string[] = [];
    for (let i = 0; i < ir.nodes.length; i += 5) nodes.push(graphCategories[ir.nodes[i]]);
    for (let i = 0; i < ir.terminal.length; i += 3) terminals.push(graphTerminals[ir.terminal[i]]);
    const categories = new Set(nodes);
    const helpers = Object.entries(graphHelperCategories).filter(([, names]) => names.some(n => categories.has(n))).map(([name]) => name);
    const dispatch = 320 + 60 * terminals.length + ((terminals.includes('opacity') || terminals.includes('shadowOpacity')) ? 260 : 0) + (terminals.some(t => ['emissionColor', 'emissionLuminance', 'coatWeight', 'coatColor'].includes(t)) ? 360 : 0);
    // Calibrated on viewer MaterialX samples: specialized code inlines the noise lattice at every noise node.
    const noiseNodes = nodes.filter(n => graphHelperCategories.noise.includes(n)).length;
    return {sourceBytes: generateGraphIR(ir, 'mx_eval_1').source.length + dispatch + noiseNodes * (model.noiseNodeBytes ?? 0), helpers};
}

export function instructionCount(program?: GraphProgram) {
    return program ? (program.surface.instructions.length + program.opacity.instructions.length + program.emission.instructions.length) / GRAPH_INSTRUCTION_FLOATS : undefined;
}

/** Terminals that change neither pipeline constants nor shared hooks: an editing
 * interpreter carries all of them, so a graph connecting another one needs no compile. */
export const PLAIN_TERMINALS = ['baseWeight', 'baseColor', 'baseDiffuseRoughness', 'specularWeight', 'specularColor', 'specularRoughness', 'specularIor',
    'transmissionColor', 'fuzzColor', 'fuzzRoughness', 'coatRoughness', 'coatIor', 'coatDarkening', 'thinFilmThickness', 'thinFilmIor'];
export const ALL_FAMILIES = new Set<GraphOp>();
for (let op = GraphOp.Unary; op <= GraphOp.Normalmap; op++) ALL_FAMILIES.add(op);

export function interpreterConfig(programs: (GraphProgram | undefined)[], allFamilies?: ReadonlySet<GraphOp>, seenTerminals?: ReadonlySet<string>) {
    const families = new Set<GraphOp>(allFamilies), terminals = new Set<string>(seenTerminals);
    // Emission and opacity loops cover only the current structures: they are inlined
    // at several call sites, so even the editing interpreter keeps them small.
    // An editing interpreter must accept future programs with selectors or geometry.
    let directOperands = !allFamilies;
    let emission: Set<GraphOp> | undefined, opacity: Set<GraphOp> | undefined;
    for (const program of programs) {
        if (!program) continue;
        if (!program.directOperands) directOperands = false;
        graphProgramFamilies(program, families); for (const t of program.surface.terminals.concat(program.opacity.terminals)) terminals.add(t);
        if (program.emission.instructions.length) graphProgramFamilies(program, emission ??= new Set(), ['emission']);
        if (program.opacity.instructions.length) graphProgramFamilies(program, opacity ??= new Set(), ['opacity']);
    }
    // A universal editing interpreter may receive new sub-operations without
    // recompilation. Only a closed program set can specialize individual cases.
    return {fixedPrograms: allFamilies ? undefined : programs, terminals: Object.keys(terminalTypes).filter(t => terminals.has(t)), families, emission, opacity, directOperands};
}

// Assign ordinals in the same order as the parameter headers on both hosts.
// Graphs outside the bytecode limits keep their specialized evaluator.
export function fixedGraphPlan<T>(structures: T[], resolve: (graph: T, index: number) => {
    key: string; program: GraphProgram | undefined;
}) {
    const programs = new Map<string, GraphProgram>();
    const specialized: T[] = [];
    for (let i = 0; i < structures.length; i++) {
        const {key, program} = resolve(structures[i], i);
        if (program) programs.set(key, program);
        else specialized.push(structures[i]);
    }
    const interpreter = programs.size ? interpreterConfig(Array.from(programs.values())) : undefined;
    return {programs, specialized, interpreter};
}

export interface InterpreterConfig {
    terminals: string[];
    families: ReadonlySet<GraphOp>;
    emission?: ReadonlySet<GraphOp>;
    opacity?: ReadonlySet<GraphOp>;
    directOperands?: boolean;
}

export function graphInterpreterBytes(config: InterpreterConfig, operandLoop = false) {
    const runners = {...(config.emission ? {emission: {fields: config.terminals, families: config.emission}} : {}), ...(config.opacity ? {opacity: {fields: config.terminals.filter(t => t === 'opacity' || t === 'shadowOpacity'), families: config.opacity}} : {})};
    return graphInterpreterShader(config.terminals, 0, config.families, runners, {operandLoop, directOperands: config.directOperands}).length + graphMathShaderIR([], false, graphInterpreterHelpers(config.families)).length;
}

export type GraphBinding = [material: number, key: string, base: number];

// The shared surface site consumes ordinary opacity immediately after surface.
// Shadow-only code follows emission, leaving all three existing offsets intact.
function packedEntries(program: GraphProgram, chunks: (number[] | Float32Array)[], bases: number[]) {
    const logical = [program.surface.instructions, program.opacity.instructions, program.emission.instructions];
    const split = program.directOperands && program.opacity.terminals.includes('shadowOpacity') && program.opacity.terminals.includes('opacity');
    const pack = (index: number, terminal: number) => program.directOperands
        ? optimizeEntry(logical[index], chunks, bases, program.registers, terminal) : logical[index];
    const shadow = split ? pack(1, shadowTerminal) : [];
    const packed = [pack(0, -1), pack(1, split ? alphaTerminal : -1), pack(2, -1), shadow];
    const capacity = instructionCount(program)! + (split ? program.opacity.instructions.length / GRAPH_INSTRUCTION_FLOATS : 0);
    return {packed, capacity, shadowCount: shadow.length / GRAPH_INSTRUCTION_FLOATS};
}

// Each graph instance starts with emission color and luminance.
const emissionSlots = 2;

interface GraphUploadOptions {
    geometryRegisters?: boolean;
    /** Must match the decoder even if the current program only uses low registers. */
    extendedRegisters?: boolean;
}

export function packGraphBuffer(buffer: Float32Array, chunks: (number[] | Float32Array)[],
    programs: ReadonlyMap<string, GraphProgram>, bindings: GraphBinding[], padding: number, options: GraphUploadOptions = {}) {
    const headers = appendGraphPrograms(chunks, buffer.length / MATERIAL_FLOAT_COUNT, programs, bindings, options);
    const packed = new Float32Array(buffer.length + chunks.length * MATERIAL_FLOAT_COUNT);
    packed.set(buffer);
    for (let i = 0; i < chunks.length; i++) packed.set(chunks[i], buffer.length + i * MATERIAL_FLOAT_COUNT);
    for (const [material, key, start] of bindings) {
        packed[material * MATERIAL_FLOAT_COUNT + padding] = -headers.get(key)!;
        const program = programs.get(key)!;
        if (program.queuedSurface) {
            const base = buffer.length + (start + emissionSlots) * MATERIAL_FLOAT_COUNT;
            packSurfaceScalars(packed, base, program.parameterWidths.length);
            packSurfaceOffsets(packed, base, program);
        }
    }
    return packed;
}

export function appendGraphPrograms(chunks: (number[] | Float32Array)[], base: number, programs: ReadonlyMap<string, GraphProgram>, bindings: GraphBinding[], options: GraphUploadOptions = {}) {
    // Programs follow the parameter records; materials address their structure's
    // header record with a negative topology ID.
    const headers = new Map<string, number>(), parameters = new Map<string, number[]>();
    for (const [, key, start] of bindings) {
        let slots = parameters.get(key);
        if (!slots) parameters.set(key, slots = []);
        slots.push(start + emissionSlots);
    }
    // The same dense ordinal drives both sorting and compiled dispatch.
    const extended = options.extendedRegisters || [...programs.values()].some(extendedProgram);
    let programIndex = 0;
    for (const [key, program] of programs) {
        headers.set(key, base + chunks.length);
        const bases = parameters.get(key) ?? [];
        const {packed, capacity, shadowCount} = packedEntries(program, chunks, bases);
        // Match mx_canon once per slot instead of at every parameter read.
        // Replace only the upload copy. Web chunks may alias authored arrays.
        if (program.directOperands) for (const start of bases) {
            for (let i = 0; i < program.parameterWidths.length; i++) {
                const w = program.parameterWidths[i];
                if (!w || w === 4) continue;
                const v = chunks[start + i];
                chunks[start + i] = w === 1 ? [v[0], v[0], v[0], v[0]] : [v[0], v[1], w === 3 ? v[2] : 0, 0];
            }
        }
        const header = new Float32Array(MATERIAL_FLOAT_COUNT);
        const [low, high] = graphTerminalMask(program.surface.terminals.concat(program.opacity.terminals));
        header.set([...packed.slice(0, 3).map(e => e.length / GRAPH_INSTRUCTION_FLOATS), low, high, shadowCount, ++programIndex]);
        chunks.push(header);
        const end = chunks.length + Math.ceil(capacity / LANES);
        let lane = 0, record = header;
        for (const instructions of packed) for (let at = 0; at < instructions.length; at += GRAPH_INSTRUCTION_FLOATS) {
            if (!lane) {
                record = new Float32Array(MATERIAL_FLOAT_COUNT);
                chunks.push(record);
            }
            const instruction = instructions.slice(at, at + GRAPH_INSTRUCTION_FLOATS);
            if (options.geometryRegisters) lowerBrowserGeometryOperands(instruction, extended ? EXTENDED_REGISTERS : DEFAULT_REGISTERS);
            packInstruction(record, lane, instruction, extended);
            lane = (lane + 1) % LANES;
        }
        // Keep buffer sizes and subsequent headers stable across edits. Only
        // the compacted entry counts are visible to the interpreter.
        while (chunks.length < end) chunks.push(new Float32Array(MATERIAL_FLOAT_COUNT));
    }
    return headers;
}

const GRAPH_INTERPRETER_KEY = 'mx-interpreter-1';
export function graphTierKey(specialized: readonly {key: string}[], interpreter: InterpreterConfig | undefined, salt: number) {
    const list = (families?: ReadonlySet<GraphOp>) => families ? [...families].sort((a, b) => a - b).join('.') : '-';
    const familyKey = interpreter ? `${list(interpreter.families)}:${list(interpreter.emission)}:${list(interpreter.opacity)}${interpreter.directOperands ? ':direct' : ''}` : '';
    return [...specialized.map(g => g.key), ...(interpreter ? [`${GRAPH_INTERPRETER_KEY}:${interpreter.terminals.join(',')}:${familyKey}:${salt}`] : [])].join('\n');
}
