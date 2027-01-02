import OpenPBRMaterial from '../../scene/OpenPBRMaterial.js';
import type Texture from '../../scene/Texture.js';
import type {BufferData} from '../materialBufferData.js';
import {packMaterialBuffer, MATERIAL_FLOAT_COUNT} from '../materialLayout.js';
import {MATERIAL_TEXTURE_NAMES, MATERIAL_TEXTURE_SLOTS} from '../materialTextureSlots.js';
import {repackMaterialParams} from '../materialParams.js';
import type {GraphState} from './lazy.js';

export function materialTextures(materials: OpenPBRMaterial[]) {
  return materials.flatMap(m => MATERIAL_TEXTURE_NAMES.flatMap(name => m[name] ? [m[name]!] : []));
}

/** Both WebGPU texture layouts stage the same graph changes and material rows. */
export abstract class MaterialGraphTable {
  abstract readonly bufferData: BufferData;
  abstract readonly textures: Texture[];
  protected abstract readonly lightIndices: number[];
  protected abstract readonly displacementMaps: Texture[];
  materials: OpenPBRMaterial[];
  private readonly retained: OpenPBRMaterial[];

  constructor(materials: OpenPBRMaterial[], private readonly graphs?: GraphState, private readonly slots = graphs) {
    this.materials = this.request(materials);
    this.retained = slots?.slotCapabilities() ?? [];
  }

  private request(materials: OpenPBRMaterial[]) {
    const state = this.slots;
    if (!state) return materials;
    state.request(materials);
    if (!this.graphs) state.install(state.requested, state.revision);
    return state.renderMaterials(materials);
  }

  protected packedMaterials() {
    const textures = this.graphs?.textures();
    if (!textures?.length) return this.materials;
    const ordinary = new Set(materialTextures(this.materials));
    const extra = textures.filter(t => !ordinary.has(t));
    return extra.length ? [...this.materials, ...extra.map(map => new OpenPBRMaterial({map}))] : this.materials;
  }

  get capabilityMaterials() {
    return this.slots?.capabilityMaterials(this.retained) ?? this.materials;
  }

  protected retainSlotDefines(defines: Record<string, number>) {
    const materials = this.capabilityMaterials;
    for (const {define, property} of MATERIAL_TEXTURE_SLOTS) {
      if (define && !defines[define] && materials.some(m => m[property])) defines[define] = 1;
    }
  }

  repackParams(materials: OpenPBRMaterial[]) {
    this.materials = this.request(materials);
    repackMaterialParams(this.bufferData, this.materials);
  }

  getDisplacementMaps() { return this.displacementMaps; }
  getLightTexturesIndices() { return this.lightIndices; }

  getBufferArray() {
    // A table built with slot overrides needs fresh rows even after a shader switch.
    if (this.graphs && this.retained.length) return this.graphs.pack(undefined, this.textures);
    const packed = packMaterialBuffer(this.bufferData);
    const length = this.materials.length * MATERIAL_FLOAT_COUNT;
    const base = packed.length > length ? packed.slice(0, length) : packed;
    return this.graphs?.pack(base, this.textures) ?? base;
  }
}
