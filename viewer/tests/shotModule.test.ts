import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { advanceTimeline, loaders, loadShotModule, setupShot, shotPresetSettings, validateShot } from '../src/engine/shotModule';
import { ShotControls } from '../src/engine/shotControls';
import { ShotBehavior } from '../src/engine/shotBehavior';
import { shotBase } from '../src/engine/publicModelPresets';

const output = { duration: 2, fps: 4 };
const setup = () => ({ scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() });
const signal = new AbortController().signal;
const load = loaders(shotBase + 'example/shot.mjs', signal);
const lamp = { type: 'toggle', label: 'Lamp', default: true, transition: { duration: 1 } } as const;
const view = { type: 'choice', label: 'View', options: ['A', 'B'], default: 'B', camera: true } as const;
const choice = { ...view, options: [...view.options] };

describe('shot loading', () => {
  it('rejects noncatalog entries and libraries outside the source tree before fetching', async () => {
    const request = vi.spyOn(globalThis, 'fetch');
    try {
      for (const url of ['https://example.org/x.mjs', shotBase + 'other.mjs', shotBase + 'velocity/velocity.mjs?foo'])
        await expect(loadShotModule(url, vi.fn(), signal)).rejects.toThrow(/catalog/);
      for (const url of ['../../x.mjs', '//example.org/x.mjs', '../%2e%2e/x.mjs'])
        await expect(load.module(url)).rejects.toThrow(/Outside/);
      expect(request).not.toHaveBeenCalled();
    } finally { request.mockRestore(); }
  });

  it('rejects missing exports and invalid clocks', () => {
    const valid = { setup, frame: vi.fn(), output };
    for (const key of Object.keys(valid)) expect(() => validateShot({ ...valid, [key]: undefined })).toThrow();
    for (const duration of [0, -1, Infinity, NaN])
      expect(() => validateShot({ ...valid, output: { duration } })).toThrow(/duration/);
  });

  it('evaluates absolute time, preserves the scene and rebuilds state on reload', async () => {
    const init = vi.fn(setup), behavior = vi.fn(() => ({}));
    const open = () => setupShot({ output, setup: init, behavior, controls: { lamp },
      frame({ scene, frame, state }) { scene.position.set(frame, state.lamp, 1); }
    }, 'example', load);
    const model = await open(), shot = model.shot!;
    expect(shot.scene).toBe(model.root);
    expect(model.root.position.toArray()).toEqual([0, 1, 1]);
    shot.controls.set('lamp', false);
    shot.evaluate(.74, 1);
    expect(model.root.position.toArray()).toEqual([2, 0, 1]);
    shot.evaluate(0);
    expect(model.root.position.toArray()).toEqual([0, 0, 1]);
    expect((await open()).root.position.toArray()).toEqual([0, 1, 1]);
    expect(init).toHaveBeenCalledTimes(2);
    expect(behavior).toHaveBeenCalledTimes(2);
  });

  it('maps render and display overrides and leaves omitted settings alone', () => {
    expect(shotPresetSettings({})).toEqual({});
    expect(shotPresetSettings({
      render: { bounces: 14, caustics: { photonMapping: true } },
      display: { toneMapping: 'agx', toneMappingExposure: .42, agxContrast: 1.4 }
    })).toEqual({ bounces: 14, caustics: true, causticLightTracing: false, causticPhotonMapping: true,
      toneMapping: 'agx', exposure: .42, agxContrast: 1.4 });
  });

  it('wraps or stops the timeline independently of control time', () => {
    const anim = { kind: 'shot' as const, playing: true, time: 1.5, duration: 2, speed: 2, loop: true, clips: [], clip: 0 };
    expect(advanceTimeline(anim, .5)).toMatchObject({ time: .5, playing: true });
    expect(advanceTimeline({ ...anim, loop: false }, .5)).toMatchObject({ time: 2, playing: false });
  });
});

describe('shot interaction', () => {
  it('validates names, ranges and camera choices', () => {
    expect(() => new ShotControls({ 'bad-name': lamp })).toThrow();
    expect(() => new ShotControls({ a: choice, b: choice })).toThrow();
    expect(() => new ShotControls({ a: { ...choice, default: 'C' } })).toThrow();
    expect(() => new ShotControls({ a: { type: 'number', label: 'A', min: 2, max: 3, default: 0 } })).toThrow();
  });

  it('reverses from the current value and switches cameras immediately', () => {
    const c = new ShotControls({ lamp, view: choice,
      dim: { type: 'number', label: 'Dim', min: 1, max: 5, default: 1, transition: { duration: 1, ease: 'inOutSine' } } });
    expect(c.cameras).toEqual(['A', 'B']);
    expect(c.view).toBe(1);
    c.set('view', 0);
    c.set('lamp', false);
    c.set('dim', 3);
    c.update(.25);
    expect(c.view).toBe(0);
    expect(c.state.dim).toBeCloseTo(2);
    expect(c.state.lamp).toBe(.75);
    c.set('lamp', true);
    c.update(.125);
    expect(c.state.lamp).toBe(.875);
    c.update(.125);
    expect(c.state).toEqual({ lamp: 1, view: 0, dim: 3 });
    expect(c.update(1)).toBe(false);
  });

  it('accumulates fixed steps, sleeps without debt, and wakes on a mesh hit or control edit', () => {
    const { scene, camera } = setup(), mesh = new THREE.Mesh(new THREE.BoxGeometry());
    mesh.position.z = -3;
    scene.add(mesh);
    scene.updateMatrixWorld();
    const click = vi.fn(), advance = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const script = new ShotBehavior({ click, advance });
    script.advance(1/120, false);
    expect(advance).not.toHaveBeenCalled();
    script.advance(.1, false);
    script.advance(1, false);
    expect(advance.mock.calls).toEqual([[1/60], [1/60]]);
    script.click(scene, camera, 0, 0);
    expect(script.active).toBe(false);
    script.click(scene, camera, .5, .5);
    expect(click.mock.calls[0][0].object).toBe(mesh);
    expect(click.mock.calls[0][0].point.z).toBeCloseTo(-2.5);
    script.advance(1/60, false);
    script.advance(1/60, true);
    expect(advance).toHaveBeenCalledTimes(4);
  });
});

it('applies script edits through transitions and evaluates frame before fixed steps', async () => {
  const events: number[] = [];
  const { shot } = await setupShot({
    output, setup, controls: { lamp },
    frame({ state }) { events.push(state.lamp); },
    async behavior({ set }) {
      set('lamp', false);
      return { advance(dt) { events.push(dt); return false; } };
    }
  }, 'switch', load);
  shot!.evaluate(0, .5);
  expect(events).toEqual([1, .5, 1/60]);
  expect(shot!.behavior.active).toBe(false);
});

it('rejects invalid scene and behavior results during loading', async () => {
  const module = { output, setup, frame: vi.fn() };
  await expect(setupShot({ ...module, setup: vi.fn() }, 'bad', load)).rejects.toThrow();
  await expect(setupShot({ ...module, behavior: vi.fn().mockReturnValue({ click: 1 }) }, 'bad', load)).rejects.toThrow(/hook/);
});
