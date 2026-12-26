import type {TemporalHistoryGPU} from './WGPUTemporalHistory.js';
import {exchangeBlurWGSL, exchangePairsWGSL, exchangeRounds, exchangeSignalWGSL} from './temporalExchangeShader.js';

type History = Pick<TemporalHistoryGPU, 'device' | 'width' | 'height' | 'capacity' | 'slot' | 'guideSlot' |
  'id' | 'motion' | 'material' | 'guides'>;

export function compressionLookback(frame: number, neighbors: readonly number[]) {
  let past = 0;
  while (past < 3 && neighbors.includes(frame - past - 1)) past++;
  return past;
}

async function pipeline(device: GPUDevice, label: string, code: string) {
  const module = device.createShaderModule({label, code});
  return device.createComputePipelineAsync({label, layout: 'auto', compute: {module, entryPoint: 'main'}});
}

/** Decorrelate the protected HDR input without changing the temporal accumulation. */
export async function createTemporalExchange(history: History, params: GPUBuffer, surface: GPUBuffer, reflected = surface) {
  const {device, width, height} = history;
  const [project, refresh, horizontal, vertical, ...rounds] = await Promise.all([
    pipeline(device, 'OIDN input signal', exchangeSignalWGSL(false)),
    pipeline(device, 'OIDN cluster signal', exchangeSignalWGSL(true)),
    pipeline(device, 'OIDN input horizontal moments', exchangeBlurWGSL(0)),
    pipeline(device, 'OIDN input vertical moments', exchangeBlurWGSL(1)),
    ...exchangeRounds.map((_, round) => pipeline(device, 'OIDN input exchange ' + round, exchangePairsWGSL(round)))
  ]);
  const view = (texture: GPUTexture) => texture.createView({dimension: '2d-array'});
  const motion = view(history.motion), guides = view(history.guides);

  // Reuse the idle window uniform, normalized window output and empty spatial
  // output. The last round lands in the same color buffer used for composition.
  return (frame: number, neighbors: readonly number[], color: GPUBuffer, scratch: GPUBuffer, moments: GPUBuffer,
    albedo: GPUBuffer, normal: GPUBuffer) => {
    device.queue.writeBuffer(params, 0, new Int32Array([width, height, history.slot(frame), history.guideSlot(frame),
      compressionLookback(frame, neighbors), history.capacity]));
    const ids = view(history.id);
    const material = history.material.createView({dimension: '2d-array', arrayLayerCount: 1,
      baseArrayLayer: frame % history.material.depthOrArrayLayers});
    const encoder = device.createCommandEncoder({label: 'Temporal OIDN input exchange'});
    const pass = encoder.beginComputePass();
    function dispatch(pipe: GPUComputePipeline, ...resources: (GPUBuffer | GPUTextureView | undefined)[]) {
      const entries: GPUBindGroupEntry[] = [];
      resources.forEach((value, binding) => {
        if (value) entries.push({binding, resource: value instanceof GPUBuffer ? {buffer: value} : value});
      });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, device.createBindGroup({layout: pipe.getBindGroupLayout(0), entries}));
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    }
    // Recompute both scales after the first exchange. For cluster-only
    // rounds preserve the second round's moments and refresh just the signal.
    for (const [round, exchange] of rounds.entries()) {
      const src = round % 2 ? scratch : color;
      const dst = round % 2 ? color : scratch;
      const full = exchangeRounds[round] === 'full';
      dispatch(full ? project : refresh, params, src, moments, undefined, undefined, albedo);
      if (full) {
        dispatch(horizontal, params, moments, dst, ids, normal);
        dispatch(vertical, params, dst, moments, ids, normal);
      }
      dispatch(exchange, params, src, dst, ids, normal, albedo, moments, surface, reflected, guides, motion, material);
    }
    pass.end();
    device.queue.submit([encoder.finish()]);
  };
}
