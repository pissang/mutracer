// Release-profile camera orbit benchmark (procedural large-instance presets or local GLB).
import {spawnSync} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(`Usage: npm run native:orbit-perf -- [options]
  --preset S|M|L|LI        Procedural instance preset (default: M = 4096; LI = 110000)
  --instances N            Override procedural instance count
  --model /path/file.glb   Benchmark a local glTF/GLB model instead of a procedural scene
  --backend hardware|software  Rendering backend (default: hardware)
  --temporal on|off|both   Temporal preview mode (default: both)
  --width N --height N     Viewport size (default: 1280 x 720)
  --frames N               Measured steady-state orbit frames (default: 24)
Build the AOT archive first (npm run native:scene:static) or set MUTRACER_AOT_ARCHIVE.`);
  process.exit(0);
}

const presets = {S: 256, M: 4096, L: 20000, LI: 110000};
const value = (key, fallback) => {
  const index = args.indexOf(`--${key}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const env = {...process.env};
if (!env.MUTRACER_AOT_ARCHIVE) {
  env.MUTRACER_AOT_ARCHIVE = resolve(root, '.native-build/scene-core/libmutracer_aot.a');
}
if (!env.CARGO_TARGET_DIR) {
  env.CARGO_TARGET_DIR = resolve(root, '.native-build/host-target');
}

const preset = value('preset', 'M');
const instances = value('instances', String(presets[preset] ?? 4096));
const model = value('model', null);
const backend = value('backend', 'hardware');
const width = value('width', '1280');
const height = value('height', '720');
const frames = value('frames', '24');
const temporalOpt = value('temporal', 'both');
const modes = temporalOpt === 'both' ? ['off', 'on'] : [temporalOpt];

for (const temporal of modes) {
  const cargoArgs = [
    'run', '--release', '--locked',
    '--manifest-path', 'native/host/Cargo.toml',
    '--features', 'viewer-support',
    '--example', 'orbit-perf', '--',
    '--backend', backend,
    '--width', width,
    '--height', height,
    '--frames', frames,
    '--temporal', temporal,
    ...(model ? ['--model', model] : ['--instances', instances])
  ];
  const result = spawnSync('cargo', cargoArgs, {cwd: root, env, stdio: 'inherit'});
  if (result.error || result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
