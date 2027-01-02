import {packSurfaceScalars} from './surfaceParameters.js';
import {maxProgramRegisters} from './fixed.js';
import {MATERIAL_FLOAT_COUNT} from '../materialLayoutSchema.js';
import {terminalTypes} from './nodes.js';
import {graphMathShaderIR} from './specialize.js';
import {graphInterpreterHelpers, graphInterpreterShader, graphProgramFamilies, GraphOp, lowerBrowserGeometryOperands, graphTerminalMask, GRAPH_INSTRUCTION_FLOATS, type GraphProgram} from './interpreter.js';
import {optimizeEntry, alphaTerminal, shadowTerminal} from './optimize.js';
import {registerCapacity, graphRegisterBudget, LANES, packInstruction} from './bytecode.js';
import {denseGraphTail, shouldInterpretDeferredGraphs, type DenseProgramEntry} from './denseGraph.js';

export const ALL_FAMILIES = new Set<GraphOp>();
for (let op = GraphOp.Unary; op <= GraphOp.Normalmap; op++) ALL_FAMILIES.add(op);

export function interpreterConfig(programs: GraphProgram[]) {
    const families = new Set<GraphOp>(), terminals = new Set<string>();
    let directOperands = true;
    let emission: Set<GraphOp> | undefined, opacity: Set<GraphOp> | undefined;
    for (const program of programs) {
        if (!program.directOperands) directOperands = false;
        graphProgramFamilies(program, families); for (const t of program.surface.terminals.concat(program.opacity.terminals)) terminals.add(t);
        if (program.emission.instructions.length) graphProgramFamilies(program, emission ??= new Set(), ['emission']);
        if (program.opacity.instructions.length) graphProgramFamilies(program, opacity ??= new Set(), ['opacity']);
    }
    return {fixedPrograms: programs, terminals: Object.keys(terminalTypes).filter(t => terminals.has(t)), families, emission, opacity, directOperands};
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
function packedEntries(program: GraphProgram, chunks: (number[] | Float32Array)[], bases: number[], registerBudget: number) {
    const logical = [program.surface.instructions, program.opacity.instructions, program.emission.instructions];
    const split = program.directOperands && program.opacity.terminals.includes('shadowOpacity') && program.opacity.terminals.includes('opacity');
    const pack = (index: number, terminal: number) => program.directOperands
        ? optimizeEntry(logical[index], chunks, bases, registerBudget, terminal) : logical[index];
    const shadow = split ? pack(1, shadowTerminal) : [];
    const packed = [pack(0, -1), pack(1, split ? alphaTerminal : -1), pack(2, -1), shadow];
    const capacity = (program.surface.instructions.length + program.opacity.instructions.length * (split ? 2 : 1) + program.emission.instructions.length) / GRAPH_INSTRUCTION_FLOATS;
    return {packed, capacity, shadowCount: shadow.length / GRAPH_INSTRUCTION_FLOATS};
}

// Each graph instance starts with emission color and luminance.
const emissionSlots = 2;

interface GraphUploadOptions {
    geometryRegisters?: boolean;
    /** Universal editing uses the 32-slot legacy decoder even for small graphs. */
    editing?: boolean;
    deferredMode?: 'auto' | 'interpret' | 'specialize';
}

export function packGraphBuffer(buffer: Float32Array, chunks: (number[] | Float32Array)[],
    programs: ReadonlyMap<string, GraphProgram>, bindings: GraphBinding[], padding: number, options: GraphUploadOptions = {}) {
    const bufferRecords = buffer.length / MATERIAL_FLOAT_COUNT;
    const {headers, denseEntries} = appendGraphPrograms(chunks, bufferRecords, programs, bindings, options);
    const tail = denseEntries && denseGraphTail(bufferRecords, chunks, denseEntries, bindings, emissionSlots);
    const legacyFloats = buffer.length + chunks.length * MATERIAL_FLOAT_COUNT;
    const extraRecords = tail ? Math.ceil(tail.length / MATERIAL_FLOAT_COUNT) : 0;
    const packed = new Float32Array(legacyFloats + extraRecords * MATERIAL_FLOAT_COUNT);
    if (tail) packed.set(tail, legacyFloats);
    packed.set(buffer);
    for (let i = 0; i < chunks.length; i++) packed.set(chunks[i], buffer.length + i * MATERIAL_FLOAT_COUNT);
    for (const [material, key, start] of bindings) {
        packed[material * MATERIAL_FLOAT_COUNT + padding] = -headers.get(key)!;
        const program = programs.get(key)!;
        if (program.queuedSurface) {
            const base = buffer.length + (start + emissionSlots) * MATERIAL_FLOAT_COUNT;
            packSurfaceScalars(packed, base, program.parameterWidths.length);
        }
    }
    return packed;
}

export function appendGraphPrograms(chunks: (number[] | Float32Array)[], base: number, programs: ReadonlyMap<string, GraphProgram>, bindings: GraphBinding[], options: GraphUploadOptions = {}) {
    // Inline, specialized and open editing shaders only read the legacy records.
    const list = [...programs.values()];
    const denseEntries = !options.editing && shouldInterpretDeferredGraphs(list, options.deferredMode)
        ? new Map<string, DenseProgramEntry>() : undefined;
    const maxRegisters = maxProgramRegisters(list);
    // Programs follow the parameter records; materials address their structure's
    // header record with a negative topology ID.
    const headers = new Map<string, number>(), parameters = new Map<string, number[]>();
    for (const [, key, start] of bindings) {
        let slots = parameters.get(key);
        if (!slots) parameters.set(key, slots = []);
        slots.push(start + emissionSlots);
    }
    // The same dense ordinal drives both sorting and compiled dispatch.
    const registerCount = registerCapacity(maxRegisters, options.editing);
    const registerBudget = graphRegisterBudget(maxRegisters);
    let programIndex = 0;
    for (const [key, program] of programs) {
        const headerRecord = base + chunks.length;
        headers.set(key, headerRecord);
        const bases = parameters.get(key) ?? [];
        const {packed, capacity, shadowCount} = packedEntries(program, chunks, bases, registerBudget);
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
        denseEntries?.set(key, {header, program, surface: packed[0], opacity: packed[1]});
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
            if (options.geometryRegisters) lowerBrowserGeometryOperands(instruction, registerCount);
            packInstruction(record, lane, instruction, registerCount);
            lane = (lane + 1) % LANES;
        }
        // Keep buffer sizes and subsequent headers stable across edits. Only
        // the compacted entry counts are visible to the interpreter.
        while (chunks.length < end) chunks.push(new Float32Array(MATERIAL_FLOAT_COUNT));
    }
    return {headers, denseEntries};
}

const GRAPH_INTERPRETER_KEY = 'mx-interpreter-1';
export function graphTierKey(specialized: readonly {key: string}[], interpreter: InterpreterConfig | undefined, salt: number) {
    const list = (families?: ReadonlySet<GraphOp>) => families ? [...families].sort((a, b) => a - b).join('.') : '-';
    const familyKey = interpreter ? `${list(interpreter.families)}:${list(interpreter.emission)}:${list(interpreter.opacity)}${interpreter.directOperands ? ':direct' : ''}` : '';
    return [...specialized.map(g => g.key), ...(interpreter ? [`${GRAPH_INTERPRETER_KEY}:${interpreter.terminals.join(',')}:${familyKey}:${salt}`] : [])].join('\n');
}
