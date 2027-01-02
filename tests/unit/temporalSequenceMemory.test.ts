import {motionCoverageBytes, motionCoverageGrid} from '../../src/renderer/temporalComposeShader';
import {expect, it} from 'vitest';
import {InstancedMesh, OpenPBRMaterial, Render, createPlaneGeometry} from '../../src/main';
import {TemporalDenoiser} from '../../src/temporal';
import {compactKeys} from '../../src/renderer/temporalIdentity';
import {normalizeTemporalOptions, resolveReflectionMotion} from '../../src/temporal/options';
import {nextTemporalMemoryPlan, planTemporalMemory, postHistorySlots, temporalGuideSlots, temporalHistorySlots,
  temporalMaterialSlots} from '../../src/temporal/memoryPlan';
import {stabilitySlots} from '../../src/temporal/stability';
import {renderFixture} from '../helpers/renderPipeline';

const limits = {maxTextureDimension2D: 8192, maxTextureArrayLayers: 256,
  maxBufferSize: 2 ** 30, maxStorageBufferBindingSize: 2 ** 30};
const compact = {ids: true, endpoints: true};
const options = (frameCount?: number) => ({
  ...resolveReflectionMotion(normalizeTemporalOptions(), true), _sequence: {frameCount, compact}
});

it('validates the input limit before attaching', () => {
  const {engine} = renderFixture();
  const render = new Render(engine);
  const filter = new TemporalDenoiser(engine);
  try {
    for (const frameCount of [0, -1, .5, NaN, Infinity, 2 ** 53]) {
      expect(() => filter.begin(render, {frameCount})).toThrow(/frameCount/);
    }
    filter.begin(render, {frameCount: 1}).dispose();
    filter.begin(render).dispose();
  } finally { filter.dispose(); render.dispose(); engine.dispose(); }
});

it('uses independent lossless layouts for surface and reflection keys', () => {
  const material = new OpenPBRMaterial();
  const mesh = new InstancedMesh(createPlaneGeometry(1, 1), material, {count: 65537});
  const layout = (layers = 256) => compactKeys({meshes: [mesh], lights: []}, 33, layers);
  mesh.aovId = 4094;
  material.aovId = 4095;
  mesh.count = 256;
  expect(layout()).toEqual(compact);
  expect(layout(98)).toEqual({ids: true, endpoints: false});
  expect(layout(65)).toEqual({ids: false, endpoints: false});
  mesh.count++;
  expect(layout()).toEqual({ids: false, endpoints: true});
  mesh.count = 1;
  mesh.aovId++;
  expect(layout().ids).toBe(false);
  mesh.aovId = 1;
  material.aovId = 0xfffffffe;
  expect(layout()).toEqual({ids: false, endpoints: true});
  mesh.aovId = 65534;
  mesh.count = 65536;
  expect(layout().endpoints).toBe(true);
  mesh.count++;
  expect(layout().endpoints).toBe(false);
  mesh.count = 1;
  mesh.aovId = 65535;
  expect(layout().endpoints).toBe(false);
});

it.each([1, 2, 6, 7, 8, 9, 16, 17, 18, 23, 24, 25, 32, 33, 34, 100000])(
  'caps each allocation at %i inputs without truncating the filter', count => {
    const o = options(count);
    const slots = [temporalHistorySlots(o), temporalGuideSlots(o), temporalMaterialSlots(o),
      postHistorySlots(o), stabilitySlots(o.stabilizationRadius!, count)];
    expect(slots).toEqual([33, 24, 17, 7, 9].map(n => Math.min(n, count)));
    const plan = planTemporalMemory(768, 432, o, limits, 3, 17);
    const full = planTemporalMemory(768, 432, options(), limits, 3, 17);
    expect(plan).toEqual({...full, bytes: plan.bytes});
    if (count >= 33) expect(plan.bytes).toBe(full.bytes);
    else expect(plan.bytes).toBeLessThan(full.bytes);
    expect(planTemporalMemory(768, 432, {...o, memoryBudget: plan.bytes}, limits, 3, 17)).toEqual(plan);
    expect(planTemporalMemory(768, 432, {...o, memoryBudget: plan.bytes - 1}, limits, 3, 17).bytes).toBeLessThan(plan.bytes);
  });

it.each([4, 17])('accounts for key widths and the first fitting tier at %i spp', samples => {
  const w = 768, h = 432, o = options(24);
  const plan = (memoryBudget?: number) => planTemporalMemory(w, h, {...o, memoryBudget}, limits, 10, samples);
  let current = plan();
  for (const [ids, endpoints, extra] of [[false, true, 8], [true, false, 4], [false, false, 12]] as const) {
    const wide = {...o, _sequence: {frameCount: 24, compact: {ids, endpoints}}};
    expect(planTemporalMemory(w, h, wide, limits, 10, samples).bytes - current.bytes).toBe(extra * w * h * 24);
  }
  for (const radius of [4, 2, 1, 0]) {
    expect(current.reflectionMotion).toBe(true);
    expect(current.stabilizationRadius ?? 0).toBe(radius);
    const lower = plan(current.bytes - 1);
    expect(nextTemporalMemoryPlan(w, h, o, current, limits, 10, samples)).toEqual(lower);
    current = lower;
  }
  expect(current.reflectionMotion).toBe(false);
});

it('covers every pixel at and beyond the workgroup limit, including a partial row', () => {
  const limit = 65535;
  for (const pixels of [1, limit * 64, limit * 64 + 1, 3840 * 2160, 7680 * 4320]) {
    const bytes = motionCoverageBytes(pixels);
    const [x, y] = motionCoverageGrid(bytes, limit);
    expect(Math.max(x, y)).toBeLessThanOrEqual(limit);
    expect(x * y * 64).toBeGreaterThanOrEqual(pixels);
    expect((x * (y - 1)) * 64).toBeLessThan(pixels);
    expect(bytes / 4).toBe(Math.ceil(pixels / 64));
  }
});
