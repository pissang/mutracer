import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {launchChrome,delay} from './reference-runtime.mjs';

async function waitFor(tab, expression) {
  const deadline = Date.now() + 120000;
  while (!await tab.evaluate(expression)) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + expression);
    await delay(100);
  }
}

async function check(browser,url,editor) {
  const page = await browser.page(url);
  const {tab} = page;
  try {
    await waitFor(tab,"!!document.querySelector('#export')?.onclick");
    assert.equal(await tab.evaluate("performance.getEntriesByType('resource').some(e=>e.name.includes('mp4box'))"),false);
    if (editor) {
      await tab.evaluate("document.querySelector('#rotate').checked=true; document.querySelector('#export').click()");
      await waitFor(tab,"document.querySelector('output').value.includes(' / ')");
      assert.ok(await tab.evaluate("document.querySelector('#roughness').disabled"));
      await tab.evaluate("document.querySelector('#export').click()");
      await waitFor(tab,"!document.querySelector('#roughness').disabled");
      assert.equal(await tab.evaluate("document.querySelector('output').value"),'Cancelled');
    } else {
      await tab.evaluate("document.querySelector('select').value='balanced'");
    }
    await tab.evaluate("document.querySelector('#export').click()");
    await waitFor(tab,editor ? "!document.querySelector('#roughness').disabled" : "!document.querySelector('#export').disabled");
    assert.equal(await tab.evaluate("document.querySelector('output').value"),'48 / 48');
    if (editor) assert.ok(await tab.evaluate("document.querySelector('#rotate').checked"));
    const video = await tab.evaluate(`new Promise((resolve,reject)=>{
      const player = document.createElement('video');
      player.onloadeddata = () => resolve([player.videoWidth,player.videoHeight,player.duration]);
      player.onerror = () => reject(new Error(player.error.message));
      player.src = document.querySelector('a[download]').href;
    })`);
    assert.deepEqual(video,[640,360,2]);
    console.log(url,video);
  } finally {await page.close();}
}

const server = await createServer({
  optimizeDeps:{entries:['examples/video.html','examples/three.html'],include:['oidn-webgpu/lib/hdrTransfer.js','mp4box']},
  server:{host:'127.0.0.1'}
});
try {
  await server.listen();
  const browser = await launchChrome();
  try {
    const base = server.resolvedUrls.local[0];
    await check(browser,base+'examples/three.html',true);
    await check(browser,base+'examples/video.html',false);
  } finally {await browser.close();}
} finally {await server.close();}
