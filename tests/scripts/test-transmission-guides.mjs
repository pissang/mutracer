import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import {delay, launchChrome} from './reference-runtime.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const server = await createServer({root, configFile: false, optimizeDeps: {noDiscovery: true}, server: {host: '127.0.0.1', port: 0}});
let chrome;
try {
  await server.listen();
  chrome = await launchChrome();
  for (const backend of ['webgpu', 'webgl']) {
    const page = await chrome.page(`http://127.0.0.1:${server.httpServer.address().port}/tests/gpu/transmissionGuides.html?${backend}`);
    try {
      const deadline = Date.now() + 180_000;
      let result;
      while (!result && Date.now() < deadline) {
        await delay(100);
        result = await page.tab.evaluate('window.transmissionGuideResult');
      }
      if (!result || result.error || result.backend !== backend || result.failures.length) {
        throw Error(`${backend}: ${JSON.stringify(result) ?? 'timed out'}`);
      }
      console.log(JSON.stringify(result));
    } finally { await page.close(); }
  }
} finally {
  await chrome?.close();
  await server.close();
}
