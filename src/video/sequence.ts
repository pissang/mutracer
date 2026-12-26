import type Render from '../Render.js';
import type {TemporalSequence, TemporalPlan} from '../temporal.js';

/** @internal Consume each borrowed image before advancing or flushing the sequence. */
export async function* sequencePNGs(render: Render, sequence: TemporalSequence, count: number,
  signal: AbortSignal, converge: (index: number) => Promise<void>,
  firstOutput?: (index: number, plan?: TemporalPlan) => void, filtering?: (index: number) => void) {
  async function* outputs() {
    for (let index = 0; index < count; index++) {
      signal.throwIfAborted();
      await converge(index);
      signal.throwIfAborted();
      const frame = await sequence.push();
      if (!index) firstOutput?.(Math.min(count, sequence.latency + 1), sequence.plan);
      if (frame) yield frame;
    }
    yield* sequence.flush();
  }
  let next = 0;
  for await (const frame of outputs()) {
    signal.throwIfAborted();
    if (frame.index !== next++) throw new Error('Unexpected temporal frame order.');
    filtering?.(frame.index);
    yield await render.engine.display.toBlob(frame, {type: 'image/png'});
  }
  if (next !== count) throw new Error(`Expected ${count} frames, received ${next}.`);
}
