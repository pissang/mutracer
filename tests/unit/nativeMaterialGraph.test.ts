import {largeSurfaceGraph} from '../fixtures/largeSurfaceGraph.js';
import {describe,it,expect} from 'vitest';
import {graphTerminalMask} from '../../src/renderer/materialGraph/interpreter.js';
import MaterialGraph from '../../src/scene/MaterialGraph.js';
import OpenPBRMaterial from '../../src/scene/OpenPBRMaterial.js';
import MaterialData from '../../src/renderer/MaterialData.js';
import {normalizeGraph} from '../../src/renderer/materialGraph/normalize.js';
import {flattenGraph} from '../../src/renderer/materialGraph/flatten.js';
import {MaterialGraphState} from '../../src/renderer/materialGraph/state.js';
import {materialGraphFixtures} from '../../native/validation/material-graph-fixtures.js';
import {deferredCandidate,NativeMaterial,refreshNativeGraph,packNativeGraphs,nativeGraphPlan,nativeGraphAffectsCausticCaster,inheritNativeGraph,seedGraphFallbacks,attachGraphFallbacks} from '../../native/src/material-graph.js';
import {MATERIAL_FLOAT_COUNT,materialLayoutFields} from '../../src/renderer/materialLayoutSchema.js';

function raw(graph:ReturnType<typeof normalizeGraph>,unlit=true) {
    const material=new NativeMaterial({unlit});material.aovId=42;
    material.graph={ir:flattenGraph(graph),textures:[],authorIds:graph.nodes.map(n=>n.id)};
    refreshNativeGraph(material);return material;
}
function author() {return new MaterialGraph({nodes:[{id:'uv',category:'texcoord',type:'vector2'},{id:'c',category:'convert',type:'color3',inputs:{in:{type:'vector2',connection:{node:'uv'}}}}],terminal:{baseColor:{node:'c'}}});}
describe('native material graph preparation',()=>{
    it('packs the browser parameter and topology contract for every supported node/type',()=>{
        for(const {label,graph} of materialGraphFixtures()) {
            const native=raw(graph),web=new OpenPBRMaterial({unlit:true});
            const state=new MaterialGraphState();
            const plan={key:graph.key,materials:[web],graphs:[graph],structures:[graph]};
            state.requested=plan;state.active=plan;
            // request initializes packing's material list; install the normalized fixture afterwards.
            state.request([web]);state.active=plan;
            const a=new MaterialData([native],[],()=>1).getBufferArray(),b=new MaterialData([web],[],()=>1).getBufferArray();
            expect(native.graphDiagnostics,label).toEqual([]);
            expect(packNativeGraphs(a,[native],[]),label).toEqual(state.pack(b,[]));
        }
    });
    it('matches Web packing and queues a wide surface without any specialized graph',()=>{
        const graph=largeSurfaceGraph(19),native=raw(normalizeGraph(graph),false);
        const plan=nativeGraphPlan([native]);
        expect(plan.specialized).toHaveLength(0);
        expect(deferredCandidate(plan)).toBe(true);
        const web=new OpenPBRMaterial({graph}),state=new MaterialGraphState();
        state.interpreterAvailable=true;
        state.request([web]);
        expect(state.installShader(state.requested.shaderKey!)).toBe(true);
        const base=new Float32Array(MATERIAL_FLOAT_COUNT);
        expect(packNativeGraphs(base.slice(),[native],[],false,plan)).toEqual(state.pack(base.slice(),[]));
        expect(nativeGraphPlan([raw(normalizeGraph(largeSurfaceGraph(34)),false)]).specialized).toHaveLength(1);
    });
    it.each([3,19])('keeps a cheap neighbour inline alongside a queued surface of width %i',width=>{
        const graphs=[author(),largeSurfaceGraph(width)];
        const native=graphs.map(g=>raw(normalizeGraph(g),false)),plan=nativeGraphPlan(native);
        expect(deferredCandidate(plan,true)).toBe(true);
        expect(plan.specialized).toHaveLength(1);
        expect(plan.programs.size).toBe(1);
        const state=new MaterialGraphState();
        state.interpreterAvailable=true;
        state.request(graphs.map(graph=>new OpenPBRMaterial({graph})));
        expect(state.installShader(state.requested.shaderKey!)).toBe(true);
        const base=new Float32Array(graphs.length*MATERIAL_FLOAT_COUNT);
        expect(packNativeGraphs(base.slice(),native,[],false,plan)).toEqual(state.pack(base.slice(),[]));
    });
    it('only hints at deferred compilation for a mixed plan with a large eligible surface',()=>{
        const nodes = Array.from({length:600}, (_,i) => ({
            id:'n'+i, category:'noise3d', type:'float' as const,
            inputs:i ? {amplitude:{connection:{node:'n'+(i-1)}}} : undefined
        }));
        const graph = (count:number) => normalizeGraph(new MaterialGraph({
            nodes:nodes.slice(0,count), terminal:{specularRoughness:{node:'n'+(count-1)}}
        }));
        const interpreted = nativeGraphPlan([raw(graph(64))]);
        const large = flattenGraph(graph(600));
        expect(deferredCandidate(interpreted)).toBe(false);
        expect(deferredCandidate({...interpreted,specialized:[flattenGraph(graph(2))]})).toBe(false);
        expect(deferredCandidate({...interpreted,specialized:[large]})).toBe(true);
        expect(deferredCandidate({...interpreted,specialized:[large],interpreter:undefined})).toBe(false);
    });
    it('selects shared bytecode for costly graphs and preserves both coverage terminals',()=>{
        const graph=new MaterialGraph({nodes:Array.from({length:64},(_,i)=>({
            id:'n'+i,category:'noise3d',type:'float',
            inputs:i?{amplitude:{connection:{node:'n'+(i-1)}}}:undefined
        })),terminal:{specularRoughness:{node:'n63'},opacity:{node:'n2'},shadowOpacity:{node:'n4'}}});
        const first=raw(normalizeGraph(graph)),second=raw(normalizeGraph(graph));
        const small=nativeGraphPlan([raw(normalizeGraph(author()))]);
        expect(small.specialized).toHaveLength(1);
        expect(small.interpreter).toBeUndefined();
        const materials=[first,second],plan=nativeGraphPlan(materials);
        expect(first.graphDiagnostics).toEqual([]);
        expect(plan.programs.size).toBe(1);
        expect(plan.interpreter?.terminals).toEqual(expect.arrayContaining(['opacity','shadowOpacity']));
        const offset=(name:string)=>materialLayoutFields().find(f=>f.name===name)!.offset/4;
        const packed=packNativeGraphs(new MaterialData(materials,[],()=>1).getBufferArray(),materials,[]);
        const id=packed[offset('_padding1')];
        expect(id).toBeLessThan(0);
        expect(packed[MATERIAL_FLOAT_COUNT+offset('_padding1')]).toBe(id);
        const header=-id*MATERIAL_FLOAT_COUNT;
        const [,high]=graphTerminalMask(['opacity','shadowOpacity']);
        expect(packed[header+offset('roughness')]).toBe(high);
        expect(packed[header+offset('color')+1]).toBeGreaterThan(0);
    });
    it('keeps the exact no-graph buffer allocation',()=>{
        const material=new NativeMaterial(),buffer=new MaterialData([material],[],()=>1).getBufferArray();
        expect(packNativeGraphs(buffer,[material],[])).toBe(buffer);
    });
    it('marks graph-driven caustic casters without changing ordinary graph packing',()=>{
        const graph=raw(normalizeGraph(author())),base=new MaterialData([graph],[],()=>1).getBufferArray();
        const parameterIndex=materialLayoutFields().find(field=>field.name==='_padding2')!.offset/4;
        expect(nativeGraphAffectsCausticCaster(graph)).toBe(true);
        const ordinary=packNativeGraphs(base,[graph],[]),withCaustics=packNativeGraphs(base,[graph],[],true);
        expect(ordinary[parameterIndex]%1).toBe(0);
        expect(withCaustics[parameterIndex]).toBe(ordinary[parameterIndex]+0.5);
        const neutral=raw(normalizeGraph(new MaterialGraph({nodes:[{id:'x',category:'constant',type:'float'}],terminal:{baseDiffuseRoughness:{node:'x'}}})));
        expect(nativeGraphAffectsCausticCaster(neutral)).toBe(false);
    });
    it('retains prior graph data by stable material identity after a validation failure',()=>{
        const first=raw(normalizeGraph(author()));
        seedGraphFallbacks(77,[first]);
        const next=raw(normalizeGraph(author()));next.graph!.ir.nodes[0]=999;
        attachGraphFallbacks(77,[next]);
        expect(next.graphDiagnostics).toContainEqual(expect.objectContaining({code:'unsupported-node',materialId:42,node:'uv'}));
        expect(next.effectiveGraph).toBe(first.effectiveGraph);
        const different=raw(normalizeGraph(author()));different.aovId=43;different.graph!.ir.nodes[0]=999;
        attachGraphFallbacks(77,[different]);
        expect(different.effectiveGraph).toBeUndefined();
    });
    it('rechecks retained emission and opacity contexts and forces constants when incompatible',()=>{
        const emitter=normalizeGraph(new MaterialGraph({nodes:[{id:'t',category:'tangent',type:'vector3'},{id:'emission',category:'convert',type:'color3',inputs:{in:{type:'vector3',connection:{node:'t'}}}}],terminal:{emissionColor:{node:'emission'}}}));
        const first=raw(emitter);expect(first.effectiveGraph).toBeDefined();
        const next=raw(emitter,false);inheritNativeGraph(next,first);
        expect(next.effectiveGraph).toBeUndefined();
        expect(next.graphDiagnostics).toContainEqual(expect.objectContaining({code:'unsupported-emission-graph',node:'t',port:'emissionColor'}));
        const graph=normalizeGraph(new MaterialGraph({nodes:[{id:'uv',category:'texcoord',type:'vector2'},{id:'x',category:'extract',type:'float',inputs:{in:{type:'vector2',connection:{node:'uv'}}}}],terminal:{opacity:{node:'x'}}}));
        const opacity=raw(graph);opacity.uvProjection='triplanar';refreshNativeGraph(opacity);
        expect(opacity.effectiveGraph).toBeUndefined();expect(opacity.graphDiagnostics[0].code).toBe('unsupported-opacity-projection');
    });
    it('does not add a shader structure for parameter changes',()=>{
        const material=raw(normalizeGraph(author()));const key=nativeGraphPlan([material]).key;
        material.graph!.ir.parameters[0]=1;refreshNativeGraph(material);
        expect(nativeGraphPlan([material]).key).toBe(key);
        const padded=raw(normalizeGraph(author()));
        padded.graph!.ir.parameters.push(0,0,0,0);
        refreshNativeGraph(padded);
        expect(nativeGraphPlan([material,padded]).structures).toHaveLength(2);
    });
});
