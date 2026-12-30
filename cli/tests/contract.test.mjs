import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {copyFile, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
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

test('still cache verifies output bytes and separates poses, settings and refresh', {skip:!native}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-stills-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const output = join(dir,'image.png');
  const render = async (...flags) => (await cli('still','--cache-dir',dir,'-o',output,...flags)).at(-1).frames;
  const miss = {total:1,rendered:1,reused:0};
  const hit = {total:1,rendered:0,reused:1};
  assert.deepEqual(await render(),miss);
  const original = await readFile(output);
  await rm(output);
  assert.deepEqual(await render(),hit);
  assert.deepEqual(await readFile(output),original);
  const folder = join(dir,'stills');
  const png = join(folder,(await readdir(folder)).find(name=>name.endsWith('.png')));
  await writeFile(png,Buffer.alloc(original.length));
  assert.deepEqual(await render(),miss);
  assert.deepEqual(await readFile(output),original);
  await writeFile(png+'.json','{');
  assert.deepEqual(await render(),miss);
  assert.deepEqual(await render('--spp','2'),miss);
  assert.deepEqual(await render('--t','0.125'),miss);
  assert.deepEqual(await render(),hit);
  assert.deepEqual(await render('--refresh-cache'),miss);
});

test('temporal cache verifies every input including context and requires all frames', {skip:!native}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-sequence-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const input = join(dir,'context.mjs');
  // Change only a context pose, without changing module bytes or the first requested frame.
  await writeFile(input,`
    export const output = {duration:0.14,fps:24,size:[96,64]};
    export function setup({THREE}) {
      const scene = new THREE.Scene();
      scene.add(new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial()));
      return {scene,camera:new THREE.PerspectiveCamera()};
    }
    export function frame({camera,frame}) { camera.position.z = frame === 0 ? Number(process.env.POSE) : 3; }
  `);
  const render = async pose => lines((await promisify(execFile)(process.execPath,[
    file('../dist/main.mjs'),'render',input,'--cache-dir',dir,'--preset','draft','--frames','1-2','-o',join(dir,'clip.mp4'),
  ],{env:{...process.env,POSE:String(pose)}})).stdout);
  const first = await render(2);
  const miss = {total:2,rendered:2,reused:0};
  const hit = {total:2,rendered:0,reused:2};
  assert.deepEqual(first.at(-1).frames,miss);
  assert.deepEqual((await render(2)).at(-1).frames,hit);
  assert.deepEqual((await render(4)).at(-1).frames,miss);
  assert.deepEqual((await render(4)).at(-1).frames,hit);
  await rm(first.find(r=>r.event==='frame').path);
  assert.deepEqual((await render(4)).at(-1).frames,miss);
});

test('independent frames survive a local edit and recover a partial sidecar', {skip:!native}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-edits-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const input = join(dir,'edit.mjs');
  const render = async position => {
    await writeFile(input,`
      export const output = {duration:.1,fps:24,size:[96,64],spp:1,denoise:'none'};
      export function setup({THREE}) {
        const scene = new THREE.Scene();
        scene.add(new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial()));
        return {scene,camera:new THREE.PerspectiveCamera()};
      }
      export function frame({camera,frame}) { camera.position.z = frame === 0 ? ${position} : 3; }
    `);
    return lines((await promisify(execFile)(process.execPath,[
      file('../dist/main.mjs'),'render',input,'--cache-dir',dir,'-o',join(dir,'clip.mp4'),
    ])).stdout);
  };
  const first = await render(2);
  assert.equal(first.at(-1).frames.rendered,3);
  const changed = await render(4);
  assert.deepEqual(changed.filter(r=>r.event==='frame').map(r=>r.frame),[0]);
  assert.equal(changed.at(-1).frames.reused,2);
  await writeFile(first.find(r=>r.event==='frame' && r.frame===2).path+'.json','{');
  assert.deepEqual((await render(4)).at(-1).frames,{total:3,rendered:1,reused:2});
});
