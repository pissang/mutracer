import {DEFAULT_REGISTERS, EXTENDED_REGISTERS} from './bytecode.js';
import {buildGraphProgram, type GraphProgram} from './interpreter.js';
import type {GraphIR} from './ir.js';

export function sceneGraphProgram(graph: GraphIR) {
    const result = buildGraphProgram(graph, EXTENDED_REGISTERS);
    if (result.program) result.program.queuedSurface = graph;
    return result;
}

export function extendedProgram(program: GraphProgram | undefined) {
    return !!program && program.registers > DEFAULT_REGISTERS;
}
