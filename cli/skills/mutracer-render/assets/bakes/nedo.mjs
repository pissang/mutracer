// Optional export job for a separate https://github.com/manthrax/nedo-webgpu checkout.
// Run from a disposable project containing esbuild, playwright-core and three.
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const [, , checkout, output, scene] = process.argv;
if (!checkout || !output || !['drape21', 'drape41', 'ball'].includes(scene))
  throw Error('Use node nedo.mjs CHECKOUT NEW_DIRECTORY drape21|drape41|ball');
const weights = await readFile(join(checkout, 'public/nedo.bin'));
if (
  createHash('sha256').update(weights).digest('hex') !==
  '1e6d969912ff353553ab3ba1c70fde08852c9ce65ae355d7df5b08499a390e09'
)
  throw Error('Expected the NeDO 2026-12-05 weights');
const { outputFiles } = await build({
  stdin: {
    resolveDir: resolve(checkout),
    contents: `
    import {createSolver} from './src/gpu.js';
    import {sheet} from './src/cloth.js';
    import {buildExperiment} from './src/models.js';
    Object.assign(globalThis,{createSolver,sheet,buildExperiment});
  `,
  },
  bundle: true,
  loader: { '.wgsl': 'text' },
  write: false,
});
await mkdir(output);
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--headless=new'] });
try {
  const page = await browser.newPage();
  await page.route('**/*', (route) => {
    const { pathname, origin } = new URL(route.request().url());
    if (origin !== 'http://127.0.0.1') return route.abort();
    if (pathname === '/')
      return route.fulfill({ contentType: 'text/html', body: '<script src="/solver.js"></script>' });
    if (pathname === '/solver.js')
      return route.fulfill({ contentType: 'text/javascript', body: outputFiles[0].text });
    if (pathname === '/nedo.bin') return route.fulfill({ body: weights });
    return route.abort();
  });
  let saved = 0;
  await page.exposeFunction('saveFrame', async (bytes) => {
    await writeFile(join(output, ++saved + '.bin'), Buffer.from(bytes), { flag: 'wx' });
  });
  await page.goto('http://127.0.0.1/?grid=' + scene.slice(-2));
  await page.evaluate(async (name) => {
    const ball = name === 'ball',
      experiment = ball ? globalThis.buildExperiment('ball') : null;
    const mesh = ball ? experiment.model : globalThis.sheet;
    const solver = await globalThis.createSolver(ball ? 'beam' : 'cloth', experiment);
    try {
      const n = mesh.rest.length,
        indices = mesh.faces.flat();
      const buffer = new ArrayBuffer(8 + 12 * n + 4 * indices.length);
      const xyz = new Float32Array(buffer, 8, 3 * n);
      new Uint32Array(buffer, 0, 2).set([n, indices.length / 3]);
      new Uint32Array(buffer, 8 + xyz.byteLength).set(indices);
      xyz.set(mesh.rest.flat());
      for (let frame = 0; frame < 48; frame++) {
        if (frame) {
          let positions;
          for (let step = 0; step < 5; step++)
            positions = await solver.step(ball ? { ratio: 42000, damping: 0.7 } : { selfCollision: true }, 1);
          for (let i = 0; i < n; i++) xyz.set(positions.subarray(i * 4, i * 4 + 3), 3 * i);
        }
        if (!xyz.every(Number.isFinite)) throw Error('Non-finite simulation result');
        await globalThis.saveFrame(Array.from(new Uint8Array(buffer)));
      }
    } finally {
      solver.dispose();
    }
  }, scene);
  console.log(scene, saved, 'frames at 24 fps');
} finally {
  await browser.close();
}
