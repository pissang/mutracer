import type { ConvergeOptions, Render } from '@meimu/mutracer';
import { createOIDNFilter } from '@meimu/mutracer/oidn';
import { TemporalDenoiser, type TemporalFrame, type TemporalPlan } from '@meimu/mutracer/temporal';
import { NativeRender } from './NativeRenderHost';
import { cameraWords } from './nativeScene';

/** Sent unchanged to the web or native temporal denoiser. */
export interface TemporalExportSettings {
  strength: number;
  reflectionMotion?: boolean | 'auto';
  memoryBudget?: number;
}

export const GiB = 2 ** 30;
export const DEFAULT_TEMPORAL_EXPORT: TemporalExportSettings = {strength: 0.5, memoryBudget: 4 * GiB};

export function temporalUnavailable(backend: string | null, output: string, transparent: boolean) {
  if (backend !== 'Native' && backend !== 'WebGPU') return 'Temporal denoising requires WebGPU or Native.';
  if (output !== 'final') return 'Choose Final output for temporal denoising.';
  if (transparent) return 'Turn off transparency for temporal denoising.';
}

interface Shot {
  count: number;
  settings: TemporalExportSettings;
  signal: AbortSignal;
  pose(index: number): ConvergeOptions;
  firstOutput(frame: number, plan?: TemporalPlan): void;
  filtering(index: number): void;
  encoded(count: number): void;
}

export async function* temporalFrames(render: Render, shot: Shot, weightsBaseUrl: string) {
  if (render instanceof NativeRender) return yield* nativeFrames(render, shot);
  shot.signal.throwIfAborted();
  const network = {model: 'cleanAuxLarge' as const, weightsBaseUrl, signal: shot.signal};
  const filter = new TemporalDenoiser(render.engine, {
    ...shot.settings, denoiser: {type: 'oidn', ...network}
  });
  // Acquire the engine's shared network in parallel with first-frame tracing.
  // Keep the lease until push has acquired its own reference, even on a cache hit.
  const warm = createOIDNFilter(render.engine, network).then(
    lease => ({lease}), error => ({error})
  );
  let detach: (() => void) | undefined;
  let next = 0;
  async function* encode(frames: AsyncIterable<TemporalFrame>) {
    for await (const frame of frames) {
      shot.signal.throwIfAborted();
      if (frame.index !== next++) throw new Error('Unexpected temporal frame order.');
      shot.filtering(frame.index);
      yield await render.engine.display.toBlob(frame, {type: 'image/png'});
      shot.encoded(next);
    }
  }
  try {
    detach = filter.attach(render);
    for (let i = 0; i < shot.count; ++i) {
      shot.signal.throwIfAborted();
      const options = shot.pose(i);
      await render.converge({...options, sampleSequenceOffset: i * options.samples});
      shot.signal.throwIfAborted();
      if (!i) {
        const ready = await warm;
        shot.signal.throwIfAborted();
        if ('error' in ready) throw ready.error;
      }
      await filter.push(render);
      shot.signal.throwIfAborted();
      if (!i) shot.firstOutput(Math.min(shot.count, filter.latency + 1), filter.plan);
      yield* encode(filter.drain());
    }
    yield* encode(filter.flush());
  } finally {
    void warm.then(result => { if ('lease' in result) result.lease.dispose(); });
    detach?.();
    filter.dispose();
  }
}

async function* nativeFrames(render: NativeRender, shot: Shot) {
  const {host, id: target} = render;
  const cancel = () => host.command('cancelTemporal', {target});
  shot.signal.addEventListener('abort', cancel, {once: true});
  let next = 0;
  try {
    for (let i = 0; next < shot.count; ++i) {
      shot.signal.throwIfAborted();
      const input = i < shot.count ? shot.pose(i) : undefined;
      if (input) {
        await host.flush();
        render.progress = input.onProgress;
      } else shot.filtering(next);
      shot.signal.throwIfAborted();
      const {outputs, latency, plan} = await host.transport.request<{
        outputs: {index: number; blob: string}[]; latency: number; plan?: TemporalPlan
      }>('temporalExport', {
        target, settings: i === 0 ? shot.settings : undefined,
        index: input ? i : undefined, camera: input?.camera && Array.from(cameraWords(input.camera))
      }, 0);
      if (!i) shot.firstOutput(Math.min(shot.count, latency + 1), plan);
      if (!input && !outputs.length) throw new Error('Incomplete temporal export.');
      for (const output of outputs) {
        const bytes = await host.download(output.blob);
        shot.signal.throwIfAborted();
        if (output.index !== next++) throw new Error('Unexpected temporal frame order.');
        shot.filtering(output.index);
        yield new Blob([bytes], {type: 'image/png'});
        shot.encoded(next);
      }
    }
  } catch (error) {
    shot.signal.throwIfAborted();
    throw error;
  } finally {
    shot.signal.removeEventListener('abort', cancel);
    render.progress = undefined;
    host.command('cancelTemporal', {target});
  }
}
