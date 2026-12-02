import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import {delay, launchChrome} from './reference-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cacheDir = mkdtempSync(join(tmpdir(), 'mutracer-temporal-denoise-tests-'));
const server = await createServer({root, cacheDir,
  server: {host: '127.0.0.1', port: Number(process.env.MUTRACER_GPU_TEST_PORT ?? 0), strictPort: true}});
let chrome;
try {
  await server.listen(); chrome = await launchChrome();
  for (const query of ['', '?webgl']) {
    const page = await chrome.page(`http://127.0.0.1:${server.httpServer.address().port}/tests/gpu/temporalDenoise.html${query}`);
    try {
      for (let i = 0; i < 300; i++) { if (await page.tab.evaluate('typeof window.runTemporalDenoiseTests === "function"')) break; await delay(100); }
      console.log(JSON.stringify(await page.tab.evaluate('window.runTemporalDenoiseTests()')));
    } finally { await page.close(); }
  }
} finally {
  await chrome?.close();
  await server.close();
  rmSync(cacheDir, {recursive: true, force: true});
}
