import type Render from '../Render.js';
import type {TemporalPixelKind} from './frame.js';
import type {OutputCrop} from '../renderer/rasterWindow.js';

/** A borrowed, GPU-resident interactive frame. Present or export it before another render or denoise call. */
export class InteractiveTemporalFrame {
  /** Consecutive denoise index, starting at zero. */
  readonly index: number;
  /** Reconstructed frame width in pixels. */
  readonly width: number;
  /** Reconstructed frame height in pixels. */
  readonly height: number;
  /** Interactive frames use the current display exposure, so no frame exposure offset is stored. */
  readonly exposureEV?: number;
  /** @internal */ readonly _temporalFrame = true;
  private valid = true;

  /** @internal */
  constructor(private readonly render: Render, private readonly texture: GPUTexture, private readonly sequence: number,
    index: number, extent: {width: number; height: number}) {
    this.index = index;
    this.width = extent.width;
    this.height = extent.height;
  }

  /** Reads linear RGBA32F radiance and coverage, default 'denoised'. 'accumulated' reads the unfiltered input at its tracing resolution. */
  async readPixels(kind: TemporalPixelKind = 'denoised') {
    this.assertValid();
    if (kind === 'accumulated') return this.render.readPixels('hdr');
    if (kind !== 'denoised') throw new Error(`Unknown temporal pixel kind ${kind}.`);
    const device = this.render.engine.device!, {width, height, texture} = this;
    const bytesPerRow = Math.ceil(width * 16 / 256) * 256;
    const staging = device.createBuffer({size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    try {
      const encoder = device.createCommandEncoder({label: 'Interactive temporal readback'});
      encoder.copyTextureToBuffer({texture, origin: {x: Math.floor((texture.width - width) / 2), y: Math.floor((texture.height - height) / 2)}},
        {buffer: staging, bytesPerRow}, {width, height});
      device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const mapped = new Float32Array(staging.getMappedRange());
      const data = new Float32Array(width * height * 4);
      for (let y = 0; y < height; y++) data.set(mapped.subarray(y * bytesPerRow / 4, y * bytesPerRow / 4 + width * 4), y * width * 4);
      return {width, height, data};
    } finally { staging.destroy(); }
  }

  /** @internal */ _withPresentation<T>(callback: (render: Render, crop?: OutputCrop) => T): T {
    this.assertValid();
    // Apply current grading/exposure before installing the scene-linear reconstruction.
    this.render.engine.display._configure(this.render);
    this.render._output!.setReconstructedHDR!(this.texture);
    return callback(this.render, {width: this.width, height: this.height});
  }

  /** @internal */ _release() {
    if (!this.valid) return;
    this.valid = false;
    const metadata = this.render._temporalMetadata;
    if (metadata.camera && metadata.frameSequence === this.sequence) this.render._output?.invalidateDenoisedOutput();
  }

  private assertValid() {
    const metadata = this.render._temporalMetadata;
    if (!this.valid || metadata.frameSequence !== this.sequence || !metadata.camera) {
      throw new Error('This interactive temporal frame is no longer borrowed.');
    }
  }
}
