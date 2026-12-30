import {DEFAULT_REGISTERS, EXTENDED_REGISTERS} from './bytecode.js';
import {deferGraph} from './deferred.js';
import {buildGraphProgram, type GraphProgram} from './interpreter.js';
import type {GraphIR} from './ir.js';

// Only graphs eligible for queued shading justify extending the packed
// destination field. Keep the normal specialization cutoff elsewhere.
export function sceneGraphProgram(graph: GraphIR) {
    return buildGraphProgram(graph, deferGraph(graph) ? EXTENDED_REGISTERS : DEFAULT_REGISTERS);
}

export function extendedProgram(program: GraphProgram | undefined) {
    return !!program && program.registers > DEFAULT_REGISTERS;
}
