import OpenPBRMaterial from '../../scene/OpenPBRMaterial.js';
import type Texture from '../../scene/Texture.js';
import type {BufferData} from '../materialBufferData.js';
import {packMaterialBuffer, MATERIAL_FLOAT_COUNT} from '../materialLayout.js';
import {MATERIAL_TEXTURE_NAMES, MATERIAL_TEXTURE_SLOTS} from '../materialTextureSlots.js';
import type {GraphState} from './lazy.js';

export function includeGraphTextures(materials: OpenPBRMaterial[], graphs?: GraphState) {
    const textures = graphs?.textures();
    if (!textures?.length) return materials;
    const ordinary = new Set(materials.flatMap(m => MATERIAL_TEXTURE_NAMES.flatMap(name => m[name] ? [m[name]!] : [])));
    const extra = textures.filter(t => !ordinary.has(t));
    return extra.length ? [...materials, ...extra.map(map => new OpenPBRMaterial({map}))] : materials;
}

export function retainSlotDefines(defines: Record<string, number>, materials: readonly OpenPBRMaterial[]) {
    for (const {define, property} of MATERIAL_TEXTURE_SLOTS) {
        if (define && !defines[define] && materials.some(m => m[property])) defines[define] = 1;
    }
}

export function packTable(data: BufferData, count: number, textures: readonly Texture[], graphs?: GraphState, retainedSlots = false) {
    // A table built with slot overrides needs fresh rows even after a shader switch.
    if (graphs && retainedSlots) return graphs.pack(undefined, textures);
    const packed = packMaterialBuffer(data);
    const length = count * MATERIAL_FLOAT_COUNT;
    const base = packed.length > length ? packed.slice(0, length) : packed;
    return graphs?.pack(base, textures) ?? base;
}
