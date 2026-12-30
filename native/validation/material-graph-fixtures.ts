import MaterialGraph, {type MaterialGraphNode} from '../../src/scene/MaterialGraph.js';
import {nodeInputs, validNodeType} from '../../src/renderer/materialGraph/nodes.js';
import {normalizeGraph} from '../../src/renderer/materialGraph/normalize.js';
import {flattenGraph} from '../../src/renderer/materialGraph/flatten.js';
import {graphCategories, graphTypes} from '../../src/renderer/materialGraph/ir.js';

/** All supported category/type combinations, both literal and varying operands. */
export function materialGraphFixtures() {
    const fixtures: {label: string; graph: ReturnType<typeof normalizeGraph>}[] = [];
    for (const category of graphCategories) for (const type of graphTypes.slice(0,8)) for(const varying of [false,true]) {
        const node: MaterialGraphNode = {id:'test',category,type};
        if (!validNodeType(node)) continue;
        const inputs=nodeInputs(node)!;
        const nodes: MaterialGraphNode[]=[];
        if(varying) {
            const port=['in','in1','fg','value','texcoord','position'].find(port => inputs[port] && !['filename','string','integer','boolean'].includes(inputs[port].type));
            if(port) {
                nodes.push({id:'uv',category:'texcoord',type:'vector2'}, {id:'operand',category:'convert',type:inputs[port].type,inputs:{in:{type:'float',connection:{node:'x'}}}},
                    {id:'x',category:'extract',type:'float',inputs:{in:{type:'vector2',connection:{node:'uv'}},index:{type:'integer',value:0}}});
                node.inputs={[port]: {type:inputs[port].type,connection:{node:'operand'}}};
            }
        }
        nodes.push(node);
        const output=category.startsWith('separate') ? type.startsWith('color')?'outr':'outx' : category==='gltf_colorimage'?'outcolor':'out';
        const outputType=output==='out'?type:output==='outcolor'?'color3':'float';
        nodes.push({id:'result',category:'convert',type:'color3',inputs:{in:{type:outputType,connection:{node:'test',output}}}});
        const graph=normalizeGraph(new MaterialGraph({nodes,terminal:{baseColor:{node:'result'}}}));
        if(graph.diagnostics.length) throw new Error(`${category}/${type}: ${JSON.stringify(graph.diagnostics)}`);
        fixtures.push({label:`${category}-${type}-${varying?'varying':'literal'}`,graph});
    }
    fixtures.push({label:'opacity-normal',graph:normalizeGraph(new MaterialGraph({nodes:[
        {id:'uv',category:'texcoord',type:'vector2'},
        {id:'x',category:'extract',type:'float',inputs:{in:{type:'vector2',connection:{node:'uv'}}}},
        {id:'n',category:'normalmap',type:'vector3'}
    ],terminal:{normal:{node:'n'},opacity:{node:'x'}}}))});
    return fixtures;
}
export function materialGraphRequests() {
    const fixtures=materialGraphFixtures();
    const requests=fixtures.map(({label,graph}) => ({label,input:new TextEncoder().encode(JSON.stringify({graph:flattenGraph(graph),name:'mx_eval'}))}));
    for(const {label,graph} of fixtures) requests.push({label:`fold-${label}`,input:new TextEncoder().encode(JSON.stringify({graph:flattenGraph(graph),fold:true}))});
    for(const table of ['nodes','inputs','terminal'] as const)for(let offset=0;offset<(table==='terminal'?3:5);offset++) {
        const graph=flattenGraph(fixtures[0].graph);graph[table][offset]=0xffffffff;
        requests.push({label:`invalid-${table}-${offset}`,input:new TextEncoder().encode(JSON.stringify({graph,validate:true}))});
    }
    for (const rate of [2, 2.25]) {
        const graph = flattenGraph(normalizeGraph(new MaterialGraph({nodes: [
            {id: 'position', category: 'position', type: 'vector3'},
            ...['a', 'b'].map((id, i): MaterialGraphNode => ({id, category: 'fractal3d', type: 'color3', inputs: {
                position: {type: 'vector3', connection: {node: 'position'}},
                octaves: {type: 'integer', value: 3 + i}, lacunarity: {type: 'float', value: i ? rate : 2},
                amplitude: {type: 'float', value: i ? 0.6 : 0.7}
            }})),
            {id: 'blend', category: 'mix', type: 'color3', inputs: {
                bg: {type: 'color3', connection: {node: 'a'}}, fg: {type: 'color3', connection: {node: 'b'}},
                mix: {type: 'float', value: 0.25}
            }}
        ], terminal: {baseColor: {node: 'blend'}}})));
        for (const pack of [true, false]) requests.push({label: `fractal-mix-${rate}-${pack}`,
            input: new TextEncoder().encode(JSON.stringify({graph, pack}))});
    }
    for(const compactVertices of [false,true]) {
        const options={hasDisplacement:false,hasAnisotropyDirections:true,hasCoatNormals:true,hasAlpha:true,hasSceneAlpha:true,compactVertices};
        for(const {label,graph} of fixtures.filter(f=>['noise2d-color3-varying','fractal3d-vector3-varying','gltf_colorimage-color4-varying','extract-float-varying','splitlr-color3-varying','hsvtorgb-color3-varying','rotate3d-vector3-varying','opacity-normal'].includes(f.label))) {
            requests.push({label:`source-${label}-${compactVertices}`,input:new TextEncoder().encode(JSON.stringify({graph:flattenGraph(graph),name:'mx_eval',options}))});
        }
    }
    return requests;
}
