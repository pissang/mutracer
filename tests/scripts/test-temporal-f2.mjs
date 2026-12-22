import {mkdirSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {ready, root, serve} from './reference-capture.mjs';
import {launchChrome} from './reference-runtime.mjs';

const variant = process.argv[2] ?? 'adaptive';
const replay = variant === 'edges';
if (!replay && !['webgl','long','fixed','halfShort','shortLong','oneLong','adaptive','adaptiveHalf',
  'adaptiveOne','adaptiveShort','adaptiveBudget'].includes(variant)) throw Error('Unknown variant');
const out = resolve(process.env.F2_OUTPUT ?? '.cache/f2', variant);
mkdirSync(out, {recursive: true});
const server = await serve(root, out, resolve(root, replay ? 'tests/gpu/temporalF2Replay.js' : 'tests/gpu/temporalF2.js'));
let chrome;
try {
  chrome = await launchChrome();
  const page = await chrome.page(server.url);
  try {
    await ready(page.tab);
    const data = await page.tab.evaluate(`window.runBenchmark(${JSON.stringify(variant)})`);
    writeFileSync(resolve(out, 'run.json'), JSON.stringify(data, null, 2));
    console.log(data);
  } finally { await page.close(); }
} finally { await chrome?.close(); await server.close(); }
