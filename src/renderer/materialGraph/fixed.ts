import {MAX_REGISTERS} from './bytecode.js';
import {buildGraphProgram, type GraphProgram} from './interpreter.js';
import type {GraphIR} from './ir.js';

export function sceneGraphProgram(graph: GraphIR) {
    const result = buildGraphProgram(graph, MAX_REGISTERS);
    if (result.program) result.program.queuedSurface = graph;
    return result;
}

export function maxProgramRegisters(programs?: readonly (GraphProgram | undefined)[]) {
    let max = 0;
    if (programs) for (const p of programs) if (p) max = Math.max(max, p.registers);
    return max;
}
