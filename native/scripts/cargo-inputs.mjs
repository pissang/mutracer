// Hosted checkouts give identical sources a fresh mtime. Keep the input record
// in the same immutable cache as Cargo's targets. Never take paths from it.
import {fileURLToPath} from 'node:url';
import {hashTree} from './aot-cache.mjs';
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, readFileSync, utimesSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {tinyBvhManifest} from '../../scripts/fetch-tinybvh.mjs';

export function restoreCargoInputs(record, files, settings) {
  const times = [];
  for (const file of files) {
    const stat = lstatSync(file);
    if (!stat.isFile()) throw Error('Expected a regular Cargo input: ' + file);
    // Actions' tar archives preserve whole seconds on all three platforms.
    times.push(Math.floor(stat.mtimeMs / 1000));
  }
  const key = hashTree(process.cwd(), files, settings);
  if (existsSync(record)) {
    const prior = JSON.parse(readFileSync(record, 'utf8'));
    if (prior.key === key && Array.isArray(prior.times) && prior.times.length === files.length &&
        prior.times.every((time, i) => Number.isSafeInteger(time) && time > 0 && time <= times[i])) {
      files.forEach((file, i) => utimesSync(file, prior.times[i], prior.times[i]));
      return true;
    }
  }
  mkdirSync(dirname(record), {recursive:true});
  writeFileSync(record, JSON.stringify({key, times}));
  return false;
}

function hostInputs(root) {
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'native/host', 'native/include',
    'native/src/mutracer-internal-layout.h', 'native/schemas', 'native/tests/fixtures',
    'tests/fixtures', 'oidn/weights', 'src/tinybvh'], {cwd: root, encoding: 'utf8'});
  return tracked.split('\0').filter(Boolean).map(file => resolve(root, file));
}

function environment() {
  const {ImageVersion, SDKROOT, VCToolsVersion, WindowsSDKVersion, MACOSX_DEPLOYMENT_TARGET} = process.env;
  return {ImageVersion, SDKROOT, VCToolsVersion, WindowsSDKVersion, MACOSX_DEPLOYMENT_TARGET};
}

export function prepareHostedCargo(root, target, archive, include) {
  const files = [...hostInputs(root), archive, ...tinyBvhManifest.files.map(({file}) => resolve(include, file))];
  const hit = restoreCargoInputs(resolve(target, 'inputs.json'), files, environment());
  console.log('Cargo host inputs: ' + (hit ? 'unchanged' : 'new snapshot'));
}

const here = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === here) {
  const root = resolve(dirname(here), '../..');
  console.log('host=' + hashTree(root, [...hostInputs(root), 'native/Cargo.lock'], environment()));
}
