import {describe, expect, it, vi} from 'vitest';
import type Render from '../../src/Render.js';
import {TemporalReplay} from '../../src/temporal/replay.js';

function attached(width: number, height: number, converge = vi.fn(async () => {})) {
  const replays: {width: number; height: number; dispose: ReturnType<typeof vi.fn>}[] = [];
  const render = {_createTemporalReplay: () => {
    const replay = {width, height, converge, dispose: vi.fn()};
    replays.push(replay);
    return replay;
  }} as unknown as Render;
  return {render, replays};
}

describe('temporal presentation replay', () => {
  it('creates the target once and rebuilds it for a new size before the first frame', async () => {
    const replay = new TemporalReplay();
    const small = attached(64, 64);
    await replay.ensure(small.render);
    await replay.ensure(small.render);
    expect(small.replays).toHaveLength(1);
    replay.checkSize(64, 64, false);
    expect(replay.target).toBe(small.replays[0]);
    replay.checkSize(32, 32, false);
    expect(small.replays[0].dispose).toHaveBeenCalled();
    expect(() => replay.target).toThrow();
    const resized = attached(32, 32);
    await replay.ensure(resized.render);
    expect(replay.target).toBe(resized.replays[0]);
  });

  it('rejects a size change within a shot', async () => {
    const replay = new TemporalReplay();
    await replay.ensure(attached(64, 64).render);
    expect(() => replay.checkSize(32, 64, true)).toThrow(/changed within a shot/);
  });

  it('releases a target whose first sample fails', async () => {
    const replay = new TemporalReplay();
    const failing = attached(64, 64, vi.fn(async (): Promise<void> => { throw new Error('lost'); }));
    await expect(replay.ensure(failing.render)).rejects.toThrow('lost');
    expect(failing.replays[0].dispose).toHaveBeenCalled();
    expect(() => replay.target).toThrow();
  });
});
