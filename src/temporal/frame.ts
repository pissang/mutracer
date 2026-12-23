import type Render from '../Render.js';
import type {TemporalFrameSource} from './presentation.js';

export type TemporalPixelKind = 'denoised' | 'accumulated';

/** A replay target owns its resolved accumulation even when another render draws. */
export const interactiveReplayInputs = new WeakMap<Render, GPUBuffer>();

/**
 * A borrowed finished frame. A frame from `drain()` or `flush()` remains valid until its iterator advances; a frame
 * from `denoise()` remains valid until the next `denoise()`, `push()`, `flush()` or `dispose()` call.
 */
export class TemporalFrame {
  /** Push index within this denoiser, starting at zero. */
  readonly index!: number;
  /** Frame width in pixels. */
  readonly width!: number;
  /** Frame height in pixels. */
  readonly height!: number;
  /** Automatic exposure offset in stops for a metered temporal frame. */
  readonly exposureEV?: number;
  /** @internal */ readonly _temporalFrame = true;
  private buffers!: Record<TemporalPixelKind, GPUBuffer>;
  private source!: TemporalFrameSource;
  private displayLinear!: boolean;
  private encodedCodes!: boolean;
  private temporalCoverage!: boolean;
  private device!: GPUDevice;
  private presentation!: Render;
  private storageWidth!: number;
  private storageHeight!: number;
  private valid = true;

  /** @internal */
  constructor(device: GPUDevice, presentation: Render, index: number, storageWidth: number, storageHeight: number,
    buffers: Record<TemporalPixelKind, GPUBuffer>, source: TemporalFrameSource, displayLinear: boolean, encodedCodes: boolean, temporalCoverage = false, exposureEV?:number) {
    Object.assign(this, {exposureEV, device, presentation, index, width: presentation.width, height: presentation.height,
      storageWidth, storageHeight, buffers, source, displayLinear, encodedCodes, temporalCoverage});
  }

  /** Reads RGBA float32 pixels. Default `'denoised'`. */
  async readPixels(kind: TemporalPixelKind = 'denoised') {
    if (!this.valid) throw new Error('This temporal frame is no longer borrowed.');
    if (kind !== 'denoised' && kind !== 'accumulated') throw new Error(`Unknown temporal pixel kind ${kind}.`);
    const bytes = this.storageWidth * this.storageHeight * 16;
    const staging = this.device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    try {
      const encoder = this.device.createCommandEncoder({label: 'Temporal frame readback'});
      encoder.copyBufferToBuffer(this.buffers[kind], 0, staging, 0, bytes);
      this.device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const data = new Float32Array(staging.getMappedRange().slice(0));
      if (kind === 'denoised' && this.encodedCodes) {
        for (let i = 0; i < data.length; i += 4) {
          for (let channel = 0; channel < 3; channel++) {
            const code = data[i + channel] / 255;
            const encoded = Math.abs(code);
            data[i + channel] = encoded <= 0.04045 ? code / 12.92 : Math.sign(code) * ((encoded + 0.055) / 1.055) ** 2.4;
          }
          data[i + 3] /= 255;
        }
      }
      return this.presentation._cropOutput({width: this.storageWidth, height: this.storageHeight, data});
    } finally { staging.destroy(); }
  }

  /** @internal */ _buffer(kind: TemporalPixelKind) {
    if (!this.valid) throw new Error('This temporal frame is no longer borrowed.');
    return this.buffers[kind];
  }
  /** @internal */ _withPresentation<T>(callback: (render: Render) => T): T {
    if (!this.valid) throw new Error('This temporal frame is no longer borrowed.');
    // Captured buffers include padding even when the exported image is cropped.
    const display = this.presentation.engine.display;
    if (this.exposureEV!==undefined && display.autoExposure) display._frameExposure(this.exposureEV);
    const changed = JSON.stringify(display._snapshotSettings()) !== JSON.stringify(this.source.settings);
    const reuse = !changed && !!this.source.retained && interactiveReplayInputs.get(this.presentation) === this.source.retained;
    let baseline: GPUBuffer | undefined;
    if (!reuse) {
      interactiveReplayInputs.delete(this.presentation);
      const composed = display._withSettings(this.source.settings, () =>
        this.presentation._composeExternalDenoiseInput({width: this.storageWidth, height: this.storageHeight,
          samples: this.source.samples, ...this.source.inputs()}));
      // Composition under the captured settings is deterministic, so it is also the captured baseline.
      if (changed && this.displayLinear) baseline = composed.color;
    }
    display._configure(this.presentation);
    this.presentation._setExternalDenoisedOutput(this.buffers.denoised, this.displayLinear, this.encodedCodes, baseline, reuse, this.temporalCoverage);
    return callback(this.presentation);
  }
  /** @internal */ _release() {
    if (!this.valid) return;
    this.valid = false;
    this.buffers.denoised.destroy(); this.buffers.accumulated.destroy();
    this.source.release();
  }
}
