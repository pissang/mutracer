import {materialLimits} from '../../native/src/volume-target.js';
import {CONTINUATION} from '../../native/src/layout.js';
import {materialDispatchState} from '../../src/renderer/shaderCapabilities.js';
import {ACTIVE_TRANSMISSION_BIT} from '../../src/renderer/WGPUSceneFeatures.js';
import {createPlaneGeometry} from '../../src/util/commonGeometry.js';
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
import {nativeGraphFeatures, targetGraphHooks, type SceneShader} from '../../native/src/scene-shader.js';
import {NativeMaterial,nativeMaterialConstants,refreshNativeGraph,packNativeGraphs,nativeGraphPlan,nativeGraphAffectsCausticCaster,inheritNativeGraph,seedGraphFallbacks,releaseGraphFallbacks,attachGraphFallbacks} from '../../native/src/material-graph.js';
import {MATERIAL_FLOAT_COUNT,materialLayoutFields} from '../../src/renderer/materialLayoutSchema.js';

function raw(graph:ReturnType<typeof normalizeGraph>,unlit=true) {
    const material=new NativeMaterial({unlit});material.aovId=42;
    material.graph={ir:flattenGraph(graph),textures:[],authorIds:graph.nodes.map(n=>n.id)};
    refreshNativeGraph(material);return material;
}
function author() {return new MaterialGraph({nodes:[{id:'uv',category:'texcoord',type:'vector2'},{id:'c',category:'convert',type:'color3',inputs:{in:{type:'vector2',connection:{node:'uv'}}}}],terminal:{baseColor:{node:'c'}}});}
function targetHooks(plan: ReturnType<typeof nativeGraphPlan>, volume = false) {
    return nativeGraphFeatures({
        hasAnisotropyDirections:true, hasCoatNormals:true, hasDisplacement:false,
        hasAlpha:false, hasSceneAlpha:false, blasLayoutMask:1
    },plan,{volume,coatFrames:true}).materialHooks!;
}
describe('native material graph preparation',()=>{
    it('reuses prepared graph code only within a scene and compatible queue layout', () => {
        const graphs = nativeGraphPlan([raw(normalizeGraph(largeSurfaceGraph(19)), false)]);
        const features = nativeGraphFeatures({
            hasAnisotropyDirections: true, hasCoatNormals: true, hasDisplacement: false,
            hasAlpha: false, hasSceneAlpha: false, blasLayoutMask: 1
        }, graphs);
        const scene: SceneShader = {graphs, features, constants: {}, variantFlags: 0,
            isEmpty: false, hardware: false, opaqueClosest: false};
        const queue = {volume: false, coatFrames: true};
        const other = {...scene};
        const hooks = targetGraphHooks(scene, queue);
        expect(hooks?.deferred).toBeDefined();
        expect(hooks?.queuedQueries).toBe(true);
        expect(features.materialHooks?.queuedQueries).toBe(false);
        expect(targetGraphHooks(scene)).toBe(features.materialHooks);
        expect(targetGraphHooks(scene, {...queue})).toBe(hooks);
        expect(targetGraphHooks(other, queue)).not.toBe(hooks);
        expect(targetGraphHooks(scene, {...queue, volume: true})).not.toBe(hooks);
    });
    it('retains graph frame and layer support only when the material can use it',()=>{
        const flags=(m:NativeMaterial)=>nativeMaterialConstants([m],new MaterialData([m],[],()=>1),createPlaneGeometry(),1);
        const painted=raw(normalizeGraph(author()),false);
        expect(flags(painted)).toMatchObject({USE_ANISOTROPY_DIRECTIONS:false,HAS_COAT:false,HAS_FUZZ:false,USE_UV1:true});
        painted.coatAnisotropy=.4;
        expect(flags(painted).USE_ANISOTROPY_DIRECTIONS).toBe(true);
        const tangent=raw(normalizeGraph(new MaterialGraph({nodes:[
            {id:'t',category:'tangent',type:'vector3'},
            {id:'c',category:'convert',type:'color3',inputs:{in:{type:'vector3',connection:{node:'t'}}}}
        ],terminal:{baseColor:{node:'c'}}})),false);
        expect(flags(tangent).USE_ANISOTROPY_DIRECTIONS).toBe(true);
        const layers=raw(normalizeGraph(new MaterialGraph({nodes:[
            {id:'w',category:'constant',type:'float',inputs:{value:{value:0}}}
        ],terminal:{coatWeight:{node:'w'},fuzzWeight:{node:'w'}}})),false);
        expect(flags(layers)).toMatchObject({HAS_COAT:true,HAS_FUZZ:true});
    });
    it('sets active transmission only for glass or a live transmission graph', () => {
        const active = (m: NativeMaterial) => materialDispatchState(nativeMaterialConstants(
            [m], new MaterialData([m], [], () => 1), createPlaneGeometry(), 1
        )).flags & ACTIVE_TRANSMISSION_BIT;
        const glass = new NativeMaterial({});
        expect(active(glass)).toBe(0);
        glass.transmissionWeight = .5;
        expect(active(glass)).toBe(ACTIVE_TRANSMISSION_BIT);
        glass.transmissionWeight = 0;
        expect(active(glass)).toBe(0);
        const graph = new MaterialGraph({nodes: [{id: 't', category: 'noise3d', type: 'float'}],
            terminal: {transmissionWeight: {node: 't'}}});
        expect(active(raw(normalizeGraph(graph), false))).toBe(ACTIVE_TRANSMISSION_BIT);
    });
    it('updates the path bound when a receiver becomes transmissive without a graph edit',()=>{
        const painted=raw(normalizeGraph(author()),false), glass=new NativeMaterial({});
        const initial=nativeGraphPlan([painted,glass]);
        expect(initial.opaque).toBe(true);
        glass.transmissionWeight=1;
        const edited=nativeGraphPlan([painted,glass]);
        expect(edited.key).toBe(initial.key);
        expect(edited.opaque).toBe(false);
    });
    it('uses live alpha coverage for guide waves even when the scene retains alpha support', () => {
        const glass = new NativeMaterial({transmissionWeight: 1});
        const paint = raw(normalizeGraph(author()), false);
        const limits = (catcher = false) => materialLimits({
            graphs: nativeGraphPlan([paint, glass]), constants: {HAS_ALPHA: true, HAS_SHADOW_CATCHER: catcher},
            variantFlags: 0, isEmpty: false, hardware: false, opaqueClosest: false,
            features: {hasDisplacement: false, hasAlpha: false, hasSceneAlpha: true,
                hasAnisotropyDirections: false, hasCoatNormals: false, blasLayoutMask: 1}
        }, 4, CONTINUATION.SPATIAL_GUIDES, 128)!;
        const solid = limits();
        expect(solid.queries).toBe(1);
        expect(limits(true).queries).toBe(CONTINUATION.QUERY_LAYERS);
        glass.alphaMode = 'blend';
        expect(limits().waves).toBeGreaterThan(solid.waves);
        expect(limits().queries).toBe(CONTINUATION.QUERY_LAYERS);
        glass.alphaMode = 'opaque';
        expect(limits()).toEqual(solid);
    });
    it('packs the browser parameter and topology contract for every supported node/type',()=>{
        for(const {label,graph,authored} of materialGraphFixtures()) {
            const native=raw(graph),web=new OpenPBRMaterial({unlit:true,graph:authored});
            const state=new MaterialGraphState();
            // Compare the same encoding. Web may initially interpret a query
            // that the native compile budget specializes immediately.
            state.interpreterAvailable=nativeGraphPlan([native]).programs.size>0;
            state.request([web]);
            expect(state.installShader(state.requested.shape!.shaderKey),label).toBe(true);
            const a=new MaterialData([native],[],()=>1).getBufferArray(),b=new MaterialData([web],[],()=>1).getBufferArray();
            expect(native.graphDiagnostics,label).toEqual([]);
            expect(packNativeGraphs(a,[native],[]),label).toEqual(state.pack(b,[]));
        }
    });
    it('matches Web packing and queues a wide surface without any specialized graph',()=>{
        const graph=largeSurfaceGraph(19),native=raw(normalizeGraph(graph),false);
        const plan=nativeGraphPlan([native]);
        expect(plan.specialized).toHaveLength(0);
        expect(targetHooks(plan,true).deferred).toBeDefined();
        const web=new OpenPBRMaterial({graph}),state=new MaterialGraphState();
        state.interpreterAvailable=true;
        state.request([web]);
        expect(state.installShader(state.requested.shape!.shaderKey)).toBe(true);
        const base=new Float32Array(MATERIAL_FLOAT_COUNT);
        expect(packNativeGraphs(base.slice(),[native],[],false,plan)).toEqual(state.pack(base.slice(),[]));
        expect(nativeGraphPlan([raw(normalizeGraph(largeSurfaceGraph(64)),false)]).specialized).toHaveLength(1);
    });
    it.each([3,19,33,63])('shares a cheap neighbour with a queued surface of width %i',width=>{
        const graphs=[author(),largeSurfaceGraph(width)];
        const native=graphs.map(g=>raw(normalizeGraph(g),false)),plan=nativeGraphPlan(native);
        expect(targetHooks(plan).deferred).toBeDefined();
        expect(plan.specialized).toHaveLength(0);
        expect(plan.programs.size).toBe(2);
        const state=new MaterialGraphState();
        state.interpreterAvailable=true;
        state.request(graphs.map(graph=>new OpenPBRMaterial({graph})));
        expect(state.installShader(state.requested.shape!.shaderKey)).toBe(true);
        const base=new Float32Array(graphs.length*MATERIAL_FLOAT_COUNT);
        expect(packNativeGraphs(base.slice(),native,[],false,plan)).toEqual(state.pack(base.slice(),[]));
    });
    it.each([false,true])('orders four distinct queued graphs but skips sorting three (volume=%s)',volume=>{
        const materials=[3,5,19,7].map(width=>raw(normalizeGraph(largeSurfaceGraph(width)),false));
        expect(targetHooks(nativeGraphPlan(materials.slice(0,3)),volume).directGraph).toBe(true);
        const sorted=targetHooks(nativeGraphPlan(materials),volume);
        expect(sorted.deferred).toBeDefined();
        expect(sorted.directGraph).toBeFalsy();
    });
    it.each([2,16,17,64,600])('selects the native surface path for %i nodes',count=>{
        const graph=new MaterialGraph({nodes:Array.from({length:count},(_,i)=>({
            id:'n'+i,category:'noise3d',type:'float',
            inputs:i?{amplitude:{connection:{node:'n'+(i-1)}}}:undefined
        })),terminal:{specularRoughness:{node:'n'+(count-1)}}});
        const plan=nativeGraphPlan([raw(normalizeGraph(graph))]);
        expect(plan.deferred).toBe(count > 16);
        for (const volume of [false,true]) {
            const hooks=targetHooks(plan,volume);
            expect(!!hooks.deferred).toBe(plan.deferred);
            if (plan.deferred) expect(hooks.directGraph).toBe(true);
        }
    });
    it('selects shared bytecode for costly graphs and preserves both coverage terminals',()=>{
        const graph=new MaterialGraph({nodes:Array.from({length:64},(_,i)=>({
            id:'n'+i,category:'noise3d',type:'float',
            inputs:i?{amplitude:{connection:{node:'n'+(i-1)}}}:undefined
        })),terminal:{specularRoughness:{node:'n63'},opacity:{node:'n2'},shadowOpacity:{node:'n4'}}});
        const first=raw(normalizeGraph(graph)),second=raw(normalizeGraph(graph));
        const small=nativeGraphPlan([raw(normalizeGraph(author()))]);
        expect(small.specialized).toHaveLength(0);
        expect(small.interpreter).toBeDefined();
        expect(targetHooks(small).deferred).toBeUndefined();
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
    it('keeps inline program identity across value edits and reselects it on rewiring',()=>{
        const build=(value:number)=>raw(normalizeGraph(new MaterialGraph({
            nodes:[{id:'n',category:'constant',type:'float',inputs:{value:{value}}}],
            terminal:{specularRoughness:{node:'n'}}
        })));
        const first=build(.25),changed=build(.75),rewired=raw(normalizeGraph(author())),rebuilt=build(.9);
        inheritNativeGraph(changed,first);
        inheritNativeGraph(rewired,changed);
        seedGraphFallbacks(91,[rewired]);
        try {attachGraphFallbacks(91,[rebuilt]);} finally {releaseGraphFallbacks(91);}
        const initial=nativeGraphPlan([first]);
        expect(initial.interpreter).toBeDefined();
        const buffers=new Set<string>();
        for(const material of [first,changed,rewired,rebuilt]) {
            const plan=nativeGraphPlan([material],initial);
            expect(plan.programs===initial.programs).toBe(material!==rewired);
            expect(plan.specialized).toHaveLength(0);
            expect(plan.key===initial.key).toBe(material!==rewired);
            expect(targetHooks(plan).deferred).toBeUndefined();
            const packed=packNativeGraphs(new Float32Array(MATERIAL_FLOAT_COUNT),[material],[],false,plan);
            buffers.add(packed.join(','));
        }
        expect(buffers.size).toBe(4);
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
