import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import {launchChrome} from './reference-runtime.mjs';

// The viewer config enables the viewport denoiser and its display AOVs.
const root = fileURLToPath(new URL('../../', import.meta.url));
const cacheDir = mkdtempSync(join(tmpdir(), 'mutracer-materialx-'));
let server, chrome;
try {
  server = await createServer({
    configFile: join(root, 'viewer/vite.config.ts'), cacheDir,
    server: {host: '127.0.0.1', port: 0, open: false, hmr: false, watch: null, fs: {allow: [root]}},
    plugins: [{name: 'materialx-regression', configureServer(vite) {
      vite.middlewares.use('/materialx-test.html', (_, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><body></body>');
      });
    }}]
  });
  await server.listen();
  chrome = await launchChrome();
  const page = await chrome.page('http://127.0.0.1:' + server.httpServer.address().port + '/materialx-test.html');
  try {
    const url = '/@fs/' + join(root, 'tests/gpu/viewerMaterialX.ts').replaceAll('\\', '/');
    const query = '/@fs/' + join(root, 'tests/gpu/materialQuery.ts').replaceAll('\\', '/');
    const coverage = await page.tab.evaluate(`import(${JSON.stringify(query)}).then(m => m.run())`);
    const results = await page.tab.evaluate(`import(${JSON.stringify(url)}).then(m => m.run())`);
    console.log(JSON.stringify({coverage, ...results}, null, 2));
  } finally {
    await page.close();
  }
} finally {
  try { await chrome?.close(); }
  finally {
    await server?.close();
    rmSync(cacheDir, {recursive: true, force: true});
  }
}
