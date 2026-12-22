import {activeTiles, expandTileCounts, QUEUED_TILES, type AdaptiveTargets, type TileWork} from './activeTiles.js';
import {
  normalizeOfflineAdaptiveSamplingOptions,
  type OfflineAdaptiveSamplingOptions,
  type OfflineAdaptiveSamplingResult,
  type OfflineVarianceHistory
} from './OfflineAdaptiveSampling.js';

// A render may yield to another target during pipeline creation, readback
// or between batches. Their target textures and histories must stay separate.
export class WGPUAdaptiveSampling {
  mode = 0;
  work?: TileWork;
  varianceMoments = false;
  private _disposed = false;
  private _texture?: GPUTexture;
  private _offlineAdaptivePipeline?: GPUComputePipeline;
  private _offlineAdaptiveHistory?: {
    history: OfflineVarianceHistory;
    varianceBuffer: GPUBuffer;
  };

  constructor(private _device: GPUDevice) {}

  get texture() { return this._texture!; }
  get bytes() {
    return (this._texture ? this._texture.width * this._texture.height * 4 : 0) +
      (this._offlineAdaptiveHistory?.varianceBuffer.size ?? 0);
  }

  ensure(width: number, height: number) {
    if (this._texture?.width === width && this._texture.height === height) return;
    this._texture?.destroy();
    this._texture = this._device.createTexture({
      format: 'r32float', label: 'Adaptive sample targets', size: [width, height],
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.STORAGE_BINDING
    });
  }

  upload(targets?: AdaptiveTargets, edge?: number) {
    this.work = undefined;
    this.mode = 0;
    if (!targets) return;
    const {width, height} = targets;
    if (width <= 0 || height <= 0 || ('data' in targets
      ? targets.data.length !== width * height
      : width % targets.tileSize !== 0 || height % targets.tileSize !== 0 ||
        targets.counts.length !== width * height / targets.tileSize ** 2)) {
      throw new Error('Adaptive sample targets do not match their dimensions.');
    }
    this.ensure(width, height);
    let data: Float32Array, rows = height;
    if ('counts' in targets && targets.tileSize === edge &&
        targets.counts.length <= this._device.limits.maxComputeWorkgroupsPerDimension) {
      // Reuse the target texture for tile indices. Pad the final upload row.
      this.work = activeTiles(targets.counts);
      rows = Math.ceil(targets.counts.length / width);
      data = new Float32Array(width * rows);
      data.set(this.work.order);
    } else {
      data = 'data' in targets ? targets.data : expandTileCounts(targets);
    }
    this._device.queue.writeTexture({texture: this.texture}, data,
      {bytesPerRow: width * Float32Array.BYTES_PER_ELEMENT}, [width, rows]);
    this.mode = this.work ? QUEUED_TILES : 1;
  }

  dispose() {
    this._disposed = true;
    this._texture?.destroy();
    this._offlineAdaptiveHistory?.varianceBuffer.destroy();
  }

  /**
   * Reduces pilot moments and expands final sample targets without transferring
   * full-resolution buffers through JavaScript. Only compact per-tile history
   * is read back for diagnostics and animation-frame reuse.
   */
  async prepare(options: OfflineAdaptiveSamplingOptions, color: GPUBuffer, moments: GPUBuffer,
    edge: number): Promise<OfflineAdaptiveSamplingResult | undefined> {
    const {width, height} = this.texture;
    const {offlineAdaptiveCompute} = await import('./wgsl/offlineAdaptive.compute.js').catch(cause => {
      throw new Error('Failed to load offline adaptive sampling.', {cause});
    });
    if (this._disposed) return;

    this._offlineAdaptivePipeline ??=
      await this._device.createComputePipelineAsync({
        label: 'Offline adaptive sampling planner',
        layout: 'auto',
        compute: {
          module: this._device.createShaderModule({
            label: 'Offline adaptive sampling planner',
            code: offlineAdaptiveCompute
          }),
          entryPoint: 'main'
        }
      });

    if (this._disposed) return;
    const normalized = normalizeOfflineAdaptiveSamplingOptions(
      options.fixedBudget ? {...options, tileSize: edge} : options, width, height);
    const {
      maxSamples,
      minSamples,
      tileSize,
      columns,
      rows,
      absoluteError,
      relativeError,
      confidence,
      previous
    } = normalized;
    const tileCount = columns * rows;
    const tileByteLength = tileCount * Float32Array.BYTES_PER_ELEMENT;
    const oldResidentHistory = this._offlineAdaptiveHistory;

    let ownsPreviousBuffer = false;
    let previousBuffer: GPUBuffer;
    if (previous && oldResidentHistory?.history === previous) {
      previousBuffer = oldResidentHistory.varianceBuffer;
    } else {
      previousBuffer = this._device.createBuffer({
        label: previous
          ? 'Offline previous tile variance upload'
          : 'Offline empty tile variance',
        size: previous ? tileByteLength : Float32Array.BYTES_PER_ELEMENT,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this._device.queue.writeBuffer(
        previousBuffer,
        0,
        previous?.variance ?? new Float32Array(1)
      );
      ownsPreviousBuffer = true;
    }

    const uniformBuffer = this._device.createBuffer({
      label: 'Offline adaptive sampling parameters',
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const uniformData = new ArrayBuffer(48);
    new Uint32Array(uniformData, 0, 8).set([
      width,
      height,
      tileSize,
      columns,
      rows,
      maxSamples,
      minSamples,
      previous ? 1 : 0
    ]);
    new Float32Array(uniformData, 32, 4).set([
      absoluteError,
      relativeError,
      confidence,
      options.fixedBudget ? options.pilotSamples ?? 0 : 0
    ]);
    this._device.queue.writeBuffer(uniformBuffer, 0, uniformData);

    const meanBuffer = this._device.createBuffer({
      label: 'Offline tile mean luminance',
      size: tileByteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const varianceBuffer = this._device.createBuffer({
      label: 'Offline current tile variance',
      size: tileByteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const targetBuffer = this._device.createBuffer({
      label: 'Offline tile sample targets',
      size: tileByteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const readbackBuffer = this._device.createBuffer({
      label: 'Offline compact tile history readback',
      size: tileByteLength * 3,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });

    const bindGroup = this._device.createBindGroup({
      label: 'Offline adaptive sampling planner',
      layout: this._offlineAdaptivePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer: color } },
        { binding: 2, resource: { buffer: moments } },
        { binding: 3, resource: { buffer: previousBuffer } },
        { binding: 4, resource: { buffer: meanBuffer } },
        { binding: 5, resource: { buffer: varianceBuffer } },
        { binding: 6, resource: { buffer: targetBuffer } },
        {
          binding: 7,
          resource: this.texture.createView()
        }
      ]
    });
    const encoder = this._device.createCommandEncoder({
      label: 'Offline adaptive sampling planner'
    });
    const pass = encoder.beginComputePass({
      label: 'Offline adaptive sampling planner'
    });
    pass.setPipeline(this._offlineAdaptivePipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(Math.ceil(tileCount / 64));
    pass.end();
    encoder.copyBufferToBuffer(
      meanBuffer,
      0,
      readbackBuffer,
      0,
      tileByteLength
    );
    encoder.copyBufferToBuffer(
      varianceBuffer,
      0,
      readbackBuffer,
      tileByteLength,
      tileByteLength
    );
    encoder.copyBufferToBuffer(
      targetBuffer,
      0,
      readbackBuffer,
      tileByteLength * 2,
      tileByteLength
    );
    this._device.queue.submit([encoder.finish()]);

    let succeeded = false;
    try {
      await readbackBuffer.mapAsync(GPUMapMode.READ);
      if (this._disposed) return;
      const mapped = readbackBuffer.getMappedRange();
      const meanLuminance = new Float32Array(mapped, 0, tileCount).slice();
      const variance = new Float32Array(
        mapped,
        tileByteLength,
        tileCount
      ).slice();
      const sampleTargets = new Uint32Array(
        mapped,
        tileByteLength * 2,
        tileCount
      ).slice();
      const history: OfflineVarianceHistory = {
        width,
        height,
        tileSize,
        columns,
        rows,
        meanLuminance,
        variance,
        sampleTargets
      };

      let maximumTarget = minSamples;
      let totalTargetSamples = 0;
      for (let tile = 0; tile < tileCount; tile++) {
        const target = sampleTargets[tile];
        maximumTarget = Math.max(maximumTarget, target);
        const tileX = tile % columns;
        const tileY = Math.floor(tile / columns);
        const tileWidth = Math.min(tileSize, width - tileX * tileSize);
        const tileHeight = Math.min(tileSize, height - tileY * tileSize);
        totalTargetSamples += target * tileWidth * tileHeight;
      }

      this._offlineAdaptiveHistory = { history, varianceBuffer };
      this.mode = 1;
      succeeded = true;
      if (oldResidentHistory?.varianceBuffer !== varianceBuffer) {
        oldResidentHistory?.varianceBuffer.destroy();
      }
      return {
        maximumTarget,
        averageTarget: totalTargetSamples / (width * height),
        history
      };
    } finally {
      if (readbackBuffer.mapState === 'mapped') readbackBuffer.unmap();
      readbackBuffer.destroy();
      meanBuffer.destroy();
      targetBuffer.destroy();
      uniformBuffer.destroy();
      if (ownsPreviousBuffer) previousBuffer.destroy();
      if (!succeeded) varianceBuffer.destroy();
    }
  }
}
