import type TextureState from '../scene/TextureState.js';
import {isTextureDataSource} from '../scene/Texture.js';

export function textureFloatStorage(texture: TextureState) {
  const source = texture.image;
  return isTextureDataSource(source) && !(source.data instanceof Uint8Array) && !(source.data instanceof Uint8ClampedArray);
}
export function textureColorLinear(texture: TextureState) {
  return Number(texture.colorSpace ? texture.colorSpace === 'linear' : textureFloatStorage(texture));
}

export interface TexturePixelSource {
  data: Float32Array | Int32Array | Uint8Array | Uint8ClampedArray | Uint16Array;
  width: number;
  height: number;
}

export class TextureAtlasData {
  readonly width: number;
  readonly height: number;
  readonly source: (TexturePixelSource | HTMLCanvasElement | OffscreenCanvas)[];
  readonly format: 'rgba8unorm' | 'rgba16float';
  constructor(options: {
    width: number;
    height: number;
    source: TextureAtlasData['source'];
    format?: TextureAtlasData['format'];
  }) {
    this.width = options.width;
    this.height = options.height;
    this.source = options.source;
    this.format = options.format ?? 'rgba8unorm';
  }
}
