import {shouldInlineMaterialGraphs} from '../../src/renderer/materialGraph/inlineGraph.js';
import {packPaneFlags} from '../../src/renderer/straightPane.js';
import {sceneGraphProgram} from '../../src/renderer/materialGraph/fixed.js';
import {type GraphProgram} from '../../src/renderer/materialGraph/interpreter.js';
import {type GraphBinding, fixedGraphPlan, packGraphBuffer, type interpreterConfig} from '../../src/renderer/materialGraph/programs.js';
import {graphEmissionProposal} from '../../src/renderer/materialEmission.js';
import MaterialState, {resolveMaterialAlphaMode} from '../../src/scene/MaterialState.js';
import type Geometry from '../../src/scene/Geometry.js';
import type MaterialData from '../../src/renderer/MaterialData.js';
import {MATERIAL_SHADER_CAPABILITIES} from '../../src/renderer/shaderCapabilities.js';
import {materialUsesTransmission, wgpuMaterialConstants} from '../../src/renderer/wgpuMaterialConstants.js';
import type TextureState from '../../src/scene/TextureState.js';
import {GRAPH as G} from './layout.js';
import {graphCategories,graphGeometry,graphTypes,graphPorts,graphTerminals,GraphSource,type GraphIR} from '../../src/renderer/materialGraph/ir.js';
import {foldGraphNodes} from '../../src/renderer/materialGraph/fold.js';
import {validateGraphIR} from '../../src/renderer/materialGraph/validate.js';
import {graphContextDiagnostics} from '../../src/renderer/materialGraph/context.js';
import {MATERIAL_FLOAT_COUNT,materialLayoutFields} from '../../src/renderer/materialLayoutSchema.js';
import {NativeMaterialSnapshot as BaseSnapshot,captureNativeMaterial as captureBase,nativeMaterialMatches as matchesBase,syncNativeMaterial as syncBase} from './material-snapshot.generated.js';

export interface NativeGraph {
    ir:GraphIR;
    textures:(TextureState|undefined)[];
    authorIds:string[];
}
export interface NativeGraphDiagnostic {
    code:string;message:string;materialId:number;node:string;port:string;
}
/** Native owns canonical data, while MaterialGraph remains the browser authoring facade. */
export class NativeMaterial extends MaterialState {
    graph:NativeGraph|undefined=undefined;
    previousGraph:NativeGraph|undefined=undefined;
    effectiveGraph:NativeGraph|undefined=undefined;
    graphDiagnostics:NativeGraphDiagnostic[]=[];
}
const fallbackGraphs=new Map<number,Map<number,NativeGraph>>();
export function seedGraphFallbacks(token:number,materials:MaterialState[]) {
    const graphs=new Map<number,NativeGraph>();
    for(const material of materials)if(material instanceof NativeMaterial && material.effectiveGraph)graphs.set(material.aovId,material.effectiveGraph);
    fallbackGraphs.set(token,graphs);
}
export function releaseGraphFallbacks(token:number) {fallbackGraphs.delete(token);}
export function attachGraphFallbacks(token:number,materials:MaterialState[]) {
    const fallback=fallbackGraphs.get(token);
    for(const material of materials)if(material instanceof NativeMaterial) {material.previousGraph=fallback?.get(material.aovId);refreshNativeGraph(material);}
}
// Folded values follow the caller's complete slot table, including unused slots.
export function graphStructureKey(graph:GraphIR):string {return JSON.stringify([graph.version,graph.nodes,graph.inputs,graph.terminal,graph.parameters.length]);}
export function graphHasTerminal(graph:GraphIR,name:string):boolean {const id=graphTerminals.indexOf(name);for(let i=0;i<graph.terminal.length;i+=3)if(graph.terminal[i]===id)return true;return false;}
function located(material:NativeMaterial,graph:NativeGraph,code:string,message:string,node:number,port:number,terminal=false):NativeGraphDiagnostic {
    return {code,message,materialId:material.aovId,node:graph.authorIds[node]??(node>=0?String(node):''),port:port<0?'':(terminal?graphTerminals:graphPorts)[port]??''};
}
export function refreshNativeGraph(material:NativeMaterial) {
    const graph=material.graph;
    material.graphDiagnostics=[];material.effectiveGraph=undefined;
    if(!graph)return;
    const errors=validateGraphIR(graph.ir);
    material.graphDiagnostics=errors.map(d=>located(material,graph,d.code,d.message,d.node,d.port));
    if(!errors.length)for(let j=0;j<graph.ir.inputs.length;j+=5) {
        if(graph.ir.inputs[j+2]!==GraphSource.Parameter || graphTypes[graph.ir.inputs[j+1]]!=='filename')continue;
        const value=graph.ir.parameters[graph.ir.inputs[j+3]*4];
        if(value>=graph.textures.length) {
            let owner=-1;for(let n=0;n<graph.ir.nodes.length;n+=5)if(j/5>=graph.ir.nodes[n+3]&&j/5<graph.ir.nodes[n+3]+graph.ir.nodes[n+4]){owner=n/5;break;}
            material.graphDiagnostics.push(located(material,graph,'parameter-type','Image file refers to an unknown graph texture slot',owner,graph.ir.inputs[j]));
        }
    }
    const context=graphContextDiagnostics(graph.ir,material.unlit,material.emissionLuminance>0,material.alphaMode==='opaque',material.uvProjection!=='none',true);
    material.graphDiagnostics.push(...context.map(d=>located(material,graph,d.code,d.message,d.node,d.port,true)));
    if(!material.graphDiagnostics.length) {material.effectiveGraph=graph;material.previousGraph=undefined;return;}
    if(context.some(d=>d.code==='unsupported-emission-graph'||d.code==='unsupported-opacity-projection'))return;
    const previous=material.previousGraph;
    if(previous) {
        const errors=graphContextDiagnostics(previous.ir,material.unlit,material.emissionLuminance>0,material.alphaMode==='opaque',material.uvProjection!=='none',true);
        if(!errors.length)material.effectiveGraph=previous;
        else for(const d of errors)if(!material.graphDiagnostics.some(current=>current.code===d.code&&current.node===(previous.authorIds[d.node]??String(d.node))&&current.port===graphTerminals[d.port]))material.graphDiagnostics.push(located(material,previous,d.code,d.message,d.node,d.port,true));
    }
}
export function inheritNativeGraph(next:MaterialState,previous:MaterialState) {
    if(next instanceof NativeMaterial) {next.previousGraph=previous instanceof NativeMaterial?previous.effectiveGraph:undefined;refreshNativeGraph(next);}
}
function usesFrame(graph: GraphIR) {
    for (let i = 0; i < graph.nodes.length; i += 5) {
        const category = graphCategories[graph.nodes[i]];
        if (category === 'tangent' || category === 'bitangent' || category === 'normalmap' ||
            category === 'gltf_normalmap' || category === 'transformnormal') return true;
    }
    for (let i = 0; i < graph.inputs.length; i += 5) {
        if (graph.inputs[i + 2] !== GraphSource.Geometry) continue;
        const geometry = graphGeometry[graph.inputs[i + 3]];
        if (geometry === 'tangent' || geometry === 'bitangent') return true;
    }
    return false;
}

// Mirror the browser's feature selection. A parameter edit may turn a zero
// weight on, so specialize on terminal presence, never its current value.
export function nativeMaterialConstants(materials: MaterialState[], table: MaterialData, geometry: Geometry, bevel: number) {
    const constants = wgpuMaterialConstants(materials, table, geometry, bevel);
    for (const m of materials) {
        const graph = m instanceof NativeMaterial && m.effectiveGraph?.ir;
        if (!graph || !graph.terminal.length) continue;
        // A compatible graph edit can start reading the second UV set.
        constants.USE_UV1 = true;
        const normals = graphHasTerminal(graph, 'normal') || graphHasTerminal(graph, 'coatNormal');
        if (normals) constants.USE_COAT_NORMAL_FRAMES = true;
        if (normals || m.specularAnisotropy > 0 || m.coatAnisotropy > 0 ||
            graphHasTerminal(graph, 'specularAnisotropy') || graphHasTerminal(graph, 'coatAnisotropy') || usesFrame(graph)) {
            constants.USE_ANISOTROPY_DIRECTIONS = true;
            constants.USE_TANGENT = geometry.tangent != null;
        }
        if (nativeGraphOpacity(m)) constants.HAS_ALPHA = constants.HAS_ALPHA_MASK = constants.HAS_ALPHA_BLEND = true;
        if (graphHasTerminal(graph, 'transmissionWeight')) {
            constants.MATERIAL_CAPABILITIES = Number(constants.MATERIAL_CAPABILITIES) | MATERIAL_SHADER_CAPABILITIES.transmission;
        }
        if (graphHasTerminal(graph, 'coatWeight')) constants.HAS_COAT = true;
        if (graphHasTerminal(graph, 'fuzzWeight')) constants.HAS_FUZZ = true;
        if (graphHasTerminal(graph, 'thinFilmWeight')) constants.HAS_THIN_FILM = true;
    }
    return constants;
}
export function nativeGraphOpacity(material:MaterialState):boolean {return material instanceof NativeMaterial && !!material.effectiveGraph && (graphHasTerminal(material.effectiveGraph.ir,'opacity') || graphHasTerminal(material.effectiveGraph.ir,'shadowOpacity'));}
/** Browser-compatible caster exclusion for the graph terminals actually evaluated by native. */
export function nativeGraphAffectsCausticCaster(material:MaterialState):boolean {
    const graph=material instanceof NativeMaterial?material.effectiveGraph?.ir:undefined;
    if(!graph)return false;
    for(let i=0;i<graph.terminal.length;i+=3) {
        const name=graphTerminals[graph.terminal[i]];
        if(name!=='baseDiffuseRoughness'&&name!=='emissionColor'&&name!=='emissionLuminance')return true;
    }
    return false;
}
export function nativeGraphTextures(materials:MaterialState[]):TextureState[] {
    const textures:TextureState[]=[];
    for(const material of materials)if(material instanceof NativeMaterial)for(const texture of material.effectiveGraph?.textures??[])if(texture&&!textures.includes(texture))textures.push(texture);
    return textures;
}
export interface NativeGraphPlan {
    opaque: boolean;
    alpha: boolean;
    targetCapabilities?: number;
    volumeReplay: boolean;
    key:string;
    structures:GraphIR[];
    specialized:GraphIR[];
    programs:Map<string,GraphProgram>;
    deferred: boolean;
    interpreter?:ReturnType<typeof interpreterConfig> & {inlineFixed: boolean};
    diagnostics:NativeGraphDiagnostic[];
}
/** Stable program IDs also address the inline fallback and auxiliary queries. */
export function nativeGraphPlan(materials:MaterialState[], installed?:NativeGraphPlan):NativeGraphPlan {
    const graphs=new Map<string,GraphIR>(),diagnostics:NativeGraphDiagnostic[]=[];
    for(const material of materials)if(material instanceof NativeMaterial) {
        diagnostics.push(...material.graphDiagnostics);
        const graph=material.effectiveGraph?.ir;
        if(!graph?.terminal.length)continue;
        const key=graphStructureKey(graph);
        graphs.set(key,graph);
    }
    const keys=Array.from(graphs.keys()).sort(),structures=keys.map(key=>graphs.get(key)!);
    const key = keys.join('\n');
    if (installed && installed.key === key) {
        return {...installed, diagnostics, ...nativeGraphTransport(materials, installed.structures)};
    }
    const plan = fixedGraphPlan(structures, (graph, i) => ({key: keys[i], program: sceneGraphProgram(graph).program}));
    const inlineFixed = shouldInlineMaterialGraphs(structures);
    const interpreter = plan.interpreter && {...plan.interpreter, inlineFixed};
    return {key, structures, diagnostics, ...nativeGraphTransport(materials, structures),
        ...plan, interpreter, deferred: structures.length > 0 && !inlineFixed};
}

// Parameter-only changes keep the existing graph programs and structure IDs.
export function refreshNativeGraphTransport(plan: NativeGraphPlan | undefined, materials: MaterialState[]) {
    return plan && {...plan, ...nativeGraphTransport(materials, plan.structures)};
}
function nativeGraphTransport(materials: MaterialState[], structures: GraphIR[]) {
    // Native retains transmission support across edits. Re-evaluate the path
    // bound with the materials, independently of the cached pipeline.
    const alpha = materials.some(m => resolveMaterialAlphaMode(m) !== 'opaque') ||
        structures.some(g => graphHasTerminal(g, 'opacity'));
    const opaque = !alpha && materials.every(m => !materialUsesTransmission(m) && !m.subsurfaceWeight) &&
        !structures.some(g => graphHasTerminal(g, 'transmissionWeight'));
    const volumeReplay = alpha || materials.some(m => m.baseMetalness !== 0) ||
        structures.some(g => graphHasTerminal(g, 'baseMetalness'));
    // A solid index-matched boundary still needs delta MIS without any thin panes.
    const caps = MATERIAL_SHADER_CAPABILITIES;
    const targetCapabilities = opaque ? caps.metal : materials.some(m => m.thinWalled) ? undefined : caps.metal | caps.transmission;
    return {opaque, alpha, targetCapabilities, volumeReplay};
}
export function nativeEmissionProposal(material:MaterialState) {
    if(material.unlit || material.shadowCatcher || !(material instanceof NativeMaterial))return;
    const graph=material.effectiveGraph?.ir;
    if(graph && (graphHasTerminal(graph,'emissionColor') || graphHasTerminal(graph,'emissionLuminance') ||
        material.emissionLuminance>0 && (graphHasTerminal(graph,'coatColor') || graphHasTerminal(graph,'coatWeight'))))
        return graphEmissionProposal(material);
}
const fields=materialLayoutFields();
const emissionOffset=fields.find(f=>f.name==='emission')!.offset/4;
const alpha=fields.find(f=>f.name==='alphaMode')!.offset/4,padding=fields.find(f=>f.name==='_padding1')!.offset/4;
/** Browser-compatible parameter records; no graph returns the original allocation. */
export function packNativeGraphs(buffer:Float32Array,materials:MaterialState[],textures:TextureState[],caustics=false,plan=nativeGraphPlan(materials)):Float32Array {
    // Graph IDs disqualify panes. Pack flags only after assigning them.
    const data = plan.key ? packPrograms(buffer, materials, textures, caustics, plan) : buffer;
    return packPaneFlags(data, materials.length);
}
function packPrograms(buffer: Float32Array, materials: MaterialState[], textures: TextureState[], caustics: boolean, plan: NativeGraphPlan) {
    const keys=plan.specialized.map(graphStructureKey),chunks:(number[] | Float32Array)[]=[],interpreted:GraphBinding[]=[];
    for(let i=0;i<materials.length;i++) {
        const material=materials[i];
        if(!(material instanceof NativeMaterial)||!material.effectiveGraph?.ir.terminal.length)continue;
        const graph=material.effectiveGraph,ir={...graph.ir,parameters:graph.ir.parameters.slice()};
        for(let j=0;j<ir.inputs.length;j+=5) {
            if(ir.inputs[j+2]!==GraphSource.Parameter || graphTypes[ir.inputs[j+1]]!=='filename')continue;
            const slot=ir.inputs[j+3]*4,texture=graph.textures[ir.parameters[slot]];
            if(texture&&!textures.includes(texture))throw new Error('Graph texture is outside the retained material atlas');
            ir.parameters[slot]=texture?textures.indexOf(texture):-1;
        }
        const proposal=!caustics && nativeEmissionProposal(material);
        if(proposal)buffer.set(proposal,i*MATERIAL_FLOAT_COUNT+emissionOffset);
        if(nativeGraphOpacity(material)&&material.alphaMode==='auto'&&material.alphaCutoff<=0)buffer[i*MATERIAL_FLOAT_COUNT+alpha]=2;
        const key=graphStructureKey(ir);
        if(plan.programs.has(key))interpreted.push([i,key,chunks.length]);
        else buffer[i*MATERIAL_FLOAT_COUNT+padding]=keys.indexOf(key)+1;
        buffer[i*MATERIAL_FLOAT_COUNT+padding+1]=buffer.length/MATERIAL_FLOAT_COUNT+chunks.length;
        if(caustics&&nativeGraphAffectsCausticCaster(material))buffer[i*MATERIAL_FLOAT_COUNT+padding+1]+=0.5;
        chunks.push(material.emissionColor.slice(),[material.emissionLuminance]);
        for(let j=0;j<ir.parameters.length;j+=4)chunks.push(ir.parameters.slice(j,j+4));
        for (const value of foldGraphNodes(ir)) if (value.length) chunks.push(value);
    }
    return packGraphBuffer(buffer,chunks,plan.programs,interpreted,padding);
}
export function decodeNativeGraph(u:Uint32Array,f:Float32Array,at:number,textures:TextureState[]):NativeGraph|undefined {
    if(!at)return undefined;
    const read=(count:number,offset:number,stride:number)=>{
        const n=u[at+count]*stride,start=u[at+offset];
        if(start>u.length||n>u.length-start||n&&start<32)throw new Error('Graph span is out of bounds');
        return Array.from(u.subarray(start,start+n));
    };
    if(at+G.WORDS>u.length)throw new Error('Graph header is out of bounds');
    read(G.PARAMETER_COUNT,G.PARAMETERS,4);
    const parameters=Array.from(f.subarray(u[at+G.PARAMETERS],u[at+G.PARAMETERS]+u[at+G.PARAMETER_COUNT]*4));
    const ir:GraphIR={version:u[at+G.VERSION],nodes:read(G.NODE_COUNT,G.NODES,5),inputs:read(G.INPUT_COUNT,G.INPUTS,5),terminal:read(G.TERMINAL_COUNT,G.TERMINALS,3),parameters};
    const ids:string[]=[];const base=u[at+G.AUTHOR_IDS];
    if(base)for(let i=0;i<u[at+G.NODE_COUNT];i++) {
        if(base+i*2+2>u.length)throw new Error('Graph author table is out of bounds');
        const offset=u[base+i*2],length=u[base+i*2+1];
        if(offset*4+length>u.byteLength)throw new Error('Graph author text is out of bounds');
        ids.push(new TextDecoder().decode(new Uint8Array(u.buffer,u.byteOffset+offset*4,length)));
    }
    return {ir,textures:read(G.TEXTURE_COUNT,G.TEXTURES,1).map(id=>id===0xffffffff?undefined:textures[id]),authorIds:ids};
}
function signature(material:MaterialState):string {return material instanceof NativeMaterial&&material.graph?JSON.stringify([material.graph.ir,material.graph.authorIds]):'';}
export class NativeMaterialSnapshot extends BaseSnapshot {graphSignature='';graphTextures:(TextureState|undefined)[]=[];}
export function captureNativeMaterial(material:MaterialState,snapshot:NativeMaterialSnapshot):NativeMaterialSnapshot {
    captureBase(material,snapshot);snapshot.graphSignature=signature(material);snapshot.graphTextures=material instanceof NativeMaterial?material.graph?.textures.slice()??[]:[];return snapshot;
}
export function nativeMaterialMatches(material:MaterialState,snapshot:NativeMaterialSnapshot):boolean {
    if(!matchesBase(material,snapshot)||signature(material)!==snapshot.graphSignature)return false;
    const textures=material instanceof NativeMaterial?material.graph?.textures??[]:[];
    return textures.length===snapshot.graphTextures.length&&textures.every((t,i)=>t===snapshot.graphTextures[i]);
}
export function syncNativeMaterial(target:MaterialState,source:MaterialState) {
    syncBase(target,source);
    if(target instanceof NativeMaterial) {
        target.graph=source instanceof NativeMaterial?source.graph:undefined;
        target.previousGraph=source instanceof NativeMaterial?source.previousGraph:undefined;
        target.effectiveGraph=source instanceof NativeMaterial?source.effectiveGraph:undefined;
        target.graphDiagnostics=source instanceof NativeMaterial?source.graphDiagnostics:[];
    }
}

export function swapNativeGraphTextures(material:MaterialState,swaps:Map<TextureState,TextureState>) {
    if(!(material instanceof NativeMaterial))return;
    const swap=(graph:NativeGraph|undefined):NativeGraph|undefined=>graph?{...graph,textures:graph.textures.map(t=>t?(swaps.get(t)??t):undefined)}:undefined;
    material.graph=swap(material.graph);material.previousGraph=swap(material.previousGraph);material.effectiveGraph=swap(material.effectiveGraph);
}
