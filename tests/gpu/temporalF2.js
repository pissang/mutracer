import * as THREE from 'three';
import {Engine, Render, getRecommendedDeviceDescriptor} from '../../src/main';
import {THREESync, fromTHREECamera} from '../../src/three';
import {TemporalDenoiser} from '../../src/temporal';
import {studio} from '../../cli/examples/studio.js';

function check(ok, message) { if (!ok) throw Error(message); }
async function save(name, data) {
  check(data.every(Number.isFinite), name);
  check((await fetch('/evidence/' + name, {method:'POST', body:data})).ok, name);
}

// Copy at store time, before the next post reconstruction overwrites the image.
async function snapshot(device, buffer, render, width, height) {
  const read = device.createBuffer({size:buffer.size, usage:GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, 0, read, 0, buffer.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    return render._cropOutput({width, height, data:new Float32Array(read.getMappedRange().slice(0))}).data;
  } finally { read.destroy(); }
}

window.runBenchmark = async variant => {
  const webgl = variant === 'webgl';
  const adapter = webgl ? null : await navigator.gpu.requestAdapter();
  const device = await adapter?.requestDevice(getRecommendedDeviceDescriptor(adapter));
  check(webgl || device && !adapter.info.isFallbackAdapter, 'Hardware WebGPU required');
  const errors = [];
  device?.addEventListener('uncapturederror', e => errors.push(e.error.message));
  const engine = new Engine({canvas:document.querySelector('canvas'), ...(webgl ? {backend:'webgl'} : {device})});
  const {scene, camera} = studio(THREE);
  const key = scene.children.find(m => m.isRectAreaLight);
  const ball = new THREE.Mesh(new THREE.SphereGeometry(.78,48,32),
    new THREE.MeshStandardMaterial({metalness:.9, roughness:.09, color:0x98b8cf}));
  ball.position.y = .8;
  const bar = new THREE.Mesh(new THREE.BoxGeometry(.21,1.9,.15),
    new THREE.MeshStandardMaterial({color:0xea7834}));
  bar.position.set(-1.5,.95,1.1);
  scene.add(ball, bar);
  const sync = new THREESync(engine,{scene});
  sync.update();
  engine.scene = sync.scene;
  camera.position.set(0,1.7,5);
  camera.lookAt(0,.75,0);
  camera.updateMatrixWorld();
  engine.camera = fromTHREECamera(camera);
  engine.update();
  const width = 161, height = 95, samples = 4;
  const render = new Render(engine,{width,height,maxSamples:samples});
  const budget = variant === 'adaptiveBudget';
  const half = ['halfShort','adaptiveHalf'].includes(variant);
  const temporal = new TemporalDenoiser(engine, {strength:half ? .5 : 1,
    memoryBudget: budget ? 55200000 : undefined,
    reflectionMotion:true, denoiser:{type:'oidn',model:'cleanAuxLarge',weightsBaseUrl:'/oidn/weights/'}});
  const highFrequencyRetention = variant.startsWith('adaptive') ? 'adaptive' : variant === 'fixed' ? 'fixed' : 'baseline';
  const count = webgl || variant === 'adaptiveOne' || variant === 'oneLong' ? 1
    : half || budget || variant === 'adaptiveShort' || variant === 'shortLong' ? 3 : 48;
  const data = {variant, width,height,samples, gpu:adapter?.info.vendor, architecture:adapter?.info.architecture,
    count, epochs:[], spatial:0, frames:0};
  const copies = new Map();
  temporal._setWindows({highFrequencyRetention}, {
    stage(stage) { if (stage === 'denoise') data.spatial++; },
    short(index,buffer) { copies.set(index,snapshot(device,buffer,render,...data.storage)); }
  });
  temporal.attach(render);
  async function record(frame) {
    const i = frame.index;
    check(i === data.frames++ && frame.width === width && frame.height === height, 'Frame order or size');
    const {data:linear} = await frame.readPixels();
    const codes = await snapshot(device, frame._buffer('denoised'), render, ...data.storage);
    for (let j = 0; j < codes.length; j++) {
      const c = codes[j]/255;
      const expected = j%4 === 3 || c <= .04045 ? (j%4 === 3 ? 1 : c/12.92) : ((c+.055)/1.055)**2.4;
      check(Math.abs(linear[j]-expected)<1e-6 && (j%4 !== 3 || codes[j] === 255), 'sRGB or alpha mismatch');
    }
    if (i === 0 || i === count-1) {
      const body = await engine.display.toBlob(frame);
      check((await fetch('/evidence/'+i+'.png',{method:'POST',body})).ok, 'Export');
    }
    await save(i+'.out', codes);
    await save(i+'.acc', (await frame.readPixels('accumulated')).data);
    check(copies.has(i) === !!data.plan.stabilizationRadius,'Protected short window');
    if (copies.has(i)) { await save(i+'.a',await copies.get(i)); copies.delete(i); }
  }
  try {
    for (let i=0; i<count; i++) {
      if ([12,24,36].includes(i)) temporal.cut();
      key.intensity = i === 21 ? 50 : i >= 12 && i < 21 ? 12 + .55*(i-12) : 14;
      bar.position.x = i >= 24 && i < 36 ? (i-29.5)*.27 : -1.5;
      if (i === 41) ball.material.color.setHex(0xf83024);
      if (i === 45) engine.display.toneMappingExposure = .55;
      sync.update();
      engine.camera.position = [(i%12-6)*.025 + (i>=36 ? 1 : 0),1.7,5];
      engine.camera.lookAt([0,.75,0]);
      engine.update();
      await render.converge({samples, sampleSequenceOffset:5000+i*samples});
      await save(i+'.hdr',(await render.readPixels('hdr')).data);
      if (webgl) {
        let rejected = false;
        try {await temporal.push(render);} catch(e) {rejected = /requires WebGPU/.test(String(e));}
        check(rejected,'Temporal on WebGL');
        return data;
      }
      await temporal.push(render);
      if (!i) {
        data.plan = temporal.plan;
        data.latency = temporal.latency;
        const size = render._temporalCaptureSize();
        data.storage = [size.width, size.height];
        const radius = data.plan.stabilizationRadius ?? 0;
        check(data.latency === data.plan.historyRadius.max + data.plan.postRadius + radius +
          Number(radius > 0 && highFrequencyRetention === 'adaptive'), 'Unexpected latency');
        if (half) check(radius === 0 && data.latency === 19, 'Short window should bypass F2');
        if (budget) check(data.plan.reduced && !radius, 'Expected no long window');
      }
      // The reference compares display-space neighbors, including exposure boundaries.
      data.epochs.push(temporal._frameHistory.get(i).postDistance);
      for await (const frame of temporal.drain()) await record(frame);
      check(data.frames === Math.max(0,i+1-data.latency), 'Latency at '+i);
    }
    data.drained = data.frames;
    for await (const frame of temporal.flush()) await record(frame);
    await device.queue.onSubmittedWorkDone();
    check(!copies.size && data.frames === count && data.spatial === count,'Flush or spatial count');
    check(!errors.length, errors.join('\n'));
    return data;
  } catch (error) { throw Error([error, ...errors].join("\n")); } finally { temporal.dispose(); render.dispose(); engine.dispose(); device?.destroy(); }
};
