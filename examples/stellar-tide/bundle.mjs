import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { build } from 'esbuild';
const layout = readFileSync('scratch/route.json');
const motion = readFileSync('scratch/rigid.bin');
const stride = (JSON.parse(layout).tiles.length + 1) * 7 * 4;
const delta = Buffer.from(motion);
// Bytewise temporal XOR keeps sleeping bodies compact and every float exact.
for (let i = delta.length - 1; i >= stride; i--) delta[i] ^= delta[i - stride];
const header = Buffer.alloc(4);
header.writeUInt32LE(layout.length);
const archive = gzipSync(Buffer.concat([header, layout, delta]), { level: 6 });
const check = gunzipSync(archive).subarray(4 + layout.length);
for (let i = stride; i < check.length; i++) check[i] ^= check[i - stride];
if (!motion.equals(check)) throw Error('Pose round trip failed');
const result = await build({
  entryPoints: ['replay.mjs'],
  write: false,
  bundle: true,
  minify: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
});
const license = readFileSync('node_modules/three/LICENSE', 'utf8');
const content = readFileSync('replay.html', 'utf8')
  .replace('DATA_HERE', () => archive.toString('base64'))
  .replace('AUDIO_HERE', () => readFileSync('scratch/contact.m4a').toString('base64'))
  .replace(
    'PROGRAM_HERE',
    () => '/*' + license + '*/\n' + result.outputFiles[0].text.replaceAll('</script', '<\\/script')
  );
writeFileSync('output/Stellar-Tide.html', content);
console.log({
  byteIdentical: motion.equals(check),
  archive: archive.length,
  html: Buffer.byteLength(content),
});
