import {fileURLToPath} from 'node:url';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'vite';
import {delay, launchChrome} from './reference-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cacheDir = mkdtempSync(join(tmpdir(), 'mutracer-path-guiding-tests-'));
const server = await createServer({root, cacheDir, server: {host: '127.0.0.1', port: Number(process.env.MUTRACER_GPU_TEST_PORT ?? 0), strictPort: true, hmr: false}});
let chrome;
try {
  await server.listen();
  chrome = await launchChrome();
  const page = await chrome.page(`http://127.0.0.1:${server.httpServer.address().port}/tests/gpu/pathGuiding.html`);
  try {
    for (let i = 0; i < 300; i++) {
      if (await page.tab.evaluate('typeof window.runPathGuidingGridTests === "function"')) break;
      await delay(100);
    }
    const suite = process.argv[2] ?? 'grid';
    const target = {capacity: 1024, cellSize: 0.5, target: true, kappaPrior: 0.0625, diffuseShare: true};
    const experiments = {
      'bias-vmf-target': target,
      'bias-vmf-mcpg2': {...target, candidates: 2},
      'bias-vmf-mcpg4': {...target, candidates: 4}
    };
    if (suite === 'grid') {
      console.log(JSON.stringify(await page.tab.evaluate('window.runPathGuidingGridTests()'), null, 2));
    } else if (suite === 'target') {
      console.log(JSON.stringify(await page.tab.evaluate('window.runPathGuidingTargetTest()'), null, 2));
    } else if (suite === 'bias' || suite === 'bias-vmf' || suite === 'bias-vmf-extended' || suite === 'bias-vmf-bsdf-mis' || Object.hasOwn(experiments, suite)) {
      const experiment = experiments[suite];
      const overrides = experiment ? '{...'+JSON.stringify(experiment)+',fixedBin:undefined}' : '{}';
      const firstRepeat = Number(process.env.MUTRACER_PATH_GUIDING_FIRST_REPEAT ?? 0);
      if (!Number.isSafeInteger(firstRepeat) || firstRepeat < 0 || firstRepeat > 65535) {
        throw new RangeError('Invalid first repeat index');
      }
      const bias = await page.tab.evaluate(`window.runPathGuidingBiasTests('${suite.startsWith('bias-vmf') ? 'vmf' : 'histogram'}', ${suite === 'bias-vmf-extended' || !!experiment}, ${suite === 'bias-vmf-bsdf-mis'}, ${overrides}, ${firstRepeat})`);
      console.log(JSON.stringify(bias, null, 2));
      if (bias.results.some(row => !row.image.passed || !row.roi.passed || row.expectedUnitMean === false)) process.exitCode = 1;
    } else if (suite === 'furnace' || suite === 'furnace-baseline') {
      const rows = [];
      for (const backend of ['webgpu', 'webgl']) {
        rows.push(await page.tab.evaluate(`window.runPathGuidingWhiteFurnace('${backend}')`));
      }
      console.log(JSON.stringify(rows, null, 2));
      if (suite === 'furnace' && rows.some(row => !row.passed)) process.exitCode = 1;
    } else if (suite === 'dynamic' || suite === 'dynamic-vmf') {
      console.log(JSON.stringify(await page.tab.evaluate(`window.runPathGuidingDynamicTests('${suite === 'dynamic-vmf' ? 'vmf' : 'histogram'}')`), null, 2));
    } else if (suite === 'limits') {
      console.log(JSON.stringify(await page.tab.evaluate('window.runPathGuidingStorageLimitTest()'), null, 2));
    } else if (suite === 'webgl') {
      console.log(JSON.stringify(await page.tab.evaluate('window.runPathGuidingWebGLFallback()'), null, 2));
    } else {
      throw new Error('Unknown GPU path guiding test suite: ' + suite);
    }
  } finally {
    await page.close();
  }
} finally {
  await chrome?.close();
  await server.close();
  rmSync(cacheDir, {recursive: true, force: true});
}
