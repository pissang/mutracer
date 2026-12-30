import {GraphSource, graphCategories, graphPorts, type GraphIR} from './ir.js';

interface Controls {
    octaves: number;
    lacunarity: number;
    diminish: number;
}
export interface FractalPair { low: Controls; high: Controls }
export interface FractalMix extends FractalPair { at: number; instruction: number[] }

/** Match the actual position edge (including its selector), never a coincident
 * value or a reused register. Keep all controls as independent parameter slots. */
export function fractalPair(graph: GraphIR, first: number): FractalPair | undefined {
    const {nodes, inputs} = graph, at = first * 5;
    if (at + 5 >= nodes.length || graphCategories[nodes[at]] !== 'fractal3d' || nodes[at + 5] !== nodes[at]
        || nodes[at + 7] !== nodes[at + 2]) return;
    const read = (index: number) => {
        const start = nodes[index + 3] * 5, end = start + nodes[index + 4] * 5;
        let position = -1, octaves = -1, lacunarity = -1, diminish = -1;
        for (let j = start; j < end; j += 5) {
            const port = graphPorts[inputs[j]];
            if (port === 'position') position = j;
            else {
                if (inputs[j + 2] !== GraphSource.Parameter) return;
                if (port === 'octaves') octaves = inputs[j + 3];
                if (port === 'lacunarity') lacunarity = inputs[j + 3];
                if (port === 'diminish') diminish = inputs[j + 3];
            }
        }
        if (position < 0 || octaves < 0 || lacunarity < 0 || diminish < 0) return;
        return {position, octaves, lacunarity, diminish};
    };
    const low = read(at), high = read(at + 5);
    if (!low || !high || inputs[low.position + 2] !== inputs[high.position + 2]
        || inputs[low.position + 3] !== inputs[high.position + 3]
        || inputs[low.position + 4] !== inputs[high.position + 4]) return;
    return {low, high};
}

// One program is shared by all instances of a topology. Recheck the packed
// float values after every parameter edit before shortening any entry.
export function consecutiveOctaves(pair: FractalPair, chunks: (number[] | Float32Array)[], bases: number[]) {
    const {low, high} = pair;
    for (const base of bases) {
        const value = (index: number) => {
            const slot = chunks[base + index];
            return Array.isArray(slot) ? Math.fround(slot[0]) : NaN;
        };
        const count = value(low.octaves);
        if (count < 1 || value(high.octaves) !== count + 1
            || value(low.lacunarity) !== value(high.lacunarity)
            || value(low.diminish) !== value(high.diminish)) return false;
    }
    return bases.length > 0;
}
