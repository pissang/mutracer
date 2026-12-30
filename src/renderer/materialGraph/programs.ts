import {MATERIAL_FLOAT_COUNT, materialLayoutFields} from '../materialLayoutSchema.js';
import {graphCategories, graphTerminals, type GraphIR} from './ir.js';
import {terminalTypes} from './nodes.js';
import {generateGraphIR} from './generate.js';
import type {GraphCompileModel} from './planner.js';
import {graphMathShaderIR} from './specialize.js';
import {consecutiveOctaves} from './fractalMix.js';
import {graphInterpreterHelpers, graphInterpreterShader, graphProgramFamilies, GraphOp, lowerBrowserGeometryOperands, graphTerminalMask, GRAPH_INSTRUCTION_FLOATS, type GraphProgram, type GraphProgramEntry} from './interpreter.js';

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
    return {terminals: Object.keys(terminalTypes).filter(t => terminals.has(t)), families, emission, opacity, directOperands};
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

export function fuseFractalMixes(entry: GraphProgramEntry, chunks: (number[] | Float32Array)[], bases: number[]) {
    const code = entry.instructions;
    if (!entry.fractalMixes?.length) return code;
    const packed: number[] = [];
    let start = 0;
    for (const mix of entry.fractalMixes) {
        if (!consecutiveOctaves(mix, chunks, bases)) continue;
        for (let i = start; i < mix.at; i++) packed.push(code[i]);
        packed.push(...mix.instruction);
        start = mix.at + 3 * GRAPH_INSTRUCTION_FLOATS;
    }
    if (!start) return code;
    for (let i = start; i < code.length; i++) packed.push(code[i]);
    return packed;
}

// Interpreter records: a header vec4 and three operand vec4 rows (the first four rows of a material record).
const programRows = ['color', 'roughness', 'metallic', 'emission'].map(name => materialLayoutFields().find(field => field.name === name)!.offset / 4);
export function appendGraphPrograms(chunks: (number[] | Float32Array)[], base: number, programs: ReadonlyMap<string, GraphProgram>, bindings: GraphBinding[], geometryRegisters = false) {
    // Programs follow the parameter records; materials address their structure's
    // header record with a negative topology ID.
    const headers = new Map<string, number>(), parameters = new Map<string, number[]>();
    // The first two slots hold emission color and luminance.
    for (const [, key, start] of bindings) {
        let slots = parameters.get(key);
        if (!slots) parameters.set(key, slots = []);
        slots.push(start + 2);
    }
    for (const [key, program] of programs) {
        headers.set(key, base + chunks.length);
        const entries = [program.surface, program.opacity, program.emission];
        const bases = parameters.get(key) ?? [];
        const packed = entries.map(entry => fuseFractalMixes(entry, chunks, bases));
        const header = new Float32Array(MATERIAL_FLOAT_COUNT), [low, high] = graphTerminalMask(program.surface.terminals.concat(program.opacity.terminals));
        header.set([...packed.map(e => e.length / GRAPH_INSTRUCTION_FLOATS), low], programRows[0]);
        header[programRows[1]] = high;
        chunks.push(header);
        const end = chunks.length + instructionCount(program)!;
        for (const instructions of packed) for (let at = 0; at < instructions.length; at += GRAPH_INSTRUCTION_FLOATS) {
            const record = new Float32Array(MATERIAL_FLOAT_COUNT);
            const instruction = geometryRegisters ? instructions.slice(at, at + GRAPH_INSTRUCTION_FLOATS) : instructions;
            const offset = geometryRegisters ? 0 : at;
            // installShader stages this buffer with the installed shape. Keep
            // cached logical programs portable when switching back to lean.
            if (geometryRegisters) lowerBrowserGeometryOperands(instruction);
            programRows.forEach((row, r) => record.set(instruction.slice(offset + r * 4, offset + r * 4 + 4), row));
            chunks.push(record);
        }
        // Keep buffer sizes and subsequent headers stable across edits. Only
        // the compacted entry counts are visible to the interpreter.
        while (chunks.length < end) chunks.push(new Float32Array(MATERIAL_FLOAT_COUNT));
    }
    return headers;
}
