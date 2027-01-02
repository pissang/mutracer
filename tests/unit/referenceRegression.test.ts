import {describe, expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import displayOrder from '../fixtures/display-order.json';
import {archiveName} from '../../native/scripts/platform.mjs';
import {ciOptions, ciTargets} from '../../native/scripts/ci-options.mjs';
import {compareFiles} from '../scripts/reference-capture.mjs';

describe('focused native validation', () => {
  it('reuses local Cargo targets without mixing feature graphs or explicit CI outputs', () => {
    const root = process.cwd();
    const local = ciTargets(root, {});
    expect(new Set([local.hostTarget, local.viewerTarget, local.viewerReleaseTarget]).size).toBe(3);
    expect(ciTargets(root, {CARGO_TARGET_DIR: join(root, 'custom')}))
      .toEqual({...local, hostTarget: join(root, 'custom')});
    const output = join(tmpdir(), 'isolated-ci');
    const isolated = ciTargets(root, {MUTRACER_NATIVE_OUTPUT: output});
    expect(isolated).toEqual({
      archive: join(output, archiveName('render-core')),
      hostTarget: join(output, 'host-target'),
      viewerTarget: join(output, 'viewer-target'),
      viewerReleaseTarget: join(output, 'viewer-release-target')
    });
    expect(Object.values(local).every(path => path.startsWith(join(root, '.cache')))).toBe(true);
  });
  it('keeps the default gate complete and rejects misspelled step selections', () => {
    const options = ciOptions([]);
    expect(options.subset).toBe(false);
    expect(options.enabled('raw-gpu-fixtures')).toBe(true);
    expect(() => ciOptions(['--only', 'host-test'])).toThrow('Unknown');
    expect(() => ciOptions(['--only'])).toThrow('requires a value');
    expect(() => ciOptions(['--gpu-tests', '['])).toThrow();
  });
  it('intersects only/skip and selects GPU names with an expression', () => {
    const options = ciOptions(['--only', 'host-tests,postprocess-shaders,metal-gpu-host', '--skip', 'postprocess-shaders',
      '--gpu-tests', 'display|jnlm', '--batch-gpu-tests']);
    expect(options.subset).toBe(true);
    expect(options.enabled('host-tests')).toBe(true);
    expect(options.enabled('metal-gpu-host')).toBe(true);
    expect(options.enabled('postprocess-shaders')).toBe(false);
    expect(options.enabled('raw-gpu-fixtures')).toBe(false);
    expect(options.gpuFilter!.test('display::jnlm::tests::capture')).toBe(true);
    expect(options.gpuFilter!.test('hardware_loop_against_fresh_l0_contexts')).toBe(false);
  });
});

it('compares the union of files, locating byte and f32 differences', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mutracer-reference-test-'));
  const base = join(directory, 'base'), current = join(directory, 'current');
  mkdirSync(base); mkdirSync(current);
  try {
    for (const path of [base, current]) writeFileSync(join(path, 'same'), 'same');
    writeFileSync(join(base, 'changed'), Buffer.from([1, 9]));
    writeFileSync(join(current, 'changed'), Buffer.from([1, 3]));
    writeFileSync(join(base, 'missing'), 'x');
    writeFileSync(join(current, 'extra'), 'y');
    writeFileSync(join(base, 'image.f32'), Buffer.from(new Float32Array([1, -2]).buffer));
    writeFileSync(join(current, 'image.f32'), Buffer.from(new Float32Array([1, 3]).buffer));
    const result = Object.fromEntries(compareFiles(base, current).map(row => [row.file, row]));
    expect(result.same.identical).toBe(true);
    expect(result.changed).toMatchObject({identical: false, firstDifferentOffset: 1, maxDifference: 6});
    expect(result['image.f32']).toMatchObject({identical: false, maxDifference: 5});
    expect(result.missing.missing).toBe('current');
    expect(result.extra.missing).toBe('reference');
  } finally {rmSync(directory, {recursive: true, force: true});}
});

it('reuses legacy WebGL reference archives and still checks WebGPU and native outputs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mutracer-legacy-reference-'));
  const base = join(directory, 'base'), current = join(directory, 'current');
  try {
    for (const path of [base, current]) {
      mkdirSync(join(path, 'native'), {recursive: true});
      writeFileSync(join(path, 'webgpu-hdr.f32'), Buffer.alloc(4));
      writeFileSync(join(path, 'native', 'display.png'), 'same');
    }
    for (const name of ['hdr.f32', 'normal.f32', 'albedo.f32', 'display.png', 'jnlm.f32', 'jnlm.png']) {
      writeFileSync(join(base, 'webgl-' + name), 'legacy');
    }
    const result = compareFiles(base, current);
    expect(result.map(row => row.file)).toEqual(['native/display.png', 'webgpu-hdr.f32']);
    expect(result.every(row => row.identical)).toBe(true);
    rmSync(join(current, 'webgpu-hdr.f32'));
    writeFileSync(join(current, 'native', 'display.png'), 'different');
    expect(compareFiles(base, current)).toMatchObject([
      {file: 'native/display.png', identical: false},
      {file: 'webgpu-hdr.f32', identical: false, missing: 'current'}
    ]);
  } finally {rmSync(directory, {recursive: true, force: true});}
});

it('compares only available AgX charts in archives and requires all charts for a fresh run', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mutracer-agx-test-'));
  const compare = (...args: string[]) => spawnSync(process.execPath,
    ['tests/scripts/display-parity.mjs', '--compare-only', ...args],
    {env: {...process.env, MUTRACER_PARITY_OUTPUT: directory}, encoding: 'utf8'});
  const charts = () => JSON.parse(readFileSync(join(directory, 'comparison.json'), 'utf8'))
    .results.filter((row: {case: string}) => row.case === 'agx');
  try {
    for (const backend of ['native', 'webgpu'] as const) {
      const rows = displayOrder.cases;
      const traces = rows.map(row => {
        writeFileSync(join(directory, backend + '-' + row.name + (row.hdr ? '.f32' : '.rgba8')), Buffer.alloc(4));
        return {name: row.name, trace: Reflect.get(row, backend + 'Trace') ?? row.trace};
      });
      writeFileSync(join(directory, backend + '-trace.json'), JSON.stringify(traces));
    }
    writeFileSync(join(directory, 'webgpu-agx.rgba8'), Buffer.from([0, 0, 0, 255]));
    expect(compare().status).toBe(0);
    expect(charts()).toEqual([]);
    expect(compare('--require-agx').status).toBe(1);
    writeFileSync(join(directory, 'native-agx.rgba8'), Buffer.from([0, 1, 0, 255]));
    expect(compare().status).toBe(0);
    expect(charts()).toMatchObject([{pair: ['native', 'webgpu'], maxDifference: 1}]);
    expect(compare('--require-agx').status).toBe(0);
    writeFileSync(join(directory, 'native-agx.rgba8'), Buffer.from([255, 0, 0, 255]));
    expect(compare().status).toBe(1);
    expect(charts()).toHaveLength(1);
  } finally {rmSync(directory, {recursive: true, force: true});}
});
