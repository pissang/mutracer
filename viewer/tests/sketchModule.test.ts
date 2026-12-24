import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { advanceTimeline, nativeSketchPath, loaders, loadSketchModule, setupSketch, sketchPresetSettings, sketchUi, validateSketch } from '../src/engine/sketchModule';
import { SketchControls } from '../src/engine/sketchControls';
import { sketchControlValues } from '../../src/util/sketchControls';
import { SketchBehavior } from '../src/engine/sketchBehavior';
import { sketchBase, PUBLIC_MODEL_PRESETS } from '../src/engine/publicModelPresets';

const output = { duration: 2, fps: 4 };
const setup = () => ({ scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() });
const signal = new AbortController().signal;
const load = loaders(sketchBase + 'example/sketch.mjs', signal);
const lamp = { type: 'toggle', label: 'Lamp', default: true, transition: { duration: 1 } } as const;
const view = { type: 'choice', label: 'View', options: ['A', 'B'], default: 'B', camera: true } as const;
const choice = { ...view, options: [...view.options] };

describe('sketch loading', () => {
  it.each(['development', 'native'])('resolves the CAD runtime for a %s blob worker and respects cancellation', async mode => {
    vi.stubEnv('MODE', mode);
    const controller = new AbortController();
    const loader = loaders(sketchBase + 'example/sketch.mjs', controller.signal);
    vi.stubGlobal('document', { baseURI: 'https://example.test/viewer/' });
    try {
      const { glue, wasm, license } = await loader.usdBrep();
      for (const url of [glue, wasm, license]) expect(new URL(url).origin).toBe('https://example.test');
      expect(new URL(wasm).pathname).toMatch(/\.wasm$/);
      expect(new URL(license).pathname).toMatch(/\.txt$/);
      controller.abort();
      await expect(loader.usdBrep()).rejects.toMatchObject({ name: 'AbortError' });
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });

  it('validates authored volumes after the initial frame, before returning a sketch', async () => {
    const bounds = { min: [-1,-1,-1], max: [1,1,1] };
    const open = (volumes: unknown) => setupSketch({ output, setup, frame({ scene }) {
      scene.userData.mutracerVolumes = volumes;
    } }, 'fog', load);
    await expect(open(null)).rejects.toThrow(/mutracerVolumes.*array/);
    await expect(open({})).rejects.toThrow(/mutracerVolumes.*array/);
    await expect(open([{ density: -1, bounds }])).rejects.toThrow(/mutracerVolumes.*density/);
    await expect(open([{ density: 1 }])).rejects.toThrow(/mutracerVolumes.*bounds/);
    await expect(open(Array(9).fill({ density: 1, bounds }))).rejects.toThrow(/mutracerVolumes.*at most/);
    await expect(open([{ density: 1, bounds }])).resolves.toHaveProperty('sketch');
  });

  it('opens each catalog sketch as a fresh native module and refuses unlisted code', () => {
    const entries = PUBLIC_MODEL_PRESETS.filter(p => p.format === 'sketch' && !p.webOnly);
    expect(entries.length).toBeGreaterThan(0);
    for (const { url } of entries) {
      const first = nativeSketchPath(url!);
      expect(first).toMatch(/^\/sketch\/.*\.mjs\?instance=\d+$/);
      expect(nativeSketchPath(url!)).not.toBe(first);
      expect(() => nativeSketchPath(url! + '?code')).toThrow(/Unapproved/);
    }
    for (const path of ['other.mjs', 'night-desk/editor.webp', '../marble-works/marble-works.mjs'])
      expect(() => nativeSketchPath(sketchBase + path)).toThrow(/Unapproved/);
  });

  it('opens the apartment on Entry before the first sketch frame', async () => {
    const apartment = PUBLIC_MODEL_PRESETS.find(preset => preset.id === 'south-terrace')!;
    const frame = vi.fn();
    const view = { ...choice, options: ['Living', 'Entry'], default: 'Living' };
    const defaults = { output: {}, setup, frame, controls: { view } };
    const model = await setupSketch(defaults, apartment.name, load, undefined, apartment.walk?.camera);
    expect(model.name).toBe('Sunlit Apartment');
    expect(model.sketch!.controls.cameras[model.sketch!.controls.view]).toBe('Entry');
    expect(frame).toHaveBeenCalledTimes(1);
    expect(frame).toHaveBeenCalledWith(expect.objectContaining({ state: { view: 1 } }));
  });

  it('rejects noncatalog entries and libraries outside the source tree before fetching', async () => {
    const request = vi.spyOn(globalThis, 'fetch');
    try {
      for (const url of ['https://example.org/x.mjs', sketchBase + 'other.mjs', sketchBase + 'marble-works/marble-works.mjs?foo'])
        await expect(loadSketchModule(url, vi.fn(), signal)).rejects.toThrow(/catalog/);
      for (const url of ['../../x.mjs', '//example.org/x.mjs', '../%2e%2e/x.mjs'])
        await expect(load.module(url)).rejects.toThrow(/Outside/);
      expect(request).not.toHaveBeenCalled();
    } finally { request.mockRestore(); }
  });

  it('rejects missing exports and invalid clocks', () => {
    const valid = { setup, frame: vi.fn(), output };
    for (const key of Object.keys(valid)) expect(() => validateSketch({ ...valid, [key]: undefined })).toThrow();
    for (const duration of [0, -1, Infinity, NaN])
      expect(() => validateSketch({ ...valid, output: { duration } })).toThrow(/duration/);
  });

  it('evaluates absolute time, preserves the scene and rebuilds state on reload', async () => {
    const init = vi.fn(setup), behavior = vi.fn(() => ({}));
    const open = () => setupSketch({ output, setup: init, behavior, controls: { lamp },
      frame({ scene, frame, state }) { scene.position.set(frame, state.lamp, 1); }
    }, 'example', load);
    const model = await open(), sketch = model.sketch!;
    expect(sketch.scene).toBe(model.root);
    expect(model.root.position.toArray()).toEqual([0, 1, 1]);
    sketch.controls.set('lamp', false);
    sketch.evaluate(.74, 1);
    expect(model.root.position.toArray()).toEqual([2, 0, 1]);
    sketch.evaluate(0);
    expect(model.root.position.toArray()).toEqual([0, 0, 1]);
    expect((await open()).root.position.toArray()).toEqual([0, 1, 1]);
    expect(init).toHaveBeenCalledTimes(2);
    expect(behavior).toHaveBeenCalledTimes(2);
  });

  it('defaults the controls overlay to a light card and rejects unknown looks', async () => {
    expect(sketchUi()).toEqual({ layout: 'card', theme: 'light' });
    expect(sketchUi({ layout: 'bar', theme: 'dark', accent: '#3366FF' })).toEqual({ layout: 'bar', theme: 'dark', accent: '#3366FF' });
    for (const ui of [{ layout: 'side' }, { theme: 'blue' }, { accent: 'red' }, { accent: '#fff' }])
      expect(() => sketchUi(ui as never)).toThrow(/ui/);
    const model = await setupSketch({ output, setup, frame: vi.fn(), ui: { layout: 'bar' } }, 'example', load);
    expect(model.sketch!.ui).toEqual({ layout: 'bar', theme: 'light' });
  });

  it('treats a sketch without a duration as a still', async () => {
    const model = await setupSketch({ output: {}, setup, frame: vi.fn() }, 'example', load);
    expect(model.sketch!.duration).toBe(0);
    expect(model.sketch!.ui).toBeUndefined();
  });

  it('applies control assignments by option name and rejects bad ones', () => {
    const fields = { view, lamp, dim: { type: 'number', label: 'Dim', min: 0, max: 2, default: 1 } } as const;
    expect(sketchControlValues(fields as never, ['view=A', 'lamp=false', 'dim=1.5'])).toEqual({ view: 0, lamp: 0, dim: 1.5 });
    for (const bad of ['view=C', 'lamp=0', 'dim=3', 'dim=', 'other=1', 'lamp'])
      expect(() => sketchControlValues(fields as never, [bad])).toThrow(/assignment/);
  });

  it('maps render and display overrides and leaves omitted settings alone', () => {
    expect(sketchPresetSettings({})).toEqual({});
    expect(sketchPresetSettings({
      render: { bounces: 14, caustics: { photonMapping: true } },
      display: { toneMapping: 'agx', toneMappingExposure: .42, agxContrast: 1.4 }
    })).toEqual({ bounces: 14, caustics: true, causticLightTracing: false, causticPhotonMapping: true,
      toneMapping: 'agx', exposure: .42, agxContrast: 1.4 });
  });

  it('accepts numeric post settings within their ranges and preserves explicit zeros', () => {
    const display = { contrast: 1.01, saturation: .9, temperature: -.04, tint: .01, vignette: .2,
      bloomIntensity: 0, bloomThreshold: 1.5, bloomRadius: .4 };
    expect(sketchPresetSettings({ display })).toEqual(display);
    expect(sketchPresetSettings({ display: { saturation: NaN, temperature: -1.2, contrast: Infinity,
      vignette: 2, bloomIntensity: -1, toneMappingExposure: -1 } })).toEqual({});
  });

  it('wraps or stops the timeline independently of control time', () => {
    const anim = { kind: 'sketch' as const, playing: true, time: 1.5, duration: 2, speed: 2, loop: true, clips: [], clip: 0 };
    expect(advanceTimeline(anim, .5)).toMatchObject({ time: .5, playing: true });
    expect(advanceTimeline({ ...anim, loop: false }, .5)).toMatchObject({ time: 2, playing: false });
  });
});

describe('sketch interaction', () => {
  it('shares packed sRGB colors between the picker and shot assignments', () => {
    const fields = { hue: { type: 'color' as const, label: 'Hue', default: '#00AbCd' } };
    const controls = new SketchControls(fields);
    expect(controls.state.hue).toBe(0xabcd);
    controls.set('hue', 0xff0077);
    expect(controls.state.hue).toBe(sketchControlValues(fields, ['hue=#ff0077']).hue);
    for (const value of [-1, 0.5, 0x1000000]) expect(() => controls.set('hue', value)).toThrow();
    for (const text of ['#abc', 'red', '#ff000000']) {
      expect(() => new SketchControls({ hue: { ...fields.hue, default: text } })).toThrow();
      expect(() => sketchControlValues(fields, ['hue=' + text])).toThrow();
    }
  });

  it('keeps swatches aligned with named choices and their numeric state', () => {
    const finish = { ...choice, camera: false, swatches: ['#ba1234', '#EEEEDD'] };
    const controls = new SketchControls({ finish });
    expect(controls.state.finish).toBe(1);
    controls.set('finish', 0);
    expect(controls.state.finish).toBe(0);
    for (const swatches of [['#ba1234'], ['#ba1234', 'invalid']])
      expect(() => new SketchControls({ finish: { ...finish, swatches } })).toThrow();
    expect(() => new SketchControls({ view: { ...choice, swatches: finish.swatches } })).toThrow();
  });

  it('validates names, ranges and camera choices', () => {
    expect(() => new SketchControls({ 'bad-name': lamp })).toThrow();
    expect(() => new SketchControls({ a: choice, b: choice })).toThrow();
    expect(() => new SketchControls({ a: { ...choice, default: 'C' } })).toThrow();
    expect(() => new SketchControls({ a: { type: 'number', label: 'A', min: 2, max: 3, default: 0 } })).toThrow();
  });

  it('reverses from the current value and switches cameras immediately', () => {
    const c = new SketchControls({ lamp, view: choice,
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
    const script = new SketchBehavior({ click, advance });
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
  const { sketch } = await setupSketch({
    output, setup, controls: { lamp },
    frame({ state }) { events.push(state.lamp); },
    async behavior({ set }) {
      set('lamp', false);
      return { advance(dt) { events.push(dt); return false; } };
    }
  }, 'switch', load);
  sketch!.evaluate(0, .5);
  expect(events).toEqual([1, .5, 1/60]);
  expect(sketch!.behavior.active).toBe(false);
});

it('rejects invalid scene and behavior results during loading', async () => {
  const module = { output, setup, frame: vi.fn() };
  await expect(setupSketch({ ...module, setup: vi.fn() }, 'bad', load)).rejects.toThrow();
  await expect(setupSketch({ ...module, behavior: vi.fn().mockReturnValue({ click: 1 }) }, 'bad', load)).rejects.toThrow(/hook/);
});
