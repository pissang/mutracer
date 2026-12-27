import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {renderImage,renderVideo,validateVideo,Worker} from '@meimu/mutracer-node';
import {animation} from './fixtures/shot.mjs';

const native = process.env.MUTRACER_BIN;
const run = promisify(execFile);
const events = ({stdout}) => stdout.trim().split('\n').map(line=>JSON.parse(line));
const cli = (...args) => run(process.execPath,['dist/main.mjs',...args]).then(events);
const directory = async t => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-sdk-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
};
async function shot() {
  const bytes = await readFile(new URL('../../examples/assets/chess.glb',import.meta.url));
  const gltf = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer,'');
  const {spp,denoise,...input} = animation(THREE,gltf.scene);
  return input;
}

test('both imports are inert and the Worker API is retained', async () => {
  assert.equal(typeof Worker.open,'function');
  const api = createRequire(import.meta.url)('@meimu/mutracer-node');
  assert.equal(typeof api.renderVideo,'function');
  await assert.rejects(api.renderVideo({}),/Three.js/);
  await assert.rejects(validateVideo({...await shot(),preset:'unknown'}),/Unknown preset/);
});

test('module, native JSON and memory resolve the same candidate settings', {skip:!native},async () => {
  const input = await shot();
  for (const [name,spp] of Object.entries({draft:1,fast:2,balanced:4,high:8,final:16})) {
    const args = ['--preset',name];
    const a = await validateVideo({...input,preset:name});
    const b = (await cli('validate','tests/fixtures/shot.mjs',...args)).at(-1);
    const c = events(await run(native,['validate','tests/fixtures/shot.json',...args])).at(-1);
    for (const item of [a,b,c]) {
      assert.equal(item.settings.spp,spp);
      assert.equal(item.settings.denoise,spp < 4 ? 'oidn3Temporal':'temporal');
      assert.equal(item.warmupFrames,spp < 4 ? 8 : 0);
      assert.deepEqual(item.traceSize,[96,64]);
    }
    assert.deepEqual(b.settings.temporal.cuts,[2]);
    assert.equal(a.pixelSamples,c.cost.pixelSamples);
  }
  assert.equal((await validateVideo({...input,spp:32})).settings.spp,32);
  await assert.rejects(validateVideo({...input,upscale:2}),/upscale/);
  await assert.rejects(validateVideo({...input,temporal:{warmupFrames:2}}),/warmupFrames/);
  for (const [exe,args] of [[process.execPath,['dist/main.mjs','validate','examples/gltf-animation.js']],
      [native,['validate','tests/fixtures/shot.json']]]) {
    const validate = (...options)=>run(exe,[...args,'--preset','draft',...options]).then(events);
    assert.equal((await validate()).at(-1).settings.spp,1);
    assert.equal((await validate('--spp','2')).at(-1).settings.spp,2);
  }
});

test('memory matches CLI PNGs, preserves caller resources and drains cuts at 24 and 60 fps', {skip:!native},async t => {
  const dir = await directory(t);
  // Use deterministic traversal for byte comparisons under concurrent GPU load.
  const input = {...await shot(),tracer:'software'};
  let disposed = false;
  input.scene.userData.finish.addEventListener('dispose',()=>disposed=true);
  const camera = input.camera;
  const initial = camera.projectionMatrix.clone();
  for (const [preset,fps] of [['draft',60],['balanced',24]]) {
    const output = join(dir,preset+'.mp4');
    const args = ['--tracer',input.tracer,'--preset',preset,'--fps',String(fps),'-o',output];
    const records = await cli('render','tests/fixtures/shot.mjs',...args);
    assert.equal(records.find(x=>x.event==='device').settings.fps,fps);
    const frames = records.filter(x=>x.event==='frame');
    const rendered = [];
    const result = await renderVideo({...input,output:output+'.mp4',fps,preset,
      onFrame:({frame,t,bytes})=>{ assert.equal(t,frame/fps); rendered.push(bytes); }});
    assert.equal(rendered.length,Math.ceil(input.duration*fps));
    assert.equal(result.encoded,rendered.length);
    assert.equal(result.traversal,'software');
    assert.equal(result.submitted,result.encoded);
    assert.ok(result.device.name && result.traversal);
    for (const {frame,path} of frames) assert.deepEqual(rendered[frame],await readFile(path));
    assert.equal(camera.aspect,1);
    assert.ok(camera.projectionMatrix.equals(initial));
    assert.equal(disposed,false);
    const range = await renderVideo({...input,output:output+'.range.mp4',fps,preset,frames:[2,3],
      onFrame:({frame,bytes})=>assert.deepEqual(bytes,rendered[frame])});
    assert.equal(range.encoded,2);
    assert.equal(range.contextFrames,preset === 'draft' ? 2 : rendered.length-2);
  }
});

test('aborting or throwing leaves existing outputs intact and permits another job', {skip:!native},async t=>{
  const dir = await directory(t);
  const output = join(dir,'clip.mp4');
  const input = {...await shot(),output};
  await writeFile(output,'old');
  await assert.rejects(renderVideo(input),/already exists/);
  input.overwrite = true;
  const controller = new AbortController();
  await assert.rejects(renderVideo({...input,signal:controller.signal,onProgress({event}) {
    if (event==='submitted') controller.abort();
  }}),{name:'AbortError'});
  await assert.rejects(renderVideo({...input,onProgress({event}) {
    if (event==='device') throw new Error('stop');
  }}),{pointer:'/onProgress',message:'stop'});
  await assert.rejects(renderVideo({...input,frame(){throw new Error('bad pose');}}),{pointer:'/frame/0'});
  assert.equal(await readFile(output,'utf8'),'old');
  assert.deepEqual(await readdir(dir),['clip.mp4']);
  const result = await renderImage({...input,output:join(dir,'image.png'),time:0.05,spp:1});
  assert.equal(result.settings.denoise,'oidn');
  assert.equal(result.completed,1);
  assert.equal(result.settings.tracer,'hardware');
  assert.ok(result.traversal);
  assert.equal((await readFile(result.path)).readUInt32BE(16),96);
});

test('missing Large weights are visible before tracing and strict mode can reject them', {skip:!native},async t=>{
  const old = process.env.MUTRACER_OIDN_WEIGHTS;
  t.after(()=>{
    if (old === undefined) delete process.env.MUTRACER_OIDN_WEIGHTS;
    else process.env.MUTRACER_OIDN_WEIGHTS = old;
  });
  process.env.MUTRACER_OIDN_WEIGHTS = await directory(t);
  const input = await shot();
  const report = await validateVideo(input);
  assert.equal(report.model,'standard');
  assert.ok(report.warnings.some(w=>w.code==='W3'));
  await assert.rejects(validateVideo({...input,strict:true}),/MUTRACER_OIDN_WEIGHTS/);
  await assert.rejects(validateVideo({...input,temporal:{memoryBudget:1}}),/budget|memory/i);
});

test('native JSON resolves shot overrides and clears stale filter fields on preset switch',{skip:!native},async t=>{
  const dir = await directory(t);
  const path = join(dir,'shot.json');
  const shot = {version:1,output:{preset:'draft',spp:32,duration:1,size:[64,96],upscale:2,
    temporal:{warmupFrames:1,cuts:[2]}},objects:[{name:'card',shape:'sphere'}],
    camera:{position:[0,0,3],target:[0,0,0]}};
  await writeFile(path,JSON.stringify(shot));
  const validate = async (...args)=>events(await run(native,['validate',path,...args])).at(-1);
  assert.deepEqual((await validate()).traceSize,[32,48]);
  assert.equal((await validate()).settings.spp,32);
  const switched = await validate('--preset','high');
  assert.equal(switched.settings.spp,8);
  assert.equal(switched.warmupFrames,0);
  assert.deepEqual(switched.traceSize,[64,96]);
  await assert.rejects(validate('--preset','high','--warmup-frames','2'),/warmup/);
  await assert.rejects(validate('--preset','high','--upscale','2'),/upscale/);
});

test('missing native installation gives a platform-specific repair',async t=>{
  const saved = process.env.MUTRACER_BIN;
  t.after(()=>{
    if (saved === undefined) delete process.env.MUTRACER_BIN;
    else process.env.MUTRACER_BIN = saved;
  });
  process.env.MUTRACER_BIN = join(await directory(t),'absent');
  await assert.rejects(validateVideo(await shot()),new RegExp('npm install @meimu/mutracer-node-'+process.platform+'-'+process.arch));
});

test('native preflight includes history and MP4 ranges at the effective rate',{skip:!native},async t=>{
  const dir = await directory(t);
  for (const preset of ['draft','balanced']) {
    const args = ['tests/fixtures/shot.json','--tracer','software','--preset',preset,'--fps','60','--frames','2-3'];
    const {cost,settings} = events(await run(native,['validate',...args])).at(-1);
    const node = await validateVideo({...await shot(),tracer:'software',preset,fps:60,frames:[2,3]});
    assert.equal(settings.fps,60);
    assert.equal(cost.frames,2);
    assert.equal(cost.pixelSamples,node.pixelSamples);
    assert.equal(cost.estimatedContextFrames,node.estimatedContextFrames);
    const output = join(dir,preset+'.mp4');
    const full = join(dir,preset+'-full.mp4');
    await run(native,['render',...args,'-o',output]);
    await run(native,['render',...args.slice(0,-2),'-o',full]);
    for (const name of ['frame_000002.png','frame_000003.png']) {
      assert.deepEqual(await readFile(join(output+'.frames',name)),await readFile(join(full+'.frames',name)));
    }
  }
});

test('consumer failures prevent encoding and publication',{skip:!native},async t=>{
  const dir = await directory(t);
  const input = {...await shot(),output:join(dir,'clip.mp4')};
  await assert.rejects(renderVideo({...input,onFrame(){throw new Error('png failed');}}),
    {pointer:'/onFrame',message:'png failed'});
  assert.deepEqual(await readdir(dir),[]);
  input.scene.userData.finish.map = new THREE.CanvasTexture({});
  await assert.rejects(validateVideo(input),/CanvasTexture.*DataTexture/);
});

test('invalid render settings and encoder failures never publish partial movies',
  {skip:!native || process.platform === 'win32'},async t=>{
    const dir = await directory(t);
    const output = join(dir,'old.mp4');
    await writeFile(output,'original');
    const shim = join(dir,'mutracer');
    const input = {...await shot(),output,overwrite:true};
    process.env.MUTRACER_BIN = shim;
    process.env.REAL_MUTRACER = native;
    t.after(()=>{process.env.MUTRACER_BIN = native; delete process.env.REAL_MUTRACER;});
    await writeFile(shim,`#!/bin/sh
if [ "$1" = serve ]; then exec "$REAL_MUTRACER" "$@"; fi
printf 'partial MP4' > "$6"
echo '{"event":"sequence","message":"ffmpeg was unavailable"}'
`,{mode:0o755});
    await assert.rejects(renderVideo(input),error=>error.pointer==='/output' && error.hint.includes('ffmpeg'));
    const retries=[];
    await assert.rejects(renderVideo({...input,onProgress:({event,attempt})=>{
      if(event==='retry') retries.push(attempt);
    },frame:input.frame,render:{bounces:0}}),/bounce/i);
    assert.deepEqual(retries,[]);
    assert.equal(await readFile(output,'utf8'),'original');
    assert.deepEqual((await readdir(dir)).sort(),['mutracer','old.mp4']);
  });
