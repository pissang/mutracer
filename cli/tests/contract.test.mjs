import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {copyFile, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createFile} from 'mp4box';

const native = process.env.MUTRACER_BIN;
const file = name => fileURLToPath(new URL(name,import.meta.url));
const shot = file('fixtures/shot.mjs');
const lines = stdout => stdout.trim().split('\n').map(line => JSON.parse(line));
const cli = async (command,...args) => lines((await promisify(execFile)(process.execPath,
  [file('../dist/main.mjs'),command,shot,...args])).stdout);

test('old render failures keep the command, exit code and JSON summary', async () => {
  await assert.rejects(cli('render','--frames','4','-o','unused.mp4'),error => {
    assert.equal(error.code,2);
    const [start,summary] = lines(error.stdout);
    assert.equal(start.command,'render');
    assert.equal(summary.ok,false);
    assert.equal(summary.error.code,2);
    assert.match(summary.error.message,/Frame/);
    return true;
  });
});

test('Windows MP4 duration matches the frame count for short clips and preview strides', {
  skip: !native || process.platform !== 'win32',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mutracer-timing-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const still = join(dir, 'frame0.png');
  await cli('still', '--t', '0', '-o', still);
  const output = join(dir, 'clip.mp4');
  const rates = [[24,1], [24,1], [24,2], [25,1], [60,1]];
  for (const [index, [fps, stride]] of rates.entries()) {
    if (index) await copyFile(still, join(dir, `frame${index}.png`));
    const count = index + 1;
    await promisify(execFile)(native, ['encode', dir, '--fps', String(fps), '--stride', String(stride), '-o', output]);
    const data = Uint8Array.from(await readFile(output)).buffer;
    data.fileStart = 0;
    const mp4 = createFile();
    let track;
    mp4.onReady = info => { [track] = info.videoTracks; };
    mp4.appendBuffer(data);
    mp4.flush();
    assert.equal(track.nb_samples, count);
    assert.equal(track.duration * fps, count * stride * track.timescale, `${count} frames at ${fps}/${stride} fps`);
  }
});

test('legacy shot, still, preview, inclusive range and verified resume', {skip:!native}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-contract-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const [module] = await cli('validate');
  const json = lines((await promisify(execFile)(native,['validate',file('fixtures/shot.json')])).stdout).at(-1);
  assert.equal(json.cost.frames,4);
  assert.equal(module.pixelSamples,96*64*4);
  assert.equal(module.pixelSamples,json.cost.pixelSamples);
  const still = join(dir,'frame.png');
  await cli('still','--t','0.125','-o',still);
  assert.equal((await readFile(still)).readUInt32BE(16),96);
  const preview = await cli('preview','-o',join(dir,'preview.mp4'));
  assert.deepEqual(preview.filter(x=>x.event==='frame').map(x=>[x.frame,x.samples]),[[0,8],[2,8]]);
  assert.deepEqual(preview.find(x=>x.event==='device').settings.size,[384,216]);
  const render = () => cli('render','--frames','1-3','-o',join(dir,'clip.mp4'));
  const events = await render();
  assert.deepEqual(events.filter(x=>x.event==='frame').map(x=>x.t),[1/24,2/24,3/24]);
  assert.equal(events.at(-2).frames,3);
  assert.deepEqual((await render()).at(-1).frames,{total:3,rendered:0,reused:3});
});
