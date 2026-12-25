import {mkdtemp, chmod, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, test} from 'node:test';
import assert from 'node:assert/strict';
import {Worker} from '../src/worker.mjs';

const originalBinary = process.env.MUTRACER_BIN;
afterEach(() => {
  if (originalBinary === undefined) delete process.env.MUTRACER_BIN;
  else process.env.MUTRACER_BIN = originalBinary;
});

test('forwards each structured native warning once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mutracer-worker-'));
  const executable = join(directory, 'worker.mjs');
  const warning = {
    code: 'unsupported-transport',
    pointer: '',
    message: 'A graph material falls back under caustic transport.',
    hint: 'Disable lightTracing and photonMapping.',
  };
  await writeFile(executable, `#!/usr/bin/env node
import readline from 'node:readline';
const input = readline.createInterface({input: process.stdin});
input.on('line', line => {
  const request = JSON.parse(line);
  const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
  if (request.type === 'hello') {
    send({type: 'ok', id: request.id, protocol: 1, capabilities: ['descriptor-v9', 'image-decode']});
  } else {
    const warning = ${JSON.stringify(warning)};
    send({type: 'progress', id: request.id, warning});
    send({type: 'progress', id: request.id, warning});
    send({type: 'ok', id: request.id});
  }
});
`);
  await chmod(executable, 0o755);
  process.env.MUTRACER_BIN = executable;
  const nativeWorker = await Worker.open();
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
    await rm(directory, {recursive: true, force: true});
  }
});

test('sends only the camera record when nothing else in the descriptor changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mutracer-worker-'));
  const executable = join(directory, 'worker.mjs');
  const log = join(directory, 'requests.jsonl');
  await writeFile(executable, `#!/usr/bin/env node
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
    process.stdout.write(JSON.stringify({type: 'ok', id: header.id, protocol: 1, capabilities}) + '\\n');
    header = undefined;
  }
});
`);
  await chmod(executable, 0o755);
  process.env.MUTRACER_BIN = executable;
  const nativeWorker = await Worker.open();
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
