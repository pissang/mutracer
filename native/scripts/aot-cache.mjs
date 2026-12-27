// Only the fixed render-core, scene, module and storage drivers opt in. Arbitrary
// scriptc entries can import files outside these trees and must build normally.
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {nativeToolchainEnv} from './platform.mjs';
import {summarizeCoverage} from '../validation/diagnostics.mjs';

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), '../..');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function hashTree(directory, files, settings) {
  const hash = createHash('sha256').update(JSON.stringify(settings));
  for (const name of files) {
    const data = readFileSync(resolve(directory, name));
    hash.update(JSON.stringify([name, data.length])).update(data);
  }
  return hash.digest('hex');
}

function tree(directory, prefix = '') {
  return readdirSync(resolve(directory, prefix), {withFileTypes: true}).flatMap(entry => {
    const name = prefix + entry.name;
    return entry.isDirectory() ? tree(directory, name + '/') : [name];
  }).sort();
}

export function aotKey(compiler, env) {
  // A custom compiler on PATH may select an external SDK. Cache only complete
  // scriptc installations, including the LLVM helpers and runtime pack.
  if (!compiler || !isAbsolute(compiler) || !existsSync(compiler)) return;
  const dist = resolve(dirname(compiler), '..');
  const manifest = resolve(dist, '../package.json');
  if (!existsSync(manifest)) return;
  const {name, dependencies} = JSON.parse(readFileSync(manifest, 'utf8'));
  if (!name?.startsWith('@scriptc/cli-')) return;
  const require = createRequire(manifest);
  const parts = [dist];
  // The Windows pin still ships both helpers inside dist.
  const bundled = existsSync(join(dist, 'lib', 'llvm'));
  for (const kind of bundled ? [] : ['llvm', 'runtime']) {
    const dependency = '@scriptc/' + kind + '-' + name.slice('@scriptc/cli-'.length);
    if (!dependencies?.[dependency]) return;
    parts.push(dirname(require.resolve(dependency + '/package.json')));
  }
  // scriptc writes a local verification memo containing inode numbers and
  // timestamps. Hash the shipped runtime manifest and objects, never that memo.
  const toolchain = parts.map(path => hashTree(path,
    tree(path).filter(file => file !== 'runtime-pack.verified.json'), [path, compiler, process.platform, process.arch]));
  const settings = ['MACOSX_DEPLOYMENT_TARGET', 'SDKROOT', 'CC', 'CXX', 'CL', '_CL_',
    'VCToolsVersion', 'WindowsSDKVersion', ...Object.keys(env).filter(k => k.startsWith('SCRIPTC_')).sort()];
  const files = ['package.json', 'package-lock.json', 'tsconfig.json', 'node_modules/typescript/lib/typescript.js',
    'native/toolchain/package-lock.json', 'native/validation/diagnostics.mjs',
    ...['aot-cache', 'compiler', 'numeric-access-audit', 'platform', 'windows-msvc-archive',
      'storage-lowering', 'vector-lowering', 'attribute-lowering', 'aov-id-lowering'].map(name => 'native/scripts/' + name + '.mjs')];
  if (process.platform === 'win32') files.push('native/host/windows-msvc-compat.c');
  return hashTree(root, files, [toolchain, process.version, settings.map(key => [key, env[key]])]);
}

// Follow the same NodeNext resolution as the lowering passes, including type
// imports, re-exports, triple-slash references and generated absolute imports.
// Share immutable library ASTs across probes, but resolve each new entry afresh.
function sourceGraph() {
  const config = ts.readConfigFile(resolve(root, 'tsconfig.json'), ts.sys.readFile);
  const {options} = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const host = ts.createCompilerHost(options);
  const load = host.getSourceFile;
  const libraries = new Map();
  host.getSourceFile = (name, ...args) => {
    if (!name.includes('/node_modules/')) return load(name, ...args);
    if (!libraries.has(name)) libraries.set(name, load(name, ...args));
    return libraries.get(name);
  };
  const files = entries => ts.createProgram(entries, options, host).getSourceFiles().map(f => resolve(f.fileName));
  return entry => {
    const inputs = new Set(files([entry]));
    if (!inputs.has(entry)) throw Error('Missing AOT entry: ' + entry);
    // compilerSource injects these edges before the per-entry transformations.
    const injected = [];
    if (inputs.has(resolve(root, 'native/src/scene-core.ts'))) injected.push(resolve(root, 'native/src/browser-types.d.ts'));
    if ([...inputs].some(path => dirname(path) === resolve(root, 'src/math'))) injected.push(resolve(root, 'src/math/access.ts'));
    if (injected.length) for (const file of files(injected)) inputs.add(file);
    return hashTree(root, [...inputs].sort(), []);
  };
}

function publish(path, data) {
  const temp = path + '.' + randomUUID();
  try {
    writeFileSync(temp, data, {flag: 'wx'});
    renameSync(temp, path);
  } finally {
    rmSync(temp, {force: true});
  }
}

// Keep the checksum and the payload in one atomic file. Never hardlink to a
// caller-owned output: rebuilding or modifying that file must not alter the cache.
function cachedInvocation(path, key, archive, invoke) {
  // Bind the payload to the input key too, so swapped entries are misses.
  const checksum = payload => createHash('sha256').update(key).update(payload).digest('hex');
  if (existsSync(path)) {
    const data = readFileSync(path);
    const payload = data.subarray(64);
    if (checksum(payload) === data.toString('utf8', 0, 64)) {
      const end = payload.indexOf(10);
      const result = JSON.parse(payload.toString('utf8', 0, end));
      const bytes = payload.subarray(end + 1);
      if (archive && (!existsSync(archive) || !readFileSync(archive).equals(bytes))) publish(archive, bytes);
      return {...result, cache: 'hit'};
    }
  }
  const result = invoke();
  if (result.status !== 0 || result.error || result.signal) return result;
  const {status, stdout, stderr, nativeMatrixPrecision} = result;
  if (!archive && !summarizeCoverage(JSON.parse(stdout), status).passed) return result;
  const bytes = archive ? readFileSync(archive) : Buffer.alloc(0);
  if (archive && !bytes.length) throw Error('Empty scriptc archive');
  const header = JSON.stringify({status, stdout, stderr, nativeMatrixPrecision}) + '\n';
  const payload = Buffer.concat([Buffer.from(header), bytes]);
  mkdirSync(dirname(path), {recursive: true});
  publish(path, Buffer.concat([Buffer.from(checksum(payload)), payload]));
  return {...result, cache: 'miss'};
}

// Each driver uses one toolchain and input snapshot for its lifetime. Generated
// profiles and entry wrappers live outside the snapshot and are hashed by value.
export function cachedCompiler(spawnCompiler, fingerprint = aotKey) {
  let snapshot;
  return (compiler, args, options = {}, matrixPrecision) => {
    const invoke = () => spawnCompiler(compiler, args, options, matrixPrecision);
    const env = nativeToolchainEnv(options.env);
    const coverage = args[0] === 'coverage';
    const library = args.length === 6 && args[0] === 'build' && args[1] === '--lib' &&
      args[2] === '--profile' && args[4] === '-o';
    if (env.MUTRACER_AOT_CACHE === '0' || !(coverage || library)) return invoke();
    if (!snapshot || snapshot.compiler !== compiler)
      snapshot = {compiler, key: fingerprint(compiler, env), sources: sourceGraph()};
    if (!snapshot.key) return invoke();
    const profile = library && resolve(root, args[3]);
    const spec = profile && JSON.parse(readFileSync(profile, 'utf8'));
    const entry = coverage ? resolve(root, args[1]) : resolve(dirname(profile), spec.entry);
    const archive = library ? resolve(root, args[5]) : undefined;
    // One slot per operation keeps disk use bounded across local source edits.
    const slot = digest(JSON.stringify([args[0], entry, matrixPrecision]));
    const path = resolve(env.MUTRACER_AOT_CACHE ?? resolve(root, '.cache/native-aot'), slot);
    const key = digest(JSON.stringify([snapshot.key, slot, coverage ? args : spec, snapshot.sources(entry)]));
    const result = cachedInvocation(path, key, archive, invoke);
    if (result.cache) console.log(`AOT cache ${result.cache}: ${spec?.name || args[1]}`);
    return result;
  };
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  const env = nativeToolchainEnv();
  const key = aotKey(env.MUTRACER_SCRIPTC, env);
  if (!key) throw Error('Expected the installed scriptc toolchain');
  // The outer CI key selects a snapshot. A prefix restore seeds unchanged
  // entries after edits. Each individual hit still requires its own graph key.
  const sources = ['src/', 'native/src/', 'native/tests/modules/'].flatMap(prefix => tree(root, prefix));
  const snapshot = hashTree(root, [...sources, 'native/tests/storage-typed.ts', 'native/validation/module-check.mjs',
    'native/validation/storage-verify.mjs'], key);
  if (process.argv.includes('--github')) {
    console.log('key=' + snapshot);
    console.log('core=' + hashTree(root, ['native/src/render-core-profile.json'],
      [key, sourceGraph()(resolve(root, 'native/src/render-core.ts'))]));
  } else console.log(snapshot);
}
