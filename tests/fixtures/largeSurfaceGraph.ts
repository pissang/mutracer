import MaterialGraph, {type MaterialGraphNode} from '../../src/scene/MaterialGraph.js';

// Each intermediate is consumed again after the chain, so the whole
// prefix must stay live. No exponential tree of synthetic inputs.
export function largeSurfaceGraph(width: number, scale = 1, length = 520) {
    const nodes: MaterialGraphNode[] = [
        {id: 'x0', category: 'noise3d', type: 'float'}
    ];
    for (let i = 1; i < length; i++) nodes.push({
        id: 'x' + i, category: 'add', type: 'float',
        inputs: {in1: {connection: {node: 'x' + (i - 1)}}, in2: {value: scale * i}}
    });
    let node = 'x' + (length - 1);
    for (let i = 0; i < width; i++) {
        nodes.push({id: 'sum' + i, category: 'add', type: 'float',
            inputs: {in1: {connection: {node}}, in2: {connection: {node: 'x' + i}}}});
        node = 'sum' + i;
    }
    return new MaterialGraph({nodes, terminal: {specularRoughness: {node}}});
}
