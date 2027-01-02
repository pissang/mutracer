import { isProceduralSkyImage } from '../scene/skyParameters.js';
import {slotTextureSources} from './materialGraph/slotSources.js';
import MaterialData from './MaterialData.js';
import {MaterialGraphTable, materialTextures} from './materialGraph/table.js';
import type { MaterialTableOptions, TextureAtlasStats, TextureAtlasPlan, AtlasPlacement } from './textureAtlas.js';
import { writeAtlasPixel, writeRawAtlasPlacement } from './textureAtlasPixels.js';
import { float16Bits } from './float16.js';
import {createCanvas} from '../util/canvas.js';
// Portions adapted from ray-tracing-renderer@0.10.15
// (https://github.com/hoverinc/ray-tracing-renderer).
// Copyright (c) 2019 HOVER, MIT license; see LICENSES/RayTracingRenderer-MIT.txt.

import {TextureAtlasData, textureColorLinear, textureFloatStorage, type TexturePixelSource} from './textureData.js';
import type OpenPBRMaterial from '../scene/OpenPBRMaterial.js';
import {createMaterialGraphState, type GraphState} from './materialGraph/lazy.js';
import { isTextureDataSource } from '../scene/Texture.js';
import type Texture from '../scene/Texture.js';
import type { SceneLight } from '../scene/Scene.js';

export { DEFAULT_MAX_TEXTURE_ARRAY_BYTES } from './textureAtlas.js';
export type { MaterialTableOptions, TextureAtlasStats } from './textureAtlas.js';
export { materialUsesMedium } from './materialParams.js';
export { uvProjectionConstants } from './materialConstants.js';

function createDataAtlasPage(
  width: number,
  height: number,
  page: TextureAtlasPlan['pages'][number],
  textures: Texture[],
  floatStorage: boolean
): TexturePixelSource {
  const data = floatStorage ? new Uint16Array(width * height * 4) : new Uint8Array(width * height * 4);
  // Retain the same Canvas composition for DOM layers, including straight-alpha
  // readback. Raw sources never pass through Canvas or its color conversion.
  const domPlacements = page.placements.filter(p => !isTextureDataSource(textures[p.index].image));
  if (domPlacements.length) {
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!context) throw new Error('Unable to create a canvas for the texture atlas.');
    for (const placement of domPlacements) drawAtlasImage(context, placement, textures[placement.index]);
    const pixels = context.getImageData(0, 0, width, height).data;
    for (let i = 0; i < pixels.length; i++) writeAtlasPixel(data, i, floatStorage ? float16Bits(pixels[i] / 255) : pixels[i]);
  }
  for (const placement of page.placements) {
    const texture = textures[placement.index];
    const source = texture.image;
    if (!isTextureDataSource(source)) continue;
    writeRawAtlasPlacement(data, width, placement, {image: source, flipY: texture.flipY}, floatStorage);
  }
  return { data, width, height };
}

function drawAtlasImage(
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  placement: AtlasPlacement,
  texture: Texture
) {
  if (texture.flipY) {
    context.save();
    context.translate(placement.x, placement.y + placement.height);
    context.scale(1, -1);
    context.drawImage(texture.image as CanvasImageSource, 0, 0, placement.width, placement.height);
    context.restore();
  } else {
    context.drawImage(texture.image as CanvasImageSource, placement.x, placement.y, placement.width, placement.height);
  }
}

function makeTextureArray(textures: Texture[], plan: TextureAtlasPlan) {
  const dataBacked = textures.some(texture => isTextureDataSource(texture.image));
  const atlasWidth = plan.width, atlasHeight = plan.height, floatStorage = plan.floatStorage;
  const pages = plan.pages.map((page) => {
    if (dataBacked) {
      return createDataAtlasPage(atlasWidth, atlasHeight, page, textures, floatStorage);
    }
    const canvas = createCanvas(atlasWidth, atlasHeight);
    const context = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!context) {
      throw new Error('Unable to create a canvas for the texture atlas.');
    }
    for (const placement of page.placements) drawAtlasImage(context, placement, textures[placement.index]);
    return canvas;
  });

  if (plan.stats.scale < 0.999) console.warn(`Texture atlas downscaled to ${(plan.stats.scale * 100).toFixed(1)}% to fit the GPU budget.`);
  return new TextureAtlasData({
    width: atlasWidth,
    height: atlasHeight,
    format: floatStorage ? 'rgba16float' : 'rgba8unorm',
    source: pages
  });
}

export type { BufferData } from './materialBufferData.js';

export default class MaterialTable extends MaterialGraphTable {
  readonly texture: TextureAtlasData;
  readonly textureAtlasStats: TextureAtlasStats;
  readonly textures: Texture[];
  readonly defines;
  readonly bufferData;
  protected readonly displacementMaps: Texture[];
  protected readonly lightIndices: number[];

  constructor(materials: OpenPBRMaterial[], lights: SceneLight[], options: MaterialTableOptions = {}, graphs?: GraphState) {
    const packStart = performance.now();
    super(materials, graphs, graphs ?? createMaterialGraphState());
    const packed = this.packedMaterials();
    const textureSource = slotTextureSources(materialTextures(packed));
    const data = new MaterialData(packed, lights.map(light => light.type === 'RectLight' ? light.texture : undefined),
      textureColorLinear, {...options, textureSource}, textureFloatStorage);
    if (data.textures.some(texture => isProceduralSkyImage(texture.image))) throw new Error('ProceduralSky is only supported as an environment or background.');
    this.textures = data.textures as Texture[];
    this.texture = makeTextureArray(this.textures, data.atlas);
    this.textureAtlasStats = {...data.atlas.stats, packTimeMs: performance.now() - packStart};
    this.bufferData = data.bufferData;
    this.defines = data.defines;
    this.retainSlotDefines(this.defines);
    this.displacementMaps = data.displacementMaps as Texture[];
    this.lightIndices = data.lightTexturesIndices;
  }
}
