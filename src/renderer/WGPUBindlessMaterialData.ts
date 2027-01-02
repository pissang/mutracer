import type OpenPBRMaterial from '../scene/OpenPBRMaterial.js';
import type {SceneLight} from '../scene/Scene.js';
import type Texture from '../scene/Texture.js';
import {isUdimTexture} from '../scene/UdimTexture.js';
import {MATERIAL_TEXTURE_NAMES, MATERIAL_TEXTURE_SLOTS} from './materialTextureSlots.js';
import {mergeTexturesFromMaterials} from './materialTextures.js';
import {createMaterialBufferData} from './materialParams.js';
import {MaterialGraphTable} from './materialGraph/table.js';
import type {GraphState} from './materialGraph/lazy.js';

// Browser adapter intentionally keeps the shared/native MaterialData entry intact.
export class WGPUBindlessMaterialData extends MaterialGraphTable {
  readonly bufferData;
  readonly textures: Texture[];
  readonly defines: Record<string, number>;
  protected readonly lightIndices: number[] = [];
  protected readonly displacementMaps: Texture[];
  constructor(materials: OpenPBRMaterial[], lights: SceneLight[], graphs?: GraphState) {
    super(materials, graphs);
    materials = this.packedMaterials();
    const maps = mergeTexturesFromMaterials(materials, MATERIAL_TEXTURE_NAMES);
    this.textures = maps.textures;
    this.displacementMaps = maps.indices.displacementMap.map(index => maps.textures[index]).filter(Boolean);
    for (const light of lights) {
      const texture = light.type === 'RectLight' ? light.texture : undefined;
      this.lightIndices.push(texture ? this.textures.length : -1);
      if (texture) this.textures.push(texture);
    }
    this.bufferData = createMaterialBufferData(materials);
    this.defines = {NUM_MAPS: this.textures.length, NUM_UDIM_MAPS: this.textures.filter(t => isUdimTexture(t)).length};
    for (const slot of MATERIAL_TEXTURE_SLOTS) {
      this.bufferData[slot.index] = maps.indices[slot.property];
      if (slot.define) this.defines[slot.define] = maps.indices[slot.property].filter(index => index >= 0).length;
    }
    this.retainSlotDefines(this.defines);
    this.bufferData.normalMapIndex = this.bufferData.normalMapIndex.map((index,i) => index >= 0 && materials[i].normalMap?.normalMapFrame === 'materialx' ? index + 0.5 : index);
    this.bufferData.mapUvChannel = this.textures.map(t => t.uvChannel);
  }
}
