import {build} from 'esbuild';
import {chmod, readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

const fromHere = path => fileURLToPath(new URL(path, import.meta.url));
// The npm tarball ships these exact notices. Audit the bundler's dependency
// graph so a new transitive dependency cannot silently lose its license.
const licenses = new Map([
  ['oidn-webgpu', 'OIDNWeb-MIT.txt'],
  ['@petamoriken/float16', 'Float16-MIT.txt'],
]);
const checked = new Set();
async function bundle(options) {
  const {metafile} = await build({...options, metafile:true});
  for (const input of Object.keys(metafile.inputs)) {
    const match = /^(.*node_modules\/)((?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (!match) continue;
    const [, prefix, name] = match;
    const directory = prefix + name;
    if (checked.has(directory)) continue;
    const notice = licenses.get(name);
    if (!notice) throw new Error(`Review the bundled license for ${name} and add its notice.`);
    const installed = await readFile(directory + '/LICENSE', 'utf8');
    const packaged = await readFile(fromHere('../LICENSES/' + notice), 'utf8');
    if (installed.replaceAll('\r\n', '\n') !== packaged.replaceAll('\r\n', '\n')) {
      throw new Error(`Update LICENSES/${notice} for ${name}.`);
    }
    checked.add(directory);
  }
}

const outfile = fromHere('./dist/main.mjs');
await bundle({
  entryPoints: [fromHere('./src/main.mjs')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['three', 'three/*'],
  banner: {js: '#!/usr/bin/env node'},
});
await chmod(outfile, 0o755);

await bundle({
  entryPoints: [fromHere('./src/worker.mjs')],
  outfile: fromHere('./dist/worker.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
});

await bundle({
  entryPoints: [fromHere('./src/sdk.mjs')],
  outfile: fromHere('./dist/sdk.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['three', 'three/*'],
});
