import {createServer} from 'vite';
import {fileURLToPath} from 'node:url';
import {launchChrome, delay} from './reference-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const server = await createServer({root, configFile: false, optimizeDeps: {entries: []},
  server: {host: '127.0.0.1', port: 0, hmr: false}});
await server.listen();
let chrome;
try {
  chrome = await launchChrome();
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port + '/tests/gpu/';
  const page = await chrome.page(origin + 'shaderCompilation.html');
  try {
    const cases = await page.tab.evaluate(`(async () => {
      const {capture} = await import('./shaderCompilation.ts');
      const {captures} = await capture('bvh2', ['plain', 'source-over-random', 'dispersion', 'source-over-dispersion'], 2, 17, true);
      return captures.map(({name, data, compilation}) => ({
        name, finite: data.every(Number.isFinite), status: compilation?.status
      }));
    })()`);
    if (cases.length !== 4 || cases.some(test => !test.finite || test.status !== 'ready')) {
      throw new Error('A cache-enabled shader variant failed: ' + JSON.stringify(cases));
    }
    console.log(JSON.stringify({test: 'shaderCompilation', cases}));
  } catch (error) {
    console.error(error); process.exitCode = 1;
  } finally { await page.close(); }
  const url = origin + 'radianceCache.html';
  for (const [query, test] of [
    ['', 'captureRadianceCache'], ['', 'captureRadianceCacheFallback'], ['?webgl', 'captureRadianceCacheFallback']
  ]) {
    const page = await chrome.page(url + query);
    try {
      for (let attempt = 0; !await page.tab.evaluate('!!window.' + test); attempt++) {
        if (attempt >= 200) throw new Error('Radiance cache fixture did not load');
        await delay(100);
      }
      console.log(JSON.stringify({test, ...await page.tab.evaluate(test + '()')}));
    } catch (error) {
      console.error(error); process.exitCode = 1;
    } finally { await page.close(); }
  }
} finally { await chrome?.close(); await server.close(); }
