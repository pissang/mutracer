import {EXTENDED_REGISTERS, graphRegisterBudget, MAX_REGISTERS} from './bytecode.js';
import {buildGraphProgram, type GraphProgram} from './interpreter.js';
import type {GraphIR} from './ir.js';

export function sceneGraphProgram(graph: GraphIR) {
    const result = buildGraphProgram(graph, MAX_REGISTERS);
    if (result.program) result.program.queuedSurface = graph;
    return result;
}

// Estimate generated code per distinct topology, independent of parameter values.
const STRUCTURE_COST = 8, NOISE_LOOP_COST = 12, INTERPRETER_THRESHOLD = 320;

/** The uploader and shader generator must agree on both the encoding and register budget. */
export function fixedGraphLayout(programs: readonly (GraphProgram | undefined)[] = []) {
    let maxRegisters = 0, score = 0, closed = programs.length > 0;
    for (const p of programs) {
        if (!p?.queuedSurface) closed = false;
        if (!p) continue;
        maxRegisters = Math.max(maxRegisters, p.registers);
        score += STRUCTURE_COST + p.dynamicNodes + NOISE_LOOP_COST * p.noiseNodes;
    }
    // All lanes pay for the widest register file, especially in long ALU chains.
    const banks = Math.max(1, Math.ceil(maxRegisters / EXTENDED_REGISTERS));
    return {closed, dense: closed && score >= INTERPRETER_THRESHOLD * banks,
        maxRegisters, registerBudget: graphRegisterBudget(maxRegisters)};
}
