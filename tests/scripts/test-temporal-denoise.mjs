import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import {delay, launchChrome} from './reference-runtime.mjs';

const run = process.argv.includes('--preview-reconstruction') ? 'runPreviewReconstructionTests' : 'runTemporalDenoiseTests';
const root = fileURLToPath(new URL('../../', import.meta.url));
const server = await createServer({root, server: {host: '127.0.0.1', port: 0},
  optimizeDeps: {entries: ['tests/gpu/temporalDenoise.html'], include: ['oidn-webgpu']}});
let chrome;
try {
  await server.listen(); chrome = await launchChrome();
  for (const query of ['']) {
    const page = await chrome.page(`http://127.0.0.1:${server.httpServer.address().port}/tests/gpu/temporalDenoise.html${query}`);
    try {
      for (let i = 0; i < 300; i++) { if (await page.tab.evaluate(`typeof window.${run} === 'function'`)) break; await delay(100); }
      console.log(JSON.stringify(await page.tab.evaluate(`window.${run}()`)));
    } finally { await page.close(); }
  }
} finally { await chrome?.close(); await server.close(); }
