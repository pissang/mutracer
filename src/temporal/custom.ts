import type Engine from '../Engine.js';
import type {Denoiser, DenoiseInput} from '../Render.js';

/** Serialize prepare and inference with Render and allow nested OIDN calls on the callback's signal. */
export async function runTemporalCustomDenoise(engine: Engine, denoiser: Denoiser, input: DenoiseInput, lifetime: AbortSignal) {
  const signal = AbortSignal.any([lifetime, engine._denoiseDeviceSignal]);
  let borrowed: Promise<void> | undefined;
  await engine._enqueueDenoise(async () => {
    signal.throwIfAborted();
    await engine._prepareCustomDenoiser(denoiser, input.width, input.height);
    signal.throwIfAborted();
    borrowed = engine._withCustomDenoiseLease(signal, () => denoiser.denoise(input, {signal, schedule: 'converged'}));
    await borrowed;
  }, signal);
  // The queue can advance after its cancellation grace period. The callback
  // still owns its borrowed history and output until it actually settles.
  if (signal.aborted) {
    await borrowed;
    signal.throwIfAborted();
  }
}
