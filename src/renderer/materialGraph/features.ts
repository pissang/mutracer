import {LIGHT_SHADER_CAPABILITIES, MATERIAL_SHADER_CAPABILITIES} from '../shaderCapabilities.js';
import type Geometry from '../../scene/Geometry.js';
import type OpenPBRMaterial from '../../scene/OpenPBRMaterial.js';
import type {NormalizedGraph} from './normalize.js';
import type {GraphPlan} from './plan.js';

export function graphAffectsEmission(material: OpenPBRMaterial, graph: NormalizedGraph) {
    const ports = graph.terminal;
    return !material.unlit && !material.shadowCatcher && (
        'emissionColor' in ports || 'emissionLuminance' in ports ||
        material.emissionLuminance > 0 && ('coatWeight' in ports || 'coatColor' in ports)
    );
}

/** Graph parameters can change without a new structure. Select capabilities
 * from reachable terminals/context, never from a parameter's current value. */
export function materialGraphConstants(constants:Record<string,boolean|number>,plan:GraphPlan,geometry?:Geometry) {
    const result={...constants};
    if(!plan.key)return result;
    // The universal shader covers edits independently of the current program set.
    const structures=plan.shape?.universal ? [] : plan.structures;
    const terminal=(...names:string[])=>structures.some(g=>names.some(name=>name in g.terminal));
    const someMaterial = (matches: (material: OpenPBRMaterial, graph: NormalizedGraph) => boolean) => {
        for (const [material, graph] of plan.byMaterial ?? []) if (matches(material, graph)) return true;
        return false;
    };
    const frames=terminal('normal','coatNormal','specularAnisotropy','coatAnisotropy') ||
        structures.some(g=>g.nodes.some(n=>['tangent','bitangent'].includes(n.category)||Object.values(n.inputs).some(i=>i.geometry==='tangent'||i.geometry==='bitangent'))) ||
        someMaterial(m => m.specularAnisotropy > 0 || m.coatAnisotropy > 0);
    if(frames){
        result.USE_ANISOTROPY_DIRECTIONS=true;
        result.USE_TANGENT=Boolean(constants.HAS_VERTEX_TANGENT ?? (geometry?.tangent!=null));
    }
    if(terminal('normal','coatNormal') || plan.shape?.interpreter?.terminals.includes('coatNormal'))result.USE_COAT_NORMAL_FRAMES=true;
    // A program can acquire a texcoord node without changing the trace
    // shader. Keep both UV sets available across those edits, including
    // when a separate material pass consumes the UVs from the hit record.
    // Compact WebGPU geometry has no UV metadata on its layout facade; the
    // packed UV1 offset aliases UV0 when a mesh has no secondary coordinates.
    if(plan.shape?.interpreter || structures.some(g=>g.nodes.some(n=>n.category==='texcoord')))result.USE_UV1=true;
    // Installing a coat graph on a luminous material updates the light
    // proposal. Compile for that distribution before the first submission.
    const coatEmitter = terminal('coatWeight', 'coatColor') && someMaterial(graphAffectsEmission);
    if(terminal('emissionColor','emissionLuminance') || coatEmitter)result.LIGHT_CAPABILITIES=Number(result.LIGHT_CAPABILITIES ?? 0)|LIGHT_SHADER_CAPABILITIES.emissive;
    if(terminal('opacity','shadowOpacity')){result.HAS_ALPHA=true;result.HAS_ALPHA_MASK=true;result.HAS_ALPHA_BLEND=true;}
    if(terminal('coatWeight'))result.HAS_COAT=true;
    if(terminal('fuzzWeight'))result.HAS_FUZZ=true;
    if(terminal('thinFilmWeight'))result.HAS_THIN_FILM=true;
    result.MATERIAL_CAPABILITIES=Number(result.MATERIAL_CAPABILITIES) |
        (terminal('transmissionWeight') ? MATERIAL_SHADER_CAPABILITIES.transmission : 0) |
        (terminal('baseMetalness') ? MATERIAL_SHADER_CAPABILITIES.metal : 0);
    return result;
}
