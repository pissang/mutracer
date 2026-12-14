import {CONTINUATION as V, WORD_BYTES} from './layout.js';
import {samplingPatternCode} from '../../src/renderer/sampling.js';
import type {WGPUShaderFeatures} from '../../src/renderer/wgpuShaderSource.js';

// Specialize only a retained target. The ordinary scene remains analytic.
export function volumeTarget(variants: number, constants: Record<string, boolean | number>,
  features: WGPUShaderFeatures, eligible: boolean | undefined) {
  const mode = variants & (V.BOX | V.COMPACT | V.COUNT);
  if (!eligible || !constants.HAS_VOLUMES || constants.SPECTRAL ||
      constants.SAMPLING_PATTERN !== samplingPatternCode('sobol') ||
      (mode !== V.BOX && mode !== V.COMPACT && mode !== V.COUNT)) return 0;
  constants.SINGLE_VOLUME_BOX = true;
  if (mode !== V.BOX) features.continuation = mode === V.COMPACT ? 'compact' : 'count';
  return mode;
}

// A fifth header word acknowledges the actual specialization selected by AOT.
export function targetPacket(camera: Uint8Array, trace: ArrayBuffer, shader: Uint8Array, volume: number) {
  const header = [volume ? V.TARGET_PACKET : 1, shader.byteLength, camera.byteLength, trace.byteLength];
  if (volume) header.push(volume);
  const offset = header.length * WORD_BYTES;
  const result = new Uint8Array(offset + camera.byteLength + trace.byteLength + shader.byteLength);
  new Uint32Array(result.buffer, 0, header.length).set(header);
  result.set(camera, offset);
  result.set(new Uint8Array(trace), offset + camera.byteLength);
  result.set(shader, offset + camera.byteLength + trace.byteLength);
  return result;
}
