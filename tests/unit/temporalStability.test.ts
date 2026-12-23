import {adaptiveHorizontal, adaptiveResolve, adaptiveStatistics, adaptiveVertical} from '../../src/renderer/temporalAdaptiveF2.js';
import {normalizeTemporalOptions} from '../../src/temporal/options.js';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {verticalF2, horizontalF2} from '../../src/renderer/temporalF2.js';
import {captureStability, createCaptureStability, createGatherStability, gatherStability, resolveStability} from '../../src/renderer/temporalStabilityShader.js';
import {describe, expect, it, vi} from 'vitest';
import {AmbientLight, InstancedMesh, Mesh, OpenPBRMaterial, RectLight, createPlaneGeometry} from '../../src/main.js';
import {mat4} from '../../src/math.js';
import {normalizeWithWindows} from '../temporalWindows';
import {estimateTemporalMemory, nextTemporalMemoryPlan, planTemporalMemory} from '../../src/temporal/memoryPlan.js';
import {readyThrough, temporalLatency} from '../../src/temporal/schedule.js';
import {edgeHistoryWeight, LightPath, StationarySurfaces, stabilityCamera, tapBytes} from '../../src/temporal/stability.js';

describe('offline stability', () => {
  it('fades fine-edge history with the output frame sample count', () => {
    expect([1, 4, 8, 16, 32, 48, 64, 128, 256].map(edgeHistoryWeight)).toEqual([1, 1, .75, .5, .25, .25, .25, 0, 0]);
    expect(edgeHistoryWeight(96)).toBeGreaterThan(0);
    expect(edgeHistoryWeight(96)).toBeLessThan(edgeHistoryWeight(64));
    expect(edgeHistoryWeight(12)).toBeGreaterThan(edgeHistoryWeight(16));
    expect(edgeHistoryWeight(12)).toBeLessThan(edgeHistoryWeight(8));
  });

  const limits = {maxBufferSize: 2 ** 30, maxStorageBufferBindingSize: 2 ** 27, maxTextureArrayLayers: 256, maxTextureDimension2D: 8192};
  it('matches the WebGPU tap layout and binding counts', () => {
    vi.stubGlobal('GPUShaderStage', {COMPUTE: 4});
    try {
      for (const [code, bindings] of [[captureStability, 8], [gatherStability, 7], [createGatherStability(true), 7], [resolveStability, 3],
        [createCaptureStability(true), 8], [verticalF2, 5], [horizontalF2, 3]] as const) {
        const shader = makeShaderDataDefinitions(code);
        expect(shader.uniforms.p.size).toBe(16);
        expect(shader.entryPoints.main.resources).toHaveLength(bindings);
      }
      for (const [code, bindings] of [[adaptiveVertical, 6], [adaptiveHorizontal, 8], [adaptiveStatistics, 5], [adaptiveResolve, 8]] as const) {
        const shader = makeShaderDataDefinitions(code);
        expect(shader.uniforms.p.size).toBe(32);
        expect(shader.entryPoints.main.resources).toHaveLength(bindings);
      }
      expect(makeShaderDataDefinitions(gatherStability).structs.Tap.size).toBe(tapBytes);
    } finally { vi.unstubAllGlobals(); }
  });

  it('adds one adaptive lookahead only for internal strength-one windows with live stabilization', () => {
    expect(() => normalizeTemporalOptions({strength: 1, highFrequencyRetention: 'adaptive'} as never)).toThrow(/Unknown offline/);
    expect(() => normalizeTemporalOptions({mode: 'interactive'}, {highFrequencyRetention: 'adaptive'})).toThrow(/offline only/);
    expect(() => normalizeWithWindows({strength: 1, highFrequencyRetention: 'unknown'})).toThrow(/highFrequencyRetention/);
    for (const strength of [0, .5, .75]) {
      expect(normalizeWithWindows({strength, highFrequencyRetention: 'adaptive'})).toEqual(normalizeWithWindows({strength}));
    }
    const options = normalizeWithWindows({strength: 1, highFrequencyRetention: 'adaptive'});
    expect(temporalLatency(options)).toBe(36);
    expect(temporalLatency({...options, highFrequencyRetention: 'fixed'})).toBe(35);
    expect(temporalLatency({...options, stabilizationRadius: undefined})).toBe(19);
    expect(readyThrough(36, options, false)).toBe(-1);
    expect(readyThrough(37, options, false)).toBe(0);
    expect(readyThrough(1, options, true)).toBe(0);
  });

  it('requires automatic offline OIDN with post stabilization', () => {
    for (const option of [{mode: 'interactive'}, {denoiser: null}, {postRadius: 0}, {historyInvalidation: 'manual'}]) {
      expect(() => normalizeWithWindows({...option, stabilizationRadius: 2, stabilizeSparkle: false} as never)).toThrow(/stabilizationRadius/);
    }
    for (const stabilizationRadius of [-1, .5, 33, NaN]) {
      expect(() => normalizeWithWindows({stabilizationRadius})).toThrow(RangeError);
    }
    expect(normalizeWithWindows({stabilizationRadius: 0})).toEqual(normalizeWithWindows());
  });

  it('budgets the ring and pending images and reduces extra latency before base history', () => {
    const base = normalizeWithWindows({historyRadius: 2, postRadius: 1});
    const options = normalizeWithWindows({historyRadius: 2, postRadius: 1, stabilizationRadius: 8});
    const full = planTemporalMemory(64, 32, options, limits);
    const bytes = estimateTemporalMemory(64, 32, base);
    // Each waiting frame keeps its accumulated HDR and one more guide slot.
    expect(full.bytes - bytes).toBe(64 * 32 * (17 * 32 + 8 * (16 + 8) + 16) + 17 * 80 + 16 + 8);
    expect(temporalLatency(options)).toBe(11);
    expect(readyThrough(11, options)).toBe(-1);
    expect(readyThrough(12, options)).toBe(0);
    expect(readyThrough(2, options, true)).toBe(1);
    const reduced = nextTemporalMemoryPlan(64, 32, options, full, limits);
    expect(reduced?.stabilizationRadius).toBe(4);
    expect(planTemporalMemory(64, 32, options, {...limits, maxTextureArrayLayers: 16})).toEqual(reduced);
    expect(planTemporalMemory(64, 32, {...options, memoryBudget: bytes}, limits)).toEqual(planTemporalMemory(64, 32, base, limits));
  });

  it('snapshots mutable RGB, attenuates gradual hue changes and never bridges a flash', () => {
    const path = new LightPath(), light = new AmbientLight();
    for (const [i, red] of [1, .98, .96, 4, .96, .96].entries()) {
      light.color[0] = red;
      path.add([light], i, new Map(), 0);
    }
    expect(path.weight(0, 1)).toBeLessThan(1);
    expect(path.weight(0, 2)).toBeLessThan(path.weight(0, 1));
    expect(path.weight(2, 0)).toBeGreaterThan(0);
    expect(path.weight(2, 4, true)).toBe(0);
    expect(path.weight(2, 4)).toBe(0);
    expect(path.weight(4, 5)).toBe(1);
  });

  it('ignores replacement lists with identical lighting without joining epochs', () => {
    const path = new LightPath();
    expect(path.add([new AmbientLight()], 1, new Map(), 0)).toBe(false);
    expect(path.add([new AmbientLight()], 2, new Map(), 0)).toBe(true);
    expect(path.add([new AmbientLight()], 2, new Map(), 0, 1)).toBe(false);
    expect(path.weight(0, 2, true)).toBe(0);
  });

  it('distinguishes a fractional fade through black from an isolated emission step', () => {
    const path = new LightPath();
    for (const [i, power] of [0, .5, 1.5, 2.5, 2.5, 0, 0].entries()) {
      path.add([], i, power ? new Map([[5, [power, power / 2, 0]]]) : new Map(), i);
    }
    expect(path.weight(0, 2)).toBe(0);
    expect(path.weight(0, 2, true)).toBeGreaterThan(0);
    expect(path.weight(4, 6, true)).toBe(0);
  });

  it('rejects light geometry edits even if the total intensity stays fixed', () => {
    const path = new LightPath(), light = new RectLight();
    path.add([light], 0, new Map(), 0);
    light.size[0] *= 2;
    path.add([light], 1, new Map(), 0);
    expect(path.weight(0, 1, true)).toBe(0);
  });

  it('breaks correspondence on transform and vertex edits, including a return to the old pose', () => {
    const poses = new StationarySurfaces();
    const mesh = new Mesh(createPlaneGeometry(), new OpenPBRMaterial());
    const first = poses.capture([mesh]);
    expect(poses.capture([mesh])).toEqual(first);
    mesh.position = [1, 0, 0];
    expect(poses.capture([mesh])).toEqual([]);
    mesh.position = [0, 0, 0];
    expect(poses.capture([mesh])).toEqual([]);
    const stopped = poses.capture([mesh]);
    expect(stopped).not.toEqual(first);
    mesh.geometry.markUpdated();
    expect(poses.capture([mesh])).toEqual([]);
    expect(poses.capture([mesh])).not.toEqual(stopped);
  });

  it('tracks stationary batches and breaks correspondence on instance edits', () => {
    const poses = new StationarySurfaces();
    const batch = new InstancedMesh(createPlaneGeometry(), new OpenPBRMaterial(), {count: 2, colors: new Float32Array(6)});
    const capture = () => poses.capture([batch]);
    let previous = capture();
    expect(previous).toHaveLength(1);
    for (const edit of [
      () => { batch.transforms[12]++; batch.markTransformsUpdated(0, 1); },
      () => { batch.colors![3]++; batch.markColorsUpdated(1, 1); },
      () => { batch.transforms = batch.transforms.slice(); },
      () => { batch.colors = undefined; },
      () => { batch.count = 1; }
    ]) {
      expect(capture()).toEqual(previous);
      edit();
      expect(capture()).toEqual([]);
      const stopped = capture();
      expect(stopped).toHaveLength(1);
      expect(stopped).not.toEqual(previous);
      previous = stopped;
    }
  });

  it('reprojects linear depth through translated perspective and orthographic cameras', () => {
    const view = mat4.create();
    const a = stabilityCamera(mat4.perspective(mat4.create(), Math.PI / 2, 1, .01, 100), view);
    view[12] = -1;
    const b = stabilityCamera(mat4.ortho(mat4.create(), -2, 2, -2, 2, .1, 100), view);
    const m = mat4.mul(mat4.create(), b.matrix, a.inverse);
    expect(a.perspective).toBe(true);
    expect(b.perspective).toBe(false);
    expect(m[12]).toBeCloseTo(-.5);
    expect(m[10]).toBeCloseTo(1);
    expect(m[15]).toBeCloseTo(1);
  });
});
