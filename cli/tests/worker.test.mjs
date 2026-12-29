import {spawn} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Worker} from '../src/worker.mjs';

const originalBinary = process.env.MUTRACER_BIN;

function openScriptWorker(source) {
  return Worker.open({
    launch: (args, stdio) => spawn(process.execPath, ['--input-type=module', '--eval', source, '--', ...args], {stdio}),
  });
}

test('rejects missing or invalid descriptor limits during the worker handshake', async () => {
  for (const maxDescriptorBytes of [undefined, null, 0, -1, 1.5, '512', 2 ** 32]) {
    const hello = {protocol:1, capabilities:['descriptor-v9','image-decode'], maxPayloadBytes:512, maxDescriptorBytes};
    await assert.rejects(openScriptWorker(`
process.stdin.once('data', line => {
  console.log(JSON.stringify({...${JSON.stringify(hello)}, type:'ok', id:JSON.parse(line).id}));
});
`), {code:2, message:/maxDescriptorBytes.*matching native worker/});
  }
});

test('forwards each structured native warning once', async () => {
  const warning = {
    code: 'unsupported-transport',
    pointer: '',
    message: 'A graph material falls back under caustic transport.',
    hint: 'Disable lightTracing and photonMapping.',
  };
  const nativeWorker = await openScriptWorker(`
import readline from 'node:readline';
const input = readline.createInterface({input: process.stdin});
input.on('line', line => {
  const request = JSON.parse(line);
  const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
  if (request.type === 'hello') {
    send({type: 'ok', id: request.id, protocol: 1, maxDescriptorBytes: 1024, capabilities: ['descriptor-v9', 'image-decode']});
  } else {
    const warning = ${JSON.stringify(warning)};
    send({type: 'progress', id: request.id, warning});
    send({type: 'progress', id: request.id, warning});
    send({type: 'ok', id: request.id});
  }
});
`);
  const warnings = [];
  const errors = [];
  const originalError = console.error;
  console.error = message => errors.push(message);
  try {
    nativeWorker.onWarning = value => warnings.push(value);
    await nativeWorker.request('check', {frame: 0, t: 0});
    assert.deepEqual(warnings, [warning]);
    assert.equal(errors.length, 1);
  } finally {
    console.error = originalError;
    await nativeWorker.close();
  }
});

test('sends only the camera record when nothing else in the descriptor changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mutracer-worker-'));
  const log = join(directory, 'requests.jsonl');
  const nativeWorker = await openScriptWorker(`
import {appendFileSync} from 'node:fs';
let pending = Buffer.alloc(0), header;
process.stdin.on('data', chunk => {
  pending = Buffer.concat([pending, chunk]);
  for (;;) {
    if (!header) {
      const end = pending.indexOf(10);
      if (end < 0) return;
      header = JSON.parse(pending.subarray(0, end));
      pending = pending.subarray(end + 1);
    }
    const size = header.bytes === undefined ? 0 : 4 + header.bytes;
    if (pending.length < size) return;
    pending = pending.subarray(size);
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(header) + '\\n');
    const capabilities = ['descriptor-v9', 'image-decode', 'descriptor-camera'];
    process.stdout.write(JSON.stringify({type: 'ok', id: header.id, protocol: 1, maxDescriptorBytes: 1024, capabilities}) + '\\n');
    header = undefined;
  }
});
`);
  try {
    const base = new Uint8Array(1024);
    const moved = base.slice();
    moved[64 * 4 + 20] = 1;
    const edited = moved.slice();
    edited[900] = 1;
    const camera = [256, 384];
    await nativeWorker.scene(base, camera);
    await nativeWorker.scene(moved, camera);
    await nativeWorker.scene(moved, camera);
    await nativeWorker.scene(edited, camera);
    await nativeWorker.request('scene', {format: 'descriptor-v9'}, edited);
    await nativeWorker.scene(edited, camera);
    const {readFile} = await import('node:fs/promises');
    const requests = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).slice(1);
    assert.deepEqual(requests.map(({type, bytes}) => [type, bytes]), [
      ['scene', 1024], ['camera', 128], ['camera', 128], ['scene', 1024], ['scene', 1024], ['scene', 1024],
    ]);
  } finally {
    await nativeWorker.close();
    await rm(directory, {recursive: true, force: true});
  }
});

test('a cropped capture reports PNG dimensions and does not crop the next render', {skip: !originalBinary}, async () => {
  const worker = await Worker.open();
  try {
    const scene = {
      version: 1, output: {size: [128,96], duration: 1, fps: 3, spp: 1, denoise: 'none'},
      objects: [{name:'ball', shape:'sphere'}], camera: {position:[0,0,3], target:'ball'}
    };
    await worker.request('scene', {format: 'shot-json'}, Buffer.from(JSON.stringify(scene)));
    const check = async (frame, settings, size) => {
      const {header, bytes} = await worker.request('render', {frame, t:frame / 3, settings});
      assert.deepEqual([header.width, header.height], size);
      assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], size);
    };
    await check(0, {experimentalCapture:true, experimentalScan:true, region:[2,4,28,30]}, [28,30]);
    await check(1, {}, [128,96]);
    await check(2, {experimentalCapture:true}, [128,96]);
  } finally {
    await worker.close();
  }
});

test('temporal plans distinguish requested auto, scene selection and shot v1 defaults', {skip: !originalBinary}, async () => {
  const worker = await Worker.open();
  try {
    for (const [specularRoughness, temporal, expected] of [
      [0.01, {reflectionMotion: 'auto'}, true],
      [0.01, {}, true],
      [0.01, {reflectionMotion:false}, false],
      [0.9, {reflectionMotion: 'auto'}, false],
      [0.9, {reflectionMotion: true}, true],
      [0.01, {strength: 0.75, historyInvalidation: 'manual'}, true],
    ]) {
      const scene = {
        version: 1, output: {size: [128,96], duration: 1, fps: 3, spp: 1, denoise: 'temporal', sampleSequence: 'frame'},
        objects: [{name: 'ball', shape: 'sphere', material: {specularRoughness}}],
        camera: {position: [0,0,3], target: 'ball'}
      };
      await worker.request('scene', {format: 'shot-json'}, Buffer.from(JSON.stringify(scene)));
      const {header} = await worker.request('render', {frame: 0, t: 0, settings: {temporal}});
      const plan = header.plan.temporal;
      assert.equal(plan.requested.reflectionMotion, temporal.reflectionMotion ?? 'auto');
      assert.equal(plan.selected.reflectionMotion, expected);
      const stable = expected && temporal.historyInvalidation !== 'manual';
      assert.equal(plan.selected.stabilizationRadius, stable ? 4 : 0);
      assert.equal(plan.requested.strength, temporal.strength ?? 0.5);
      assert.equal(plan.selected.strength, stable ? 0.5 : 0.15);
      assert.equal(header.plan.latency, stable ? 23 : 19);
      assert.equal(plan.reduced, false);
      await worker.request('flush');
      assert.equal((await worker.request('flush')).header.done, true);
    }
  } finally {
    await worker.close();
  }
});

test('OIDN 3 outputs immediately, preserves the stream across edits and accepts explicit cuts', {skip: !originalBinary}, async () => {
  const worker = await Worker.open();
  try {
    const scene = {
      version: 1, output: {size: [64,48], duration: 1, fps: 4, spp: 1},
      objects: [{name:'ball', shape:'sphere'}], camera: {position:[0,0,3], target:'ball'}
    };
    const settings = {denoise:'oidn3Temporal', upscale:2, tracer:'software'};
    const load = () => worker.request('scene', {format:'shot-json'}, Buffer.from(JSON.stringify(scene)));
    await load();
    const seen = [];
    async function* inputs() {
      yield {frame:0, t:0};
      await load();
      await assert.rejects(worker.request('render', {frame:1, t:.25, settings:{...settings, upscale:1}}), /Flush/);
      yield {frame:1, t:.25};
      yield {frame:2, t:.5, cut:true};
    }
    for await (const {frame,bytes} of worker.temporalFrames(inputs(), settings)) {
      assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)], [64,48]);
      seen.push(frame);
    }
    assert.deepEqual(seen, [0,1,2]);
    await assert.rejects(worker.request('cut', {}), /Start a temporal render/);
  } finally { await worker.close(); }
});

test('asynchronous PNG replies preserve frame order through flush', {skip: !originalBinary}, async () => {
  const worker = await Worker.open();
  try {
    const scene = {
      version:1, output:{size:[64,48],duration:1,fps:4,spp:1,denoise:'none'},
      objects:[{name:'ball',shape:'sphere'}],camera:{position:[0,0,3],target:'ball'}
    };
    const {header} = await worker.request('scene',{format:'shot-json',skipSceneHash:true},Buffer.from(JSON.stringify(scene)));
    assert.equal(header.sceneHash,undefined);
    const settings = {denoise:'none',tracer:'software',pngCompression:'high'};
    const seen = [];
    for await (const {frame,bytes,timing} of worker.temporalFrames([0,1,2].map(frame => ({frame,t:frame/4})), settings)) {
      assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)], [64,48]);
      assert.equal(typeof timing.encodeMs, 'number');
      seen.push(frame);
    }
    assert.deepEqual(seen,[0,1,2]);
  } finally { await worker.close(); }
});

test('prepared scene transport preserves camera overrides and reconnects from a complete packet', async () => {
  const {rawDescriptorUpdate} = await import('../../native/src/descriptor-transport.ts');
  const directory = await mkdtemp(join(tmpdir(),'mutracer-scene-'));
  const log = join(directory,'requests.jsonl');
  const worker = await openScriptWorker(`
import {appendFileSync} from 'node:fs';
let pending=Buffer.alloc(0),header;
process.stdin.on('data',chunk=>{
  pending=Buffer.concat([pending,chunk]);
  for (;;) {
    if(!header){
      const end=pending.indexOf(10);
      if(end<0)return;
      header=JSON.parse(pending.subarray(0,end));
      pending=pending.subarray(end+1);
    }
    const size=header.bytes===undefined?0:4+header.bytes;
    if(pending.length<size)return;
    const payload=size?Array.from({length:header.bytes/4},(_,i)=>pending.readUInt32LE(4+i*4)):[];
    appendFileSync(${JSON.stringify(log)},JSON.stringify({type:header.type,format:header.format,payload})+'\\n');
    pending=pending.subarray(size);
    process.stdout.write(JSON.stringify({type:'ok',id:header.id,protocol:1,maxPayloadBytes:128,maxDescriptorBytes:512,capabilities:['descriptor-v9','image-decode','descriptor-camera','descriptor-delta']})+'\\n');
    header=undefined;
  }
});
`);
  const camera=[8,40];
  let previous,revision;
  const frame=words=>{
    const base=previous,prior=revision;
    previous=words; revision={};
    return {
      ...rawDescriptorUpdate(base, words, camera),
      previous:prior,revision,descriptor:new Uint8Array(words.buffer),
    };
  };
  try {
    for (const format of ['descriptor-v9','descriptor-delta']) {
      await assert.rejects(worker.request('scene',{format},Buffer.alloc(513)),/worker limit .*512 bytes/);
    }
    const first=new Uint32Array(64);
    await worker.scene(frame(first));
    const moved=first.slice(); moved[10]=5;
    await worker.scene(frame(moved));
    const edited=moved.slice(); edited[55]=7;
    await worker.scene(frame(edited));
    await worker.request('scene',{format:'descriptor-v9'},new Uint8Array(first.buffer));
    const after=edited.slice(); after[56]=9;
    await worker.scene(frame(after));
    const {readFile}=await import('node:fs/promises');
    const requests=(await readFile(log,'utf8')).trim().split('\n').map(JSON.parse).slice(1);
    assert.deepEqual(requests.map(({type,format})=>[type,format]),[
      ['scene','descriptor-delta'],['camera',undefined],['scene','descriptor-delta'],
      ['scene','descriptor-v9'],['scene','descriptor-delta'],
    ]);
    assert.equal(requests[0].payload[1],1);
    assert.equal(requests[1].payload[2],5);
    assert.deepEqual(requests[2].payload.slice(0,6),[1,0,64,2,8,32]);
    assert.equal(requests[2].payload[8],5);
    assert.equal(requests[4].payload[1],1);
  } finally {
    await worker.close();
    await rm(directory,{recursive:true,force:true});
  }
});
