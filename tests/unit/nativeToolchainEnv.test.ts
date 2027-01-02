import {expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, dirname, resolve} from 'node:path';
import {cCompilerArgs, macosDeploymentTarget, nativeToolchainEnv, sdkBuildFlags, windows} from '../../native/scripts/platform.mjs';

it('preserves compiler discovery when a Windows Path environment is copied and extended', () => {
  const source = {Path: 'zig;gcc;node', KEEP: 'value'};
  const env = nativeToolchainEnv(source);
  if (windows) {
    expect(env.PATH).toBe(source.Path);
    expect(Object.keys(env).filter(key => key.toLowerCase() === 'path')).toEqual(['PATH']);
    env.PATH = 'release' + delimiter + env.PATH;
    expect(env.PATH).toContain(source.Path);
  } else expect(env).toEqual({...source, ...(process.platform === 'darwin'
    ? {MACOSX_DEPLOYMENT_TARGET: macosDeploymentTarget} : {})});
  expect(env.KEEP).toBe('value');
  expect(source).toEqual({Path: 'zig;gcc;node', KEEP: 'value'});
});

it('keeps the SDK C consumer optimized when translating its flags to MSVC', () => {
  const args = cCompilerArgs(['-O2', 'consumer.c', '-o', 'consumer.exe'], 'win32');
  expect(args).toContain('/O2');
  expect(args).not.toContain('-O2');
  expect(args).toContain('/MD');
});

it('puts the MSVC linker ahead of Git Bash while retaining the supplied toolchain path', () => {
  const source = {Path: 'git;zig;gcc', VCToolsInstallDir: resolve('vc')};
  const env = nativeToolchainEnv(source);
  if (windows) {
    const tools = resolve(source.VCToolsInstallDir, 'bin/Hostx64/x64');
    expect(env.PATH).toBe(tools + delimiter + source.Path);
    expect(env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER).toBe(resolve(tools, 'link.exe'));
  } else expect(env).toEqual({...source, ...(process.platform === 'darwin'
    ? {MACOSX_DEPLOYMENT_TARGET: macosDeploymentTarget} : {})});
});

it.skipIf(process.platform !== 'darwin')('pins native toolchain builds to the supported macOS minimum', () => {
  const source = {MACOSX_DEPLOYMENT_TARGET: '27.2', KEEP: 'value'};
  expect(nativeToolchainEnv(source)).toEqual({MACOSX_DEPLOYMENT_TARGET: '14.0', KEEP: 'value'});
  expect(source.MACOSX_DEPLOYMENT_TARGET).toBe('27.2');
});

it('preserves the effective custom Rust flags when requesting SDK linkage diagnostics', () => {
  expect(sdkBuildFlags({RUSTFLAGS: '-C debuginfo=1'})).toEqual({RUSTFLAGS: '-C debuginfo=1 --print=native-static-libs'});
  expect(sdkBuildFlags({CARGO_ENCODED_RUSTFLAGS: '-C\x1fdebuginfo=1', RUSTFLAGS: 'ignored'}))
    .toEqual({CARGO_ENCODED_RUSTFLAGS: '-C\x1fdebuginfo=1\x1f--print=native-static-libs'});
});

const supportedCompiler = process.platform === 'darwin' ? ['arm64','x64'].includes(process.arch)
  : (windows || process.platform === 'linux') && process.arch === 'x64';
it.skipIf(!supportedCompiler)('rejects stale compiler installs and restores the pinned executables on Unix', () => {
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), 'mutracer-toolchain-')));
  try {
    const compiler = resolve(root, 'compiler.mjs');
    for (const name of ['compiler.mjs', 'package.json']) {
      copyFileSync(new URL('../../native/toolchain/' + name, import.meta.url), resolve(root, name));
    }
    const suffix = windows ? '-msvc' : process.platform === 'linux' ? '-gnu' : '';
    const pkg = resolve(root, 'node_modules/@scriptc/cli-' + process.platform + '-' + process.arch + suffix);
    const binary = windows ? 'bin/scriptc.exe' : 'bin/scriptc';
    const programs = windows ? [binary] : [binary, 'lib/typescript/lib/tsc', 'lib/tsc-ts/lib/tsc-ts',
      'lib/llvm/bin/scriptc-llvm-codegen', 'lib/scriptc-comptime'];
    for (const program of programs) {
      const file = resolve(pkg, 'dist', program);
      mkdirSync(dirname(file), {recursive:true});
      writeFileSync(file, '', {mode:0o644});
    }
    const run = (version: string) => {
      writeFileSync(resolve(pkg, 'package.json'), JSON.stringify({version}));
      return spawnSync(process.execPath, [compiler], {encoding:'utf8'});
    };
    expect(run('0.6.0').stderr).toContain('expected 0.4.4');
    const result = run('0.4.4');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(resolve(pkg, 'dist', binary));
    if (!windows) for (const file of programs) accessSync(resolve(pkg, 'dist', file), constants.X_OK);
  } finally {
    rmSync(root, {recursive:true, force:true});
  }
});
