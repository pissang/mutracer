import {fileURLToPath} from 'node:url';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'vite';
import {delay, launchChrome} from './reference-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cacheDir = mkdtempSync(join(tmpdir(), 'mutracer-openpgl-tests-'));
const server = await createServer({root, cacheDir, server: {host: '127.0.0.1', port: 0, strictPort: true, hmr: false}});
let chrome;
try {
  await server.listen();
  chrome = await launchChrome();
  const page = await chrome.page(`http://127.0.0.1:${server.httpServer.address().port}/tests/gpu/openpgl.html`);
  try {
    for (let i = 0; i < 150; i++) {
      if (await page.tab.evaluate('typeof window.runOpenPGLQuery === "function"')) break;
      await delay(100);
    }
    const suite = process.argv[2] ?? 'query';
    const spatial = () => {
      const [threshold, prefix, ...inputs] = process.argv.slice(3);
      const heldOutIndex = inputs.indexOf('--held-out');
      const batchPaths = heldOutIndex < 0 ? inputs : inputs.slice(0, heldOutIndex);
      if (!threshold || !prefix || !batchPaths.length) {
        throw new Error('training requires a leaf threshold, native output prefix and one or more sample TSV files');
      }
      const readBatch = path => readFileSync(path, 'utf8').trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
      const batches = batchPaths.map(readBatch);
      const heldOut = heldOutIndex < 0 ? undefined : readBatch(inputs[heldOutIndex + 1]);
      const references = batchPaths.map((_, index) => JSON.parse(readFileSync(prefix + '-' + index + '.json', 'utf8')));
      return 'window.runOpenPGLTraining(' + JSON.stringify({batches, references, heldOut, maxSamplesPerLeaf: Number(threshold)}) + ')';
    };
    const expressions = {
      training: suite === 'training' ? spatial() : undefined,
      'large-leaf': 'window.runOpenPGLLargeLeaf()',
      query: 'window.runOpenPGLQuery()',
      'query-truncated': 'window.runOpenPGLQuery(0.25)',
      fluence: 'window.runOpenPGLFluence()',
      recording: 'window.runOpenPGLRecording()',
      overflow: 'window.runOpenPGLOverflow()',
      online: 'window.runOpenPGLOnlineSmoke()',
      freeze: 'window.runOpenPGLOnlineSmoke(6)',
      extensions: 'window.runOpenPGLExtensions()',
      bias: 'window.runPathGuidingBiasTests()',
      'bias-extended': 'window.runPathGuidingBiasTests(false, true)',
      'bias-ris-fixed': 'window.runPathGuidingBiasTests(false, false, {surfaceSampling:"ris"})',
      'bias-ris-options': 'window.runPathGuidingBiasTests(true, true, {surfaceSampling:"ris",guidedRR:true,incomingRadianceRIS:true,adaptiveAlpha:true})',
      'bias-online': 'window.runPathGuidingBiasTests(true)',
      'bias-volume': 'window.runPathGuidingBiasTests(true, false, {}, true)',
      'bias-volume-options': 'window.runPathGuidingBiasTests(true, false, {guidedRR:true,incomingRadianceRIS:true,adaptiveAlpha:true}, true)',
      'bias-volume-extended': 'window.runPathGuidingBiasTests(true, true, {}, true)',
      'bias-options': 'window.runPathGuidingBiasTests(true, false, {guidedRR:true,incomingRadianceRIS:true,adaptiveAlpha:true})',
      furnace: '(async () => [await window.runPathGuidingWhiteFurnace("webgpu"), await window.runPathGuidingWhiteFurnace("webgl"), await window.runPathGuidingWhiteFurnace("webgpu", "fixed"), await window.runPathGuidingWhiteFurnace("webgpu", "online")])()',
      'furnace-ris': '(async () => [await window.runPathGuidingWhiteFurnace("webgpu", "fixed", {surfaceSampling:"ris"}), await window.runPathGuidingWhiteFurnace("webgpu", "online", {surfaceSampling:"ris"})])()',
      'furnace-ris-online': '(async () => [await window.runPathGuidingWhiteFurnace("webgpu", "online", {surfaceSampling:"ris"})])()',
      'furnace-webgpu-guided': '(async () => [await window.runPathGuidingWhiteFurnace("webgpu", "fixed"), await window.runPathGuidingWhiteFurnace("webgpu", "online")])()',
      'public-toggle': 'window.runOpenPGLPublicToggle()',
      webgl: 'window.runPathGuidingWebGLFallback()',
      'variant-fallbacks': 'window.runOpenPGLVariantFallbacks()',
      limits: 'window.runPathGuidingStorageLimitTest()'
    };
    if (!expressions[suite]) throw new Error(`Unknown test suite: ${suite}`);
    const result = await page.tab.evaluate(expressions[suite]);
    console.log(JSON.stringify(result, null, 2));
    if (result.results?.some(row => !row.image.passed || !row.roi.passed || row.expectedUnitMean === false) ||
        (suite.startsWith('furnace') && result.some(row => !row.passed)) ||
        (suite === 'training' && result.batches.some(row => !row.direction.passed))) process.exitCode = 1;
  } finally {
    await page.close();
  }
} finally {
  await chrome?.close();
  await server.close();
  rmSync(cacheDir, {recursive: true, force: true});
}
