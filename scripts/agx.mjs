import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {serve, ready, root} from './reference-capture.mjs';
import {launchChrome} from './reference-runtime.mjs';

const out = resolve(process.env.MUTRACER_AGX_OUTPUT ?? '.cache/agx');
mkdirSync(out, {recursive: true});
const server = await serve(root, out, resolve(root, 'tests/gpu/agxCapture.ts'));
let chrome;
try {
  chrome = await launchChrome();
  const page = await chrome.page(server.url);
  try {
    await ready(page.tab);
    console.log(await page.tab.evaluate('window.runBenchmark()'));
  } finally {
    await page.close();
  }
} finally {
  await chrome?.close();
  await server.close();
}
