import {graphCategories, type GraphIR} from './ir.js';

const maxNodes = 16;
const expensive = new Set(['fractal3d', 'worleynoise2d', 'worleynoise3d', 'cellnoise2d', 'cellnoise3d']);

// Keep divergent dispatch and expensive noise loops out of the trace kernel.
export function shouldInlineMaterialGraphs(structures: readonly GraphIR[]): boolean {
    if (structures.length !== 1) return false;
    const {nodes} = structures[0];
    if (!nodes.length || nodes.length > maxNodes * 5) return false;
    for (let i = 0; i < nodes.length; i += 5) {
        if (expensive.has(graphCategories[nodes[i]])) return false;
    }
    return true;
}
