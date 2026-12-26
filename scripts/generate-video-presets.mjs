import {readFile,writeFile} from 'node:fs/promises';

// Emit portable ESM through tsc. Vite 4 does not accept JSON import attributes.
const base = new URL('../src/video/',import.meta.url);
const table = JSON.parse(await readFile(new URL('presets.json',base),'utf8'));
const source = '// Generated from presets.json by scripts/generate-video-presets.mjs.\n' +
  'export default ' + JSON.stringify(table,null,2) + ' as const;\n';
const target = new URL('profiles.ts',base);
if (process.argv.includes('--check')) {
  if (await readFile(target,'utf8') !== source) throw new Error('Run node scripts/generate-video-presets.mjs.');
} else await writeFile(target,source);
