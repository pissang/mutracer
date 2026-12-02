import type Engine from '../Engine.js';
import {GUIDE_FIELD_BYTES, packGuideField, type GuideFieldSnapshot} from './pathGuiding/layout.js';

export interface PathGuidingOptions {
  fixedField: GuideFieldSnapshot;
  probability?: number;
}

export const internalPathGuiding = new WeakMap<Engine, PathGuidingOptions>();

export class WGPUPathGuiding {
  readonly buffer: GPUBuffer;
  readonly probability: number;

  static create(device: GPUDevice, options: PathGuidingOptions) {
    if (device.limits.maxStorageBuffersPerShaderStage < 10 ||
        device.limits.maxStorageBufferBindingSize < GUIDE_FIELD_BYTES ||
        device.limits.maxBufferSize < GUIDE_FIELD_BYTES) return undefined;
    return new WGPUPathGuiding(device, options);
  }

  private constructor(device: GPUDevice, options: PathGuidingOptions) {
    this.probability = options.probability ?? 0.5;
    if (!(this.probability >= 0 && this.probability < 1)) {
      throw new RangeError('Path guiding probability must be in [0, 1).');
    }
    const data = packGuideField(options.fixedField);
    this.buffer = device.createBuffer({
      label: 'OpenPGL field', size: data.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(this.buffer, 0, data);
  }

  dispose() {
    this.buffer.destroy();
  }
}
