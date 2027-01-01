import {describe,it,expect} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import MaterialGraph from '../../src/scene/MaterialGraph.js';
import {normalizeGraph} from '../../src/renderer/materialGraph/normalize.js';
import {flattenGraph} from '../../src/renderer/materialGraph/flatten.js';
import {materialGraphShaderIR} from '../../src/renderer/materialGraph/specialize.js';
import {terminalTypes} from '../../src/renderer/materialGraph/nodes.js';
import {rayTrace,gpu} from './shaderSourceFormattingFixture';

// WGSL value layouts are compiler inputs, not Metal register counts. A change
// requires the GPU benchmark described in the linked contributor note.
const layouts={
    plain:{OpenPbrResolvedMaterial:[41,272,2],OpenPbrPreparedBsdf:[22,528,0],Ray:[4,32,0],SurfaceInteraction:[23,192,2],Path:[11,96,6]},
    frames:{OpenPbrResolvedMaterial:[51,400,4],OpenPbrPreparedBsdf:[25,736,1],Ray:[4,32,0],SurfaceInteraction:[28,272,2],Path:[11,96,6]}
};
const graph=flattenGraph(normalizeGraph(new MaterialGraph({nodes:[
    {id:'uv',category:'texcoord',type:'vector2'},
    {id:'color',category:'convert',type:'color3',inputs:{in:{type:'vector2',connection:{node:'uv'}}}}
],terminal:{baseColor:{node:'color'}}})));

// webgpu-utils 1.11 reports zero-sized bools because they are not host-shareable.
// For value-layout reflection only, use u32's identical WGSL size/alignment (4/4):
// https://gpuweb.github.io/gpuweb/wgsl/#alignment-and-size . Keep the real types
// in a separate reflection so changing bool/u32 still fails the contract.
function valueDefinitions(source:string) {
    return makeShaderDataDefinitions(source.replace(/struct\s+\w+\s*\{[^}]*\}/g,block=>block.replace(/\bbool\b/g,'u32')));
}
describe('megakernel value-layout contracts',()=>{
    for (const indexed of [false,true]) it(`keeps the complete graph result layout (indexed=${indexed})`,()=>{
        gpu();
        const hooks=materialGraphShaderIR([],true,{terminals:Object.keys(terminalTypes),operandLoop:true,indexedResults:indexed,geometryRegisters:indexed},true);
        const declaration=hooks.graph!.declarations.match(/struct MXResult\s*\{[^}]*\}/)![0];
        const result=makeShaderDataDefinitions(declaration).structs.MXResult;
        expect([Object.keys(result.fields).length,result.size]).toEqual(indexed?[1,464]:[29,224]);
    });
    for (const frames of [false,true]) it(`fits fog flags in existing padding (frames=${frames})`,()=>{
        gpu();
        const source=rayTrace({hasVolumes:true,hasDisplacement:false,hasAnisotropyDirections:frames,hasCoatNormals:frames});
        const defs=valueDefinitions(source).structs;
        const original=makeShaderDataDefinitions(source).structs;
        for(const name of ['SurfaceInteraction','Path'] as const) {
            const [members,size,bools]=(frames?layouts.frames:layouts.plain)[name];
            const fields=Object.values(original[name].fields);
            expect([fields.length,defs[name].size,fields.filter(f=>'type' in f.type&&f.type.type==='bool').length]).toEqual([members+1,size,bools+1]);
        }
        expect(defs.VolumeRecord.size).toBe(96);
        expect(defs.RayTraceUniform.fields.volumeCount.offset).toBe(320);
        expect(defs.RayTraceUniform.fields.volumeRecords.offset).toBe(336);
        expect(defs.RayTraceUniform.size).toBe(1104);
    });
    for (const frames of [false,true]) it(`fits the third compact hit weight in padding (frames=${frames})`,()=>{
        gpu();
        const materialHooks=materialGraphShaderIR([graph],frames,undefined,false,true,[],{
            volume:false,coatFrames:frames,compactHit:true
        });
        const source=rayTrace({hasDisplacement:false,hasAnisotropyDirections:frames,hasCoatNormals:frames,materialHooks});
        const si=valueDefinitions(source).structs.SurfaceInteraction;
        const [members,size]=(frames?layouts.frames:layouts.plain).SurfaceInteraction;
        expect([Object.keys(si.fields).length,si.size]).toEqual([members+1,size]);
        expect(si.fields.barycentricZ.offset).toBe(si.fields.mediumType.offset+4);
    });
    it('retains the unoffset scattering vertex for spatial light MIS',()=>{
        gpu();
        const defs=valueDefinitions(rayTrace({hasDisplacement:false,lightTree:true})).structs;
        expect([Object.keys(defs.Path.fields).length,defs.Path.size]).toEqual([12,112]);
    });
    it('retains only a compact pair for eligible RGB guide kernels',()=>{
        gpu();
        const options={hasDisplacement:false,transmissionDenoisingGuides:true};
        const size=(overrides:object)=>valueDefinitions(rayTrace({...options,...overrides})).structs.RayTraceAuxiliary.size;
        const original=size({});
        const paired={pairedTransmissionGuides:true};
        expect(size(paired)).toBe(original+32);
        expect(size({...paired,spectral:true})).toBe(original);
        expect(size({...paired,hasVolumes:true})).toBe(original);
        expect(size({...paired,materialCapabilities:0})).toBe(original);
    });
    it('accounts for boolean size and alignment in nested value types',()=>{
        gpu();const structs=valueDefinitions('struct Flag { value:bool, }; struct Mixed { flag:Flag, normal:vec3f, };').structs;
        expect(structs.Flag.size).toBe(4);expect(structs.Mixed.fields.normal.offset).toBe(16);expect(structs.Mixed.size).toBe(32);
    });
    for(const frames of [false,true])for(const sceneAlpha of [false,true])for(const compactVertices of [false,true])for(const specialized of [false,true]) {
        it(`keeps value layouts (frames=${frames}, alpha=${sceneAlpha}, compact=${compactVertices}, graph=${specialized})`,()=>{
            gpu();
            const generated=rayTrace({hasDisplacement:false,hasAnisotropyDirections:frames,hasCoatNormals:frames,hasAlpha:true,hasSceneAlpha:sceneAlpha,compactVertices,materialHooks:specialized?materialGraphShaderIR([graph],frames):{}});
            const original=makeShaderDataDefinitions(generated),definitions=valueDefinitions(generated);
            for(const [name,expected] of Object.entries(frames?layouts.frames:layouts.plain)) {
                const struct=definitions.structs[name];
                const bools=Object.values(original.structs[name].fields).filter(field=>'type' in field.type&&field.type.type==='bool').length;
                const contract=expected.slice();if(!sceneAlpha&&name==='OpenPbrResolvedMaterial')contract[0]--;if(specialized&&frames&&name==='OpenPbrResolvedMaterial')contract[2]--;
                expect([Object.keys(struct.fields).length,struct.size,bools],`${name}: review docs/technical/megakernel-value-layouts.md and run the GPU benchmark before changing this contract`).toEqual(contract);
            }
        });
    }
});
