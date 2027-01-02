import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {aotKey, cachedCompiler, hashTree} from '../../native/scripts/aot-cache.mjs';

let root: string, cache: string, entry: string, profile: string, archive: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mutracer-aot-'));
  cache = join(root, 'cache');
  entry = join(root, 'input.ts');
  profile = join(root, 'profile.json');
  archive = join(root, 'core.a');
  writeFileSync(entry, 'input');
  writeFileSync(profile, JSON.stringify({entry, name: 'probe'}));
});
afterEach(() => rmSync(root, {recursive: true, force: true}));

function fixture() {
  const compile = vi.fn((_command: string, args: string[]) => {
    writeFileSync(args[5], 'archive');
    return {status: 0, nativeMatrixPrecision: 64};
  });
  const run = (id = 'toolchain', output = archive, enabled = true) =>
    cachedCompiler(compile, () => id)('scriptc', ['build', '--lib', '--profile', profile, '-o', output],
      {env: {MUTRACER_AOT_CACHE: enabled ? cache : '0'}});
  return {compile, run};
}

it('restores a removed or changed archive and preserves an identical Cargo input timestamp', () => {
  const {run, compile} = fixture();
  expect(run().cache).toBe('miss');
  utimesSync(archive, 100, 100);
  expect(run()).toMatchObject({cache: 'hit', nativeMatrixPrecision: 64});
  expect(statSync(archive).mtimeMs).toBe(100000);
  writeFileSync(archive, 'changed');
  run();
  expect(readFileSync(archive, 'utf8')).toBe('archive');
  const relocated = join(root, 'elsewhere.a');
  run('toolchain', relocated);
  expect(readFileSync(relocated, 'utf8')).toBe('archive');
  expect(compile).toHaveBeenCalledTimes(1);
});

it('invalidates source, profile and toolchain changes, and rebuilds a corrupt cache entry', () => {
  const {run, compile} = fixture();
  run();
  writeFileSync(entry, 'other');
  expect(run().cache).toBe('miss');
  writeFileSync(profile, JSON.stringify({entry, name: 'changed'}));
  expect(run().cache).toBe('miss');
  expect(run('other').cache).toBe('miss');
  expect(readdirSync(cache)).toHaveLength(1);
  writeFileSync(join(cache, readdirSync(cache)[0]), 'corrupt');
  expect(run('other').cache).toBe('miss');
  run('other', archive, false);
  expect(compile).toHaveBeenCalledTimes(6);
});

it('does not publish failed builds or coverage with unreached errors', () => {
  const {run, compile} = fixture();
  compile.mockReturnValueOnce({status: 1, nativeMatrixPrecision: 64});
  expect(run().status).toBe(1);
  expect(run().cache).toBe('miss');
  const report = {schema: 'scriptc-diagnostics', schemaVersion: 1, success: true};
  const check = vi.fn(() => ({status: 0, stdout: JSON.stringify({...report, groups: []})}));
  check.mockReturnValueOnce({status: 0, stdout: JSON.stringify({...report,
    groups: [{severity: 'error', count: 1, scope: 'unreached', code: 'test'}]})});
  const coverage = cachedCompiler(check, () => 'toolchain');
  const verify = () => coverage('scriptc', ['coverage', entry], {env: {MUTRACER_AOT_CACHE: cache}});
  expect(verify().cache).toBeUndefined();
  expect(verify().cache).toBe('miss');
  expect(verify().cache).toBe('hit');
  expect(check).toHaveBeenCalledTimes(2);
});

it('keys inputs by relative names, bytes and settings, ignoring timestamps', () => {
  const key = () => hashTree(root, ['input.ts'], ['arm64']);
  const initial = key();
  utimesSync(entry, 100, 100);
  expect(key()).toBe(initial);
  writeFileSync(join(root, 'copy.ts'), 'input');
  expect(hashTree(root, ['copy.ts'], ['arm64'])).not.toBe(initial);
  expect(hashTree(root, ['input.ts'], ['x64'])).not.toBe(initial);
  writeFileSync(entry, 'other');
  expect(key()).not.toBe(initial);
});

it('invalidates only the entries that reach an edited source through imports and re-exports', () => {
  const {run, compile} = fixture();
  const dependency = join(root, 'value.ts');
  const types = join(root, 'types.d.ts');
  const barrel = join(root, 'barrel.ts');
  const other = join(root, 'other.ts');
  writeFileSync(entry, "export * from './barrel.js';");
  writeFileSync(barrel, "export {value} from './value.js';");
  writeFileSync(dependency, "import type {T} from './types.js'; export const value: T = 1;");
  writeFileSync(types, 'export type T = number;');
  writeFileSync(other, 'export const x = 1;');
  expect(run().cache).toBe('miss');
  writeFileSync(other, 'export const x = 2;');
  expect(run().cache).toBe('hit');
  writeFileSync(types, 'export type T = 1 | 2;');
  expect(run().cache).toBe('miss');
  writeFileSync(dependency, "import type {T} from './types.js'; export const value: T = 2;");
  expect(run().cache).toBe('miss');
  rmSync(dependency);
  expect(run().cache).toBe('miss');
  expect(compile).toHaveBeenCalledTimes(4);
});

it('hashes the split compiler packages without the generated runtime verification memo', () => {
  const packages = join(root, 'node_modules', '@scriptc');
  const cli = join(packages, 'cli-test');
  const llvm = join(packages, 'llvm-test');
  const runtime = join(packages, 'runtime-test');
  const bin = join(cli, 'dist', 'bin');
  for (const path of [bin, llvm, runtime]) mkdirSync(path, {recursive:true});
  writeFileSync(join(cli, 'package.json'), JSON.stringify({name:'@scriptc/cli-test',
    dependencies:{'@scriptc/llvm-test':'1', '@scriptc/runtime-test':'1'}}));
  for (const path of [llvm, runtime]) writeFileSync(join(path, 'package.json'), '{}');
  const compiler = join(bin, 'scriptc');
  writeFileSync(compiler, 'compiler');
  const key = () => aotKey(compiler, {});
  const initial = key();
  expect(initial).toBeDefined();
  writeFileSync(join(runtime, 'runtime-pack.verified.json'), 'local timestamps');
  expect(key()).toBe(initial);
  writeFileSync(join(runtime, 'runtime-pack.json'), 'runtime');
  const changed = key();
  expect(changed).not.toBe(initial);
  writeFileSync(join(llvm, 'helper'), 'llvm');
  expect(key()).not.toBe(changed);
});

it('includes the bundled LLVM and runtime files in the legacy toolchain key', () => {
  const dist = join(root, 'dist');
  mkdirSync(join(dist, 'lib', 'llvm'), {recursive:true});
  mkdirSync(join(dist, 'bin'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({name:'@scriptc/cli-test'}));
  const compiler = join(dist, 'bin', 'scriptc');
  writeFileSync(compiler, 'compiler');
  const key = aotKey(compiler, {});
  expect(key).toBeDefined();
  writeFileSync(join(dist, 'lib', 'llvm', 'helper'), 'new');
  expect(aotKey(compiler, {})).not.toBe(key);
});
