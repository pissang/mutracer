import {validateGraphIR,type IRDiagnostic} from './validate.js';
import {GraphSource,graphCategories,graphOutputs,graphPorts,graphTypes,type GraphIR} from './ir.js';
import {width} from './types.js';
import {evaluateNumericNode,type Numeric} from './numeric.js';
/** Resource/hit-context nodes cannot be folded without a shading context. */
export function varyingCategory(category:string):boolean {return ['gltf_image','gltf_colorimage','gltf_normalmap','image','tiledimage','texcoord','position','normal','tangent','bitangent','transformpoint','transformvector','transformnormal'].includes(category);}
/** Fold one terminal independently: unreachable author errors do not poison it. */
export function foldGraphTerminal(graph:GraphIR,terminal:number):{value:Numeric;diagnostics:IRDiagnostic[]} {
    const at=terminal*3,root=graph.terminal[at+1],count=graph.nodes.length/5;
    if(!Number.isInteger(root)||root<0||root>=count)return {value:[],diagnostics:[{code:'missing-node',message:'Unknown terminal source',node:root,port:-1}]};
    const reachable=Array<boolean>(count).fill(false),stack=[root];
    while(stack.length) {
        const node=stack.pop()!;if(reachable[node])continue;reachable[node]=true;
        const first=graph.nodes[node*5+3],length=graph.nodes[node*5+4];
        if(first<0||length<0||first+length>graph.inputs.length/5)return {value:[],diagnostics:[{code:'invalid-ir-layout',message:'Invalid node input range',node,port:-1}]};
        for(let i=first;i<first+length;i++)if(graph.inputs[i*5+2]===GraphSource.Node){const parent=graph.inputs[i*5+3];if(parent>=0&&parent<node)stack.push(parent);}
    }
    const ir:GraphIR={version:graph.version,nodes:[],inputs:[],terminal:[],parameters:graph.parameters},indices:number[]=[];
    for(let n=0;n<count;n++)if(reachable[n]) {
        indices.push(n);const first=graph.nodes[n*5+3],length=graph.nodes[n*5+4],input=ir.inputs.length/5;
        for(let i=first;i<first+length;i++){const record=graph.inputs.slice(i*5,i*5+5);if(record[2]===GraphSource.Node)record[3]=indices.indexOf(record[3]);ir.inputs.push(...record);}
        ir.nodes.push(graph.nodes[n*5],graph.nodes[n*5+1],graph.nodes[n*5+2],input,length);
    }
    ir.terminal=[graph.terminal[at],indices.indexOf(root),graph.terminal[at+2]];
    const diagnostics=validateGraphIR(ir);for(const d of diagnostics)if(d.node>=0)d.node=indices[d.node];
    if(diagnostics.length)return {value:[],diagnostics};
    return {value:nodeOutput(foldGraphNodes(ir)[indices.indexOf(root)], ir.terminal[2]), diagnostics:[]};
}

function nodeOutput(value: Numeric, id: number) {
    const name = graphOutputs[id];
    if (!value.length || name === 'out') return value;
    return name === 'outcolor' ? value.slice(0, 3) : [value['xyzwrgba'.indexOf(name.slice(3)) % 4]];
}

/** Fold a validated graph in program order. Empty entries depend on the hit.
 * Uploads and code generation must agree on the order of the extra slots. */
export function foldGraphNodes(graph: GraphIR) {
    const values: Numeric[] = [];
    for (let n = 0; n < graph.nodes.length; n += 5) {
        const category = graphCategories[graph.nodes[n]];
        const inputs: Record<string, Numeric> = {};
        let uniform = !varyingCategory(category);
        const first = graph.nodes[n + 3], end = first + graph.nodes[n + 4];
        for (let i = first; uniform && i < end; i++) {
            const at = i * 5, source = graph.inputs[at + 3], kind = graph.inputs[at + 2];
            const value = kind === GraphSource.Parameter
                ? graph.parameters.slice(source * 4, source * 4 + width(graphTypes[graph.inputs[at + 1]]))
                : kind === GraphSource.Node ? nodeOutput(values[source], graph.inputs[at + 4]) : [];
            inputs[graphPorts[graph.inputs[at]]] = value;
            uniform = value.length > 0;
        }
        values.push(uniform ? evaluateNumericNode(category, graphTypes[graph.nodes[n + 2]], inputs).map(Math.fround) : []);
    }
    return values;
}
