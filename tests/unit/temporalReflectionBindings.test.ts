import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import {AOV_LAYOUT} from '../../src/renderer/aov';
import {captureWGSL, shutterCaptureWGSL} from '../../src/renderer/temporalCaptureShader';
import {createCaptureReflectionsWGSL} from '../../src/renderer/temporalReflectionShader';
import {createMixedWindowWGSL} from '../../src/renderer/temporalWindowShader';
import {createVetoShader} from '../../src/renderer/temporalSparkleShader';

beforeEach(() => { vi.stubGlobal('GPUShaderStage', {COMPUTE: 4}); });
afterEach(() => { vi.unstubAllGlobals(); });

it.each([false, true])('gives endpoint eligibility its own binding with adaptive tiles (guides=%s)', guides => {
  const shader = makeShaderDataDefinitions(createMixedWindowWGSL(guides, true, 16, false, false, false, true));
  const entries = shader.entryPoints.main.resources.map(resource => resource.entry.binding);
  expect(new Set(entries).size).toBe(entries.length);
  expect(shader.storages.endpointEligibilityBits.binding).toBe(shader.storages.sampleTiles.binding + 1);
  const baseline = makeShaderDataDefinitions(createMixedWindowWGSL(guides, true, 16));
  expect(baseline.storages.endpointEligibilityBits).toBeUndefined();
  expect(baseline.storages.sampleTiles.binding).toBe(shader.storages.sampleTiles.binding);
});

it('keeps the reflection capture and post resource contracts', () => {
  const capture = makeShaderDataDefinitions(createCaptureReflectionsWGSL(false, false, true));
  expect(capture.uniforms.p.size).toBe(16);
  expect(capture.structs.Record.size).toBe(32);
  expect(capture.storages.endpointEligibilityBits.binding).toBe(8);
  const withoutBitmap = makeShaderDataDefinitions(createCaptureReflectionsWGSL(false, false, false, true));
  expect(withoutBitmap.storages.endpointEligibilityBits).toBeUndefined();

  const sparkle = makeShaderDataDefinitions(createVetoShader(false, true));
  expect(sparkle.uniforms.p.size).toBe(32);
  expect(sparkle.textures.endpoints.binding).toBe(9);
  expect(sparkle.textures.reflected.binding).toBe(10);
  expect(makeShaderDataDefinitions(createVetoShader()).textures.endpoints).toBeUndefined();
});

it('keeps the shutter capture within eight storage buffers and reuses the sampled AOV layout', () => {
  const base = makeShaderDataDefinitions(captureWGSL);
  const shutter = makeShaderDataDefinitions(shutterCaptureWGSL);
  expect(base.storages.sampled).toBeUndefined();
  expect(shutter.uniforms).toEqual(base.uniforms);
  expect(Object.keys(shutter.storages)).toHaveLength(8);
  const bindings = shutter.entryPoints.main.resources.map(resource => resource.entry.binding);
  expect(new Set(bindings).size).toBe(bindings.length);
  expect(shutter.structs.AovResolvedAccumulation.size).toBe(AOV_LAYOUT.accumulatedBytes);
});
