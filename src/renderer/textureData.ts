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
