import {exerciseVectorBlur} from './vectorBlur';
import {Engine, Render, getRecommendedDeviceDescriptor} from '../../src/main';
import {createTemporal, normalizeWithWindows} from '../temporalWindows';
import {type TemporalFrame} from '../../src/temporal';
import Camera from '../../src/scene/Camera';
import {estimateTemporalMemory, temporalMemoryTiers} from '../../src/temporal/memoryPlan';
import {DirectWindowGPU} from '../../src/renderer/WGPUTemporalWindow';
import {createComposePackWGSL} from '../../src/renderer/temporalComposeShader';
import {TemporalHistoryGPU} from '../../src/renderer/WGPUTemporalHistory';
import {TemporalPostGPU} from '../../src/renderer/WGPUTemporalPost';
import {THREESync, fromTHREECamera} from '../../src/three';
import {exerciseStability} from './temporalStability';
import {exerciseTemporalSpatial} from './temporalSpatial';
import {exerciseAnalyticReflection} from './temporalAnalyticReflection';
import {exerciseTransmission} from './temporalTransmission';
import {runPreviewReconstructionTests} from './previewReconstruction';
import {exercisePublicTemporalSequences} from './publicTemporalSequence';
import displayOrder from '../fixtures/display-order.json';
import * as THREE from 'three';

function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
async function rejects(promise: Promise<unknown>, expected: RegExp) {
  try { await promise; } catch (error) { if (expected.test(String(error))) return; throw error; }
  throw new Error('Expected rejection: ' + expected);
}

async function exerciseAllocationRetry(engine: Engine, render: Render, device: GPUDevice, smooth: boolean) {
  const oom = createTemporal(engine, {
    accumulateGuides: true,
    spatial: {type: 'oidn', model: 'standard', weightsBaseUrl: '/oidn/weights/'},
  });
  oom.attach(render);
  await render.converge({samples: 1, sampleSequenceOffset: 250});
  const pushErrorScope = device.pushErrorScope, popErrorScope = device.popErrorScope;
  const filters: GPUErrorFilter[] = [];
  let attempts = 0;
  device.pushErrorScope = filter => { pushErrorScope.call(device, filter); filters.push(filter); };
  device.popErrorScope = async () => {
    const filter = filters.pop();
    const error = await popErrorScope.call(device);
    if (filter !== 'out-of-memory' || error) return error;
    attempts++;
    return attempts === 1 ? new GPUOutOfMemoryError('Simulated allocation failure') : null;
  };
  try {
    await oom.push(render);
    check(attempts === 2 && oom.plan?.reduced, 'An out-of-memory scope error did not retry the next plan exactly once');
    if (smooth) {
      check(oom.plan.reflectionMotion && oom.plan.stabilizationRadius === 2 && oom.plan.strength === .35 && oom.latency === 21,
        'The OOM retry dropped auto reflection motion before reducing stabilization');
    } else {
      check(oom.plan.historyRadius.max === 8 && oom.latency === 11, 'The OOM retry did not shrink history');
      const {history, window} = oom as any;
      check(window.guides && history.guideCapacity === 17, 'The OOM retry did not rebuild the smaller guide ring');
    }
  } finally {
    device.pushErrorScope = pushErrorScope;
    device.popErrorScope = popErrorScope;
    oom.dispose();
  }
}

async function run() {

  const adapter = await navigator.gpu.requestAdapter(); check(adapter, 'WebGPU unavailable');
  const device = await adapter.requestDevice(getRecommendedDeviceDescriptor(adapter));
  const uncaptured: string[] = [];
  device.addEventListener('uncapturederror', event => uncaptured.push((event as GPUUncapturedErrorEvent).error.message));
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64;
  const engine = new Engine({canvas, device});
  const threeScene=new THREE.Scene();
  const mesh=new THREE.Mesh(new THREE.PlaneGeometry(1.4,1.1),new THREE.MeshStandardMaterial({color:0x2a84bc,roughness:.4}));
  mesh.rotation.z=.24; threeScene.add(mesh,new THREE.AmbientLight(0xffffff,1));
  const threeCamera=new THREE.PerspectiveCamera(45,1,.1,100);threeCamera.position.z=3;threeCamera.updateMatrixWorld();
  const sync = new THREESync(engine, {scene: threeScene});
  sync.update();
  const synced = sync.scene!;
  const sky = displayOrder.temporalPresentation.opaqueBackground;
  synced.background = [sky[0], sky[1], sky[2], sky[3]];
  engine.scene = synced;
  engine.camera=fromTHREECamera(threeCamera); engine.update();
  const render = new Render(engine, {width: 64, height: 64, maxSamples: 1});
  const temporal = createTemporal(engine, {historyRadius: 0, postRadius: 0, stabilizeSparkle: false, spatial: null});
  temporal.attach(render);
  try {
    await render.converge({samples: 1}); const source = (await render.readPixels('hdr')).data; await temporal.push(render);
    check(!(temporal as any).post, 'The zero post radius allocated a post history');
    const frames = []; let accumulated: Float32Array | undefined;
    for await (const frame of temporal.flush()) { const channel=engine.display.channel; engine.display.channel='depth'; let rejected=false; try { engine.display.present(frame); } catch { rejected=true; } finally { engine.display.channel=channel; } check(rejected, 'An AOV display channel presented a temporal frame'); check(engine.display.present(frame) === frame, 'Temporal frame was not presented'); await engine.display.toBlob(frame); frames.push(await frame.readPixels()); accumulated = (await frame.readPixels('accumulated')).data; }
    check(frames.length === 1, 'Flush did not yield one frame');
    check(frames[0].width === 64 && frames[0].data.every(Number.isFinite), 'Invalid temporal output');
    let max = 0; for (let i = 0; i < source.length; i++) max = Math.max(max, Math.abs(source[i] - accumulated![i]));
    check(max <= 1e-3, `Radius-zero accumulated identity failed: ${max}`);
    temporal.dispose();
    await exerciseTemporalSpatial(engine, render);
    await exerciseStability(engine, render);
    const transactional = createTemporal(engine, {historyRadius: 0, postRadius: 0, stabilizeSparkle: false, spatial: null});
    transactional.attach(render); await render.converge({samples: 1});
    const captureTemporal = render._captureTemporal.bind(render); (render as any)._captureTemporal = async () => { throw new Error('synthetic capture failure'); };
    await rejects(transactional.push(render), /synthetic capture failure/); (render as any)._captureTemporal = captureTemporal;
    await transactional.push(render);
    for await (const frame of transactional.flush()) check(frame.index === 0, 'Failed capture consumed a public frame index');
    transactional.dispose();
    const sequence = createTemporal(engine, {historyRadius: 0, postRadius: 2, stabilizeSparkle: true, spatial: null});
    const detachSequence = sequence.attach(render); let outputs = 0;
    // Replay presents the captured camera even after later camera commits.
    const sequenceCamera = engine.camera!, sequenceStart = [...sequenceCamera.position] as [number, number, number];
    for (let i = 0; i < 8; i++) {
      sequenceCamera.position = [sequenceStart[0] + i * .01, sequenceStart[1], sequenceStart[2]]; engine.update();
      await render.converge({samples: 1, sampleSequenceOffset: i}); await sequence.push(render);
      for await (const frame of sequence.drain()) { check(frame.index === outputs, 'Drain order changed');check(engine.display.present(frame)===frame,'Post temporal frame was not presented');await engine.display.toBlob(frame);outputs++; }
    }
    for await (const frame of sequence.flush()) { check(frame.index === outputs, 'Flush order changed');check(engine.display.present(frame)===frame,'Flushed post temporal frame was not presented');await engine.display.toBlob(frame);outputs++; }
    check(outputs === 8, 'Sequence did not flush every frame');
    sequenceCamera.position = sequenceStart; engine.update();
    await render.converge({samples: 1, sampleSequenceOffset: 8}); await sequence.push(render);
    for await (const frame of sequence.flush()) { check(frame.index === 8, 'Push index reset after flush'); await frame.readPixels(); }
    await render.converge({samples: 1, sampleSequenceOffset: 9}); await sequence.push(render);
    await render.converge({samples: 1, sampleSequenceOffset: 10}); // An unpushed preview must break motion history.
    await render.converge({samples: 1, sampleSequenceOffset: 11}); await sequence.push(render);
    for await (const frame of sequence.flush()) { check(frame.index === 9 || frame.index === 10, 'AOV frame gap lost or reordered output'); await frame.readPixels(); }
    detachSequence();
    const resized = new Render(engine, {width: 31, height: 16, maxSamples: 1});
    sequence.attach(resized); await resized.converge({samples: 1}); await sequence.push(resized);
    const cutCamera = new Camera({projection: 'perspective'}); cutCamera.position = [10, 10, 10]; cutCamera.lookAt([10, 10, 11]);
    await resized.converge({samples: 1, camera: cutCamera}); await sequence.push(resized);
    for await (const frame of sequence.flush()) { check((frame.index === 11 || frame.index === 12) && frame.width === 31 && frame.height === 16, 'Flush did not cut invalid motion, reallocate for new dimensions, or preserve the denoiser index'); await frame.readPixels(); }
    sequence.dispose(); resized.dispose();
    const released = await exerciseDisposeDuringWork(engine, render);
    // The headless driver exposes GC. Keep the device alive to catch callbacks
    // retaining the disposed filter until the device is lost.
    const gc = (globalThis as {gc?: () => void}).gc;
    if (gc) {
      await device.queue.onSubmittedWorkDone();
      for (let attempt = 0; attempt < 5 && released.deref(); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        gc();
      }
      check(!released.deref(), 'Live device retained a disposed temporal denoiser');
    }
    await exerciseOperationLock(engine, render);
    const budgetBase = normalizeWithWindows({spatial: null, stabilizeSparkle: false});
    const materialCount = engine._temporalMaterialRevisionEntries.length;
    const reducedTier = temporalMemoryTiers(budgetBase)[2];
    const reducedBudget = estimateTemporalMemory(64, 64, {...budgetBase, ...reducedTier}, materialCount);
    const reduced = createTemporal(engine, {spatial: null, stabilizeSparkle: false, memoryBudget: reducedBudget});
    reduced.attach(render); let reducedOutputs = 0;
    for (let i = 0; i < 12; i++) {
      await render.converge({samples: 1, sampleSequenceOffset: 200 + i}); await reduced.push(render);
      for await (const frame of reduced.drain()) { check(frame.index === reducedOutputs, 'Reduced history changed output order'); reducedOutputs++; }
    }
    check(reduced.plan?.reduced && reduced.plan.historyRadius.max === 4 && reduced.latency === 7, 'Budget plan did not update the active window radius and latency');
    const reducedInternal = reduced as any;
    const liveBase = reducedInternal.history.memory().total + reducedInternal.window.memory().total + reducedInternal.post.memory().total +
      reducedInternal.motionCoverageCounts.size + reducedInternal.packer.memory();
    // Four finished frames keep output, HDR and a guide layer; liveBase includes the shared presentation buffers.
    const exactReducedPeak = liveBase + 64 * 64 * (4 * (32 + 8) + 3 * 16 + 32);
    check(reduced.plan!.bytes === exactReducedPeak, `Temporal plan did not match live allocations and bounded queue: ${reduced.plan!.bytes} vs ${exactReducedPeak} (base ${liveBase}, pre ${reducedInternal.history.memory().total}, window ${reducedInternal.window.memory().total}, post ${reducedInternal.post.memory().total}, expected ${estimateTemporalMemory(64, 64, {...budgetBase, ...reduced.plan}, materialCount)})`);
    for await (const frame of reduced.flush()) { check(frame.index === reducedOutputs, 'Reduced history flush changed output order'); reducedOutputs++; }
    check(reducedOutputs === 12, `Reduced ring overwrote or lost frames after exceeding capacity: ${reducedOutputs}`);
    reduced.dispose();
    const material = synced.meshes[0].materials[0];
    const roughness = material.specularRoughness;
    try {
      await exerciseAllocationRetry(engine, render, device, false);
      material.specularRoughness = .05;
      engine.update();
      await exerciseAllocationRetry(engine, render, device, true);
    } finally {
      material.specularRoughness = roughness;
      engine.update();
    }
    // Both axes exercise the padded target stride and the exact public crop.
    const oidnRender = new Render(engine, {width: 57, height: 51, maxSamples: 3,
      denoiser: {type: 'oidn', model: 'standard', weightsBaseUrl: '/oidn/weights/'}});
    const oidnTemporal = createTemporal(engine, {historyRadius: 0, postRadius: 0, stabilizeSparkle: false,
      spatial: {type: 'oidn', model: 'standard', weightsBaseUrl: '/oidn/weights/'}});
    oidnTemporal.attach(oidnRender); await oidnRender.converge({samples: 3});
    const builtIn = (await oidnRender.readPixels('denoised')).data;
    const baseline=await blobPixels(await engine.display.toBlob(oidnRender));
    async function checkCompositions<T>(operation: () => Promise<T>, expected: number) {
      const compose = Render.prototype._composeExternalDenoiseInput;
      let compositions = 0;
      Render.prototype._composeExternalDenoiseInput = function (...args) {
        compositions++;
        return compose.apply(this, args);
      };
      let result: T;
      try { result = await operation(); }
      finally { Render.prototype._composeExternalDenoiseInput = compose; }
      check(compositions === expected, `Expected ${expected} temporal replay compositions, got ${compositions}`);
      return result;
    }
    const {offlineCaptureCompositions} = displayOrder.temporalPresentation;
    await checkCompositions(() => oidnTemporal.push(oidnRender), offlineCaptureCompositions);
    let temporalOIDN: Float32Array | undefined, presentationIdentity=0, vignetteChange=0;
    let presentationDifference = '';
    for await (const frame of oidnTemporal.flush()) {
      const read = await frame.readPixels();
      check(frame.width === 57 && frame.height === 51 && read.width === 57 && read.height === 51 &&
        read.data.length === builtIn.length, 'Temporal OIDN readback did not use the requested crop');
      check(sky.slice(0, 3).every((v, c) => Math.abs(read.data[c] - v) < .005),
        `Temporal OIDN changed the solid background: ${read.data.slice(0, 3)}`);
      temporalOIDN=read.data; check(engine.display.present(frame)===frame,'OIDN temporal frame was not presented');
      const clean=await blobPixels(await engine.display.toBlob(frame)); engine.display.vignette=.8;
      const vignette=await blobPixels(await engine.display.toBlob(frame)); engine.display.vignette=0;
      for(let i=0;i<clean.length;i++){
        const delta = Math.abs(clean[i]-baseline[i]);
        if (delta > presentationIdentity) {
          presentationIdentity = delta;
          const pixel = i & ~3;
          presentationDifference = `${pixel / 4} channel ${i % 4}: ${[...baseline.slice(pixel,pixel+4)]} vs ${[...clean.slice(pixel,pixel+4)]}`;
        }
        vignetteChange=Math.max(vignetteChange,Math.abs(clean[i]-vignette[i]));
      }
    }
    let oidnMax = 0; for (let i = 0; i < builtIn.length; i++) if (i % 4 !== 3) oidnMax = Math.max(oidnMax, Math.abs(builtIn[i] - temporalOIDN![i]));
    check(oidnMax <= 1e-6, `OIDN identity failed: ${oidnMax}`);
    check(presentationIdentity<=1,`OIDN presentation identity failed: ${presentationIdentity} at ${presentationDifference}`);check(vignetteChange>0,'Vignette did not affect temporal presentation');
    oidnTemporal.dispose();
    const postReadTemporal = createTemporal(engine, {historyRadius: 0, postRadius: 1, stabilizeSparkle: false,
      spatial: {type: 'oidn', model: 'standard', weightsBaseUrl: '/oidn/weights/'}});
    postReadTemporal.attach(oidnRender); await oidnRender.converge({samples: 3, sampleSequenceOffset: 1});
    const postReadBaseline = (await oidnRender.readPixels('denoised')).data;
    await postReadTemporal.push(oidnRender);
    let postReadMaximum = 0;
    for await (const frame of postReadTemporal.flush()) {
      const postReadOutput = (await frame.readPixels('denoised')).data;
      for (let i = 0; i < postReadBaseline.length; i++) if (i % 4 !== 3) {
        postReadMaximum = Math.max(postReadMaximum, Math.abs(postReadBaseline[i] - postReadOutput[i]));
      }
    }
    check(postReadMaximum <= .01, `Post-filtered readPixels left the OIDN color space: ${postReadMaximum}`);
    postReadTemporal.dispose(); oidnRender.dispose();
    let receivedRoughness = false;
    const custom = {async denoise(input: Parameters<import('../../src/Render').Denoiser['denoise']>[0]) {
      receivedRoughness = !!input.aovs?.roughness;
      const encoder = input.device.createCommandEncoder(); encoder.copyBufferToBuffer(input.color, 0, input.output, 0, input.color.size);
      input.device.queue.submit([encoder.finish()]);
    }};
    const customTemporal = createTemporal(engine, {historyRadius: 0, postRadius: 0, stabilizeSparkle: false,
      spatial: {type: 'custom', denoiser: custom, aovs: ['roughness']}});
    customTemporal.attach(render); await render.converge({samples: 1, sampleSequenceOffset: 99}); await customTemporal.push(render);
    for await (const frame of customTemporal.flush()) { check(engine.display.present(frame)===frame,'Custom temporal frame was not presented');await engine.display.toBlob(frame); }
    check(receivedRoughness, 'Custom temporal denoiser did not receive its declared AOV'); customTemporal.dispose();
    const narrowRender=new Render(engine,{width:31,height:16,maxSamples:1});
    const narrowTemporal=createTemporal(engine,{historyRadius:0,postRadius:0,stabilizeSparkle:false,spatial:null});
    narrowTemporal.attach(narrowRender);await narrowRender.converge({samples:1});await narrowTemporal.push(narrowRender);
    const narrowHDR = (await narrowRender.readPixels('hdr')).data;
    for await (const frame of narrowTemporal.flush()) {
      const read = await frame.readPixels('accumulated');
      check(read.width === 31 && read.height === 16 && read.data.every((value, i) => Math.abs(value - narrowHDR[i]) <= 1e-3),
        'Temporal accumulation did not match the fixed render crop');
    }
    narrowTemporal.dispose(); narrowRender.dispose();
    const displayAovRender = new Render(engine, {resolutionScale: .5, aovResolution: 'display', maxSamples: 1});
    const displayAovTemporal = createTemporal(engine, {historyRadius: 0, postRadius: 0, stabilizeSparkle: false, spatial: null});
    displayAovTemporal.attach(displayAovRender);
    await displayAovRender.converge({samples: 1});
    await rejects(displayAovTemporal.push(displayAovRender), /AOVs at the render resolution/);
    displayAovTemporal.dispose(); displayAovRender.dispose();
    await exercisePaddedPresentation(engine);
    const fullIdResult = await exerciseFullWidthIds(device);
    const overflowResult = await exerciseFullOverflow(device);
    const floatingPostResult = await exerciseFloatingPostCodes(device);
    const materialAcceptanceResult = await exerciseMaterialAcceptance(device);
    const glossyAcceptance = await exerciseGlossyAcceptance(device);
    await exerciseLightingConfidence(device);
    await exerciseTransmission(engine, false);
    await exerciseTransmission(engine, true);
    await exerciseFocusPull(device);
    await exerciseShadowHistory(device);
    await exerciseCurvedCapture(device);
    const offlineCounts = await exerciseOfflineSampleWeights(device);
    const retainedBaseSamples = await exerciseRetainedBaseSamples(engine);
    const forwardSeed = await exerciseForwardMotionSeed(device);
    const analyticReflection = await exerciseAnalyticReflection(engine, device);
    const reflectionMotion = await exerciseReflectionMotion(engine, device);
    await exercisePackedHistory(device);
    const vectorBlur = await exerciseVectorBlur(device);
    const publicSequences = await exercisePublicTemporalSequences(device);
    await device.queue.onSubmittedWorkDone();
    check(uncaptured.length === 0, `Uncaptured WebGPU errors: ${uncaptured.join(' | ')}`);
    return {identity: true, max, sequence: true, oidnMax, presentationIdentity, vignetteChange, customAov: receivedRoughness, fullIdResult, overflowResult, floatingPostResult, materialAcceptanceResult, glossyAcceptance, offlineCounts, retainedBaseSamples, forwardSeed, reflectionMotion, analyticReflection, vectorBlur, publicSequences, uncapturedErrors: uncaptured.length, plan: temporal.plan};
  } finally { temporal.dispose(); render.dispose(); sync.dispose(); engine.dispose(); device.destroy(); }
}

/** Push and flush exclude other work until the active step settles. */
async function exerciseOperationLock(engine: Engine, render: Render) {
  const temporal = createTemporal(engine, {historyRadius: 0, postRadius: 0, stabilizeSparkle: false, spatial: null});
  try {
    temporal.attach(render);
    await render.converge({samples: 1, sampleSequenceOffset: 400});
    const pushing = temporal.push(render);
    await rejects(temporal.push(render), /A temporal push is already active/);
    await rejects(temporal.flush().next(), /A temporal push is already active/);
    await pushing;
    const flushing = temporal.flush();
    check(!(await flushing.next()).done, 'Flush did not yield the pending frame');
    await rejects(temporal.push(render), /A temporal flush is already active/);
    const complete = await flushing.next();
    check(complete.done && !temporal.plan, 'Flush kept the old history allocation');
    await render.converge({samples: 1, sampleSequenceOffset: 401});
    await temporal.push(render);
    check(temporal.plan, 'Push after flush failed to allocate history');
  } finally { temporal.dispose(); }
}

async function exerciseDisposeDuringWork(engine: Engine, render: Render) {
  const options = {historyRadius: 0, postRadius: 0, stabilizeSparkle: false, spatial: null} as const;
  const temporal = createTemporal(engine, options);
  try {
    temporal.attach(render);
    await render.converge({samples: 1, sampleSequenceOffset: 300});
    await temporal.push(render);
    await render.converge({samples: 1, sampleSequenceOffset: 301});
    const pushing = temporal.push(render);
    temporal.dispose();
    await pushing.catch(() => {});
    check(!temporal.plan, 'Dispose during push kept the temporal history');
    await rejects(temporal.push(render), /disposed/);
    await rejects(temporal.drain().next(), /disposed/);
    await rejects(temporal.flush().next(), /disposed/);
  } finally { temporal.dispose(); }
  const next = createTemporal(engine, options);
  try { next.attach(render)(); } finally { next.dispose(); }
  return new WeakRef(temporal);
}

async function exerciseReflectionMotion(engine: Engine, device: GPUDevice) {
  const size = 32;
  const scene = new THREE.Scene();
  const mirror = new THREE.Mesh(new THREE.PlaneGeometry(8, 8),
    new THREE.MeshStandardMaterial({metalness: 1, roughness: 0.02, color: 0xffffff}));
  const receiver = new THREE.Mesh(new THREE.PlaneGeometry(16, 16),
    new THREE.MeshStandardMaterial({emissive: 0xe08040, emissiveIntensity: 2, roughness: .08}));
  receiver.position.z = 6;
  receiver.rotation.y = Math.PI;
  scene.add(mirror, receiver);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
  camera.position.z = 4;
  camera.updateMatrixWorld(true);
  const sync = new THREESync(engine, {scene});
  sync.update();
  engine.scene = sync.scene!;
  engine.camera = fromTHREECamera(camera);
  engine.update();
  const render = new Render(engine, {width: size, height: size, maxSamples: 1});
  const plain = new Render(engine, {width: size, height: size, maxSamples: 1});
  const temporal = createTemporal(engine, {reflectionMotion: true, accumulateGuides: true,
    historyRadius: 1, postRadius: 0, stabilizeSparkle: false,
    spatial: {type: 'oidn', model: 'standard', weightsBaseUrl: '/oidn/weights/'}});
  const detach = temporal.attach(render);
  const plainHdr = async () => {
    await plain.converge({samples: 1, sampleSequenceOffset: 5});
    return (await plain.readPixels('hdr')).data;
  };
  try {
    await render.converge({samples: 1, sampleSequenceOffset: 0});
    await temporal.push(render);
    camera.position.x = 0.125;
    camera.updateMatrixWorld(true);
    const moved = fromTHREECamera(camera);
    await render.converge({samples: 1, sampleSequenceOffset: 1, camera: moved});
    await temporal.push(render);
    const window = (temporal as unknown as {window: DirectWindowGPU}).window;
    let valid = 0;
    await render._captureTemporal(async input => {
      const reflection = input.reflection;
      check(reflection, 'Reflection motion did not retain its capture inputs');
      const records = new Float32Array(await window.read(reflection.records));
      const radiance = new Float32Array(await window.read(reflection.radiance));
      const rawIndex = (size / 2 * size + size / 2) * 4;
      check(radiance[rawIndex] > 0, 'The mirror did not write reflected radiance');
      for (let offset = 2 * size * size * 8; offset < records.length; offset += 8) {
        const [distance, x, y] = [records[offset+2], records[offset+4], records[offset+5]];
        if (Math.abs(x) >= size || Math.abs(y) >= size) continue;
        check(Math.abs(distance - 6) < 1e-3 && Math.hypot(x-2, y) < 0.02,
          `Wrong virtual image landing: ${distance}, ${x}, ${y}`);
        valid++;
      }
    });
    check(valid >= size * size / 2, `Insufficient mirror correspondence: ${valid}`);
    const before = await plainHdr();
    let outputs = 0;
    for await (const frame of temporal.drain()) {
      check((await frame.readPixels('accumulated')).data.every(Number.isFinite), 'Invalid reflected window HDR');
      check((await frame.readPixels('denoised')).data.every(Number.isFinite), 'Invalid reflected OIDN output');
      outputs++;
    }
    for await (const frame of temporal.flush()) {
      check((await frame.readPixels('accumulated')).data.every(Number.isFinite), 'Invalid reflected tail HDR');
      check((await frame.readPixels('denoised')).data.every(Number.isFinite), 'Invalid reflected OIDN tail');
      outputs++;
    }
    const after = await plainHdr();
    check(outputs === 2 && before.every((v,i) => Object.is(v,after[i])), 'Reflection motion changed a separate render target');
    detach();
    const adaptive = await exerciseReflectionEndpointEligibility(engine, render);
    return {valid, outputs, adaptive};
  } finally {
    detach();
    temporal.dispose();
    render.dispose();
    plain.dispose();
    sync.dispose();
  }
}

async function exerciseReflectionEndpointEligibility(engine: Engine, render: Render) {
  const options = {reflectionMotion: true, historyRadius: 1, postRadius: 0, stabilizeSparkle: false, spatial: null} as const;
  const temporal = createTemporal(engine, options);
  const tileSize = 16, width = render.width, height = render.height, baseSamples = 16;
  temporal._configureOfflineSampling({tileSize});
  temporal.attach(render);
  let outputs = 0;
  const inspect = temporal as unknown as {history: TemporalHistoryGPU; window: DirectWindowGPU;};
  try {
    const push = async (index: number, high: boolean) => {
      const targets = new Uint32Array([16, high ? 32 : 16, 16, high ? 32 : 16]);
      render.maxSamples = high ? 32 : 16;
      const result = await render._convergeWithSampleTiles({samples: render.maxSamples, sampleSequenceOffset: 64*index},
        {width, height, tileSize, baseSamples, targets});
      check(result.averageSamplesPerPixel === (high ? 24 : 16), 'Adaptive tiles did not use the expected sample counts');
      await temporal.push(render);
      for await (const frame of temporal.drain()) {
        check((await frame.readPixels('accumulated')).data.every(Number.isFinite), 'The adaptive reflection window produced invalid HDR');
        outputs++;
      }
    };
    await push(0, false);
    check(!inspect.history.reflections?.eligibility, 'A 16-spp capture allocated endpoint eligibility');
    const lowBytes = temporal.plan!.bytes;
    await push(1, true);
    const {history, window} = inspect;
    const buffer = history.reflections?.eligibility;
    const slotBytes = width * height / 8;
    check(buffer && buffer.size === slotBytes * history.capacity, 'Endpoint eligibility did not allocate one bit per pixel per slot');
    check(temporal.plan!.bytes - lowBytes === buffer.size, 'The live memory plan missed endpoint eligibility');
    const tileBuffer = (window as unknown as {experimentBuffer: GPUBuffer}).experimentBuffer;
    const sampleTiles = new Uint32Array(await window.read(tileBuffer));
    check(sampleTiles.slice(5, 10).join() === '16,16,32,16,32', 'Adaptive weights lost the current tile counts');
    const bits = new Uint32Array(await window.read(buffer));
    const slotWords = slotBytes / 4;
    check(bits.slice(slotWords, 2 * slotWords).every(word => word === 0xffffffff), 'Opaque smooth mirror endpoints did not set eligibility bits');
    check(bits.slice(0, slotWords).every(word => word === 0), 'Reflection capture wrote to the wrong history slot');
    await push(2, true);
    await push(3, true);
    await push(4, false); // Reuses the first high-spp slot without writing its old bits.
    check(!history.hasEndpointEligibility(4), 'A low-spp frame reused the previous occupant’s eligibility');
    const reused = new Uint32Array(await window.read(buffer));
    check(reused.slice(slotWords, 2 * slotWords).every((word, i) => word === bits[slotWords + i]),
      'Low-spp capture wrote endpoint eligibility');
    for await (const frame of temporal.flush()) {
      check((await frame.readPixels('accumulated')).data.every(Number.isFinite), 'The adaptive reflection tail produced invalid HDR');
      outputs++;
    }
    check(outputs === 5, 'Adaptive reflection capture lost output frames');
    return {bitmapBytes: slotBytes * history.capacity, lowBytes, averageSamples: 24, outputs};
  } finally { temporal.dispose(); }
}

async function exercisePaddedPresentation(engine: Engine) {
  const width = 64, height = 56;
  const render = new Render(engine, {width, height, maxSamples: 1});
  const temporal = createTemporal(engine, {historyRadius: 2, postRadius: 1,
    spatial: {type: 'oidn', model: 'standard', weightsBaseUrl: '/oidn/weights/'}});
  const canvas = engine.display.canvas;
  const context = new OffscreenCanvas(width, height).getContext('2d', {willReadFrequently: true})!;
  temporal.attach(render);

  async function compare(frame: TemporalFrame) {
    const read = await frame.readPixels('denoised');
    check(read.width === width && read.height === height, 'Incorrect readback crop');
    check(engine.display.present(frame) === frame, 'Padded temporal frame was not presented');
    // The canvas shows the full 64x64 target. Compare its visible export rectangle.
    context.drawImage(canvas, 0, 4, width, height, 0, 0, width, height);
    const shown = context.getImageData(0, 0, width, height).data;
    const png = await blobPixels(await engine.display.toBlob(frame));
    check(png.length === read.data.length, 'Incorrect PNG crop');
    let presentError = 0, exportError = 0;
    for (let i = 0; i < read.data.length; i++) {
      if (i % 4 === 3) continue;
      const linear = read.data[i];
      const srgb = linear <= .0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - .055;
      const code = Math.round(255 * Math.min(1, Math.max(0, srgb)));
      presentError = Math.max(presentError, Math.abs(shown[i] - code));
      exportError = Math.max(exportError, Math.abs(png[i] - code));
    }
    check(presentError <= 1 && exportError <= 1,
      `Padded frame ${frame.index} differs from readback: present ${presentError}, PNG ${exportError}`);
  }

  try {
    let drained = 0, flushed = 0;
    for (let i = 0; i < 6; i++) {
      // Move the plane across the border so queued frames have different edge pixels.
      const camera = new Camera({projection: 'perspective', fov: 45});
      const y = i % 2 ? -.6 : .6;
      camera.position = [0, y, 2]; camera.lookAt([0, y, 0]);
      await render.converge({camera, samples: 1, sampleSequenceOffset: i});
      await temporal.push(render);
      if (i === 4) continue; // Also drain two finished frames together.
      for await (const frame of temporal.drain()) { await compare(frame); drained++; }
    }
    for await (const frame of temporal.flush()) { await compare(frame); flushed++; }
    check(drained === 3 && flushed === 3, 'Expected three drain and three flush frames');
  } finally { temporal.dispose(); render.dispose(); }
}

async function createTestWindow(device: GPUDevice, width: number, height: number, capacity: number, accumulateGuides = false, experiment?: number, reflectedRadiance = false, adaptiveLighting = false, compact = false) {
  const history = await TemporalHistoryGPU.create(device, width, height, capacity, accumulateGuides ? capacity : 1, false, reflectedRadiance,
    false, false, {ids: compact, endpoints: compact});
  const window = await DirectWindowGPU.create(history, false, accumulateGuides, experiment, false, adaptiveLighting);
  return {
    history,
    guides: window.guides,
    rejects: window.rejects,
    filter: window.filter.bind(window),
    dispatch: window.dispatch.bind(window),
    read: window.read.bind(window),
    setSampleTiles: window.setSampleTiles.bind(window),
    async upload(frame: number, metadata: Parameters<typeof history.capture>[1],
      arrays: Record<string, Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>>,
      revisions: Parameters<typeof history.capture>[3] = []) {
      const buffers: Record<string, GPUBuffer> = {};
      try {
        for (const [key, data] of Object.entries({...arrays, normal: arrays.normal ?? arrays.centerNormal})) {
          const buffer = device.createBuffer({size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
          device.queue.writeBuffer(buffer, 0, data);
          buffers[key === 'hdr' ? 'color' : key] = buffer;
        }
        const reflection = buffers.reflected && {radiance: buffers.reflected, albedo: buffers.albedo,
          records: buffers.centerRecords, samples: 1};
        await history.capture(frame, metadata, buffers, revisions, reflection, buffers.centerRecords);
      } finally { for (const buffer of Object.values(buffers)) buffer.destroy(); }
    },
    dispose() { window.dispose(); history.dispose(); },
  };
}

async function exercisePackedHistory(device: GPUDevice) {
  const width = 16, height = 1, pixels = width * height;
  const compact = await createTestWindow(device, width, height, 2, false, undefined, true, false, true);
  const wide = await createTestWindow(device, width, height, 2, false, undefined, true);
  const staging = device.createBuffer({size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  const read = async (texture: GPUTexture, frame: number) => {
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({texture, origin: [0, 0, frame]}, {buffer: staging}, [width, height, 1]);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const result = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    return result;
  };
  try {
    const projection = new Camera({projection: 'perspective', fov: 45}).getProjectionMatrix(width / height);
    const metadata = {viewProjection: projection, projection, apertureRadius: 0, focusDistance: 1};
    const sky = 0xffffffff;
    const ids = [[0, 0, 0], [4094, 255, 4095], [sky, sky, sky], [13, 128, 12]];
    const endpoints = [[sky, sky], [sky, 65534], [65534, 65535], [0, 0]];
    const motion = new Float32Array(pixels * 4);
    const centerRecords = new Uint32Array(pixels * 24), id = new Uint32Array(pixels * 4);
    const hdr = new Float32Array(pixels * 4).fill(1);
    const arrays = {hdr, centerDepth: hdr, centerNormal: hdr, roughness: hdr, motion, albedo: hdr, id, centerRecords, reflected: hdr};
    for (let i = 0; i < pixels; i++) {
      id.set(ids[i % 4], i * 4);
      motion.set([0, 0, 2 + i, 3], i * 4);
      centerRecords.set([...endpoints[i % 4], 0xbf800000, 0x3c003800, 0x3f800000, 0xc0000000], (2 * pixels + i) * 8);
    }
    for (const frame of [0, 1, 2]) for (const window of [compact, wide]) {
      await window.upload(frame, metadata, arrays, [[12, frame + 1], [4095, 65535]]);
    }
    const h = compact.history;
    const before = h.memory().total;
    const layout = {ids: false, endpoints: false};
    await rejects(h.ensureKeys(layout, 0), /budget/);
    const growth = await h.ensureKeys(layout, Infinity);
    check(growth === 2 * pixels * 12 && h.memory().total === before + growth, 'Incorrect key promotion size');
    for (const slot of [0, 1]) {
      for (const [a, b] of [[h.id, wide.history.id], [h.reflections!.endpoint, wide.history.reflections!.endpoint]]) {
        const actual = await read(a, slot), expected = await read(b, slot);
        check(actual.every((v, i) => v === expected[i]), 'Packed IDs, revisions, depths or reflected endpoints changed on expansion');
      }
    }
  } finally { compact.dispose(); wide.dispose(); staging.destroy(); }
}

async function exerciseFullWidthIds(device: GPUDevice) {
  const width=8,height=8,pixels=width*height;
  const position=new Float32Array(pixels*4),depth=new Float32Array(pixels*4),normal=new Float32Array(pixels*4),roughness=new Float32Array(pixels*4),albedo=new Float32Array(pixels*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const i=(y*width+x)*4;position.set([(2*(x+.5)/width)-1,1-(2*(y+.5)/height),0,1],i);
    depth.set([1,0,0,1],i);normal.set([0,0,1,1],i);roughness.set([.5,0,0,1],i);albedo.set([.5,.5,.5,1],i);
  }
  const identity=new Float32Array(16);identity[0]=identity[5]=identity[10]=identity[15]=1;
  const metadata={viewProjection:identity,projection:identity,apertureRadius:0,focusDistance:1};
  const motion=new Float32Array(pixels*4);for(let i=0;i<pixels;i++)motion.set([0,0,1,3],i*4);
  const arrays=(objectId:number,color:[number,number,number])=>{
    const id=new Uint32Array(pixels*4),hdr=new Float32Array(pixels*4);
    for(let i=0;i<pixels;i++){id.set([objectId,2,3,0],i*4);hdr.set([...color,1],i*4);}
    return {centerPosition:position,centerDepth:depth,centerNormal:normal,motion,roughness,albedo,id,hdr};
  };
  const window=await createTestWindow(device, width, height, 2);
  try{
    await window.upload(0,metadata,arrays(1,[0,1,0]));
    await window.upload(1,metadata,arrays(65537,[1,0,0]));
    const output=new Float32Array(await window.read(await window.filter(1,[0],false)));
    let maximumError=0;
    for(let i=0;i<pixels;i++)for(let c=0;c<3;c++)maximumError=Math.max(maximumError,Math.abs(output[i*4+c]-(c===0?1:0)));
    check(maximumError===0,`32-bit temporal IDs aliased: ${maximumError}`);
    return {ids:[1,65537],maximumError};
  }finally{window.dispose();}
}

async function exerciseFullOverflow(device: GPUDevice) {
  const width=65,height=64,pixels=width*height;
  const position=new Float32Array(pixels*4),depth=new Float32Array(pixels*4),normal=new Float32Array(pixels*4),roughness=new Float32Array(pixels*4),albedo=new Float32Array(pixels*4),id=new Uint32Array(pixels*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const i=(y*width+x)*4;position.set([(2*(x+.5)/width)-1,1-(2*(y+.5)/height),0,1],i);
    depth.set([1,0,0,1],i);normal.set([0,0,1,1],i);roughness.set([.5,0,0,1],i);albedo.set([.5,.5,.5,1],i);id.set([7,8,9,0],i);
  }
  const identity=new Float32Array(16);identity[0]=identity[5]=identity[10]=identity[15]=1;
  const metadata={viewProjection:identity,projection:identity,apertureRadius:0,focusDistance:1};
  const motion=new Float32Array(pixels*4);for(let i=0;i<pixels;i++)motion.set([0,0,1,3],i*4);
  const arrays=(color:[number,number,number])=>{
    const hdr=new Float32Array(pixels*4);for(let i=0;i<pixels;i++)hdr.set([...color,1],i*4);
    return {centerPosition:position,centerDepth:depth,centerNormal:normal,motion,roughness,albedo,id,hdr};
  };
  const window=await createTestWindow(device, width, height, 2);
  try{
    await window.upload(0,metadata,arrays([0,100000,0]));
    await window.upload(1,metadata,arrays([100000,0,0]));
    const output=new Float32Array(await window.read(await window.filter(1,[0],false)));
    let fallbackPixels=0;
    for(let i=0;i<pixels;i++){
      check(Number.isFinite(output[i*4])&&Number.isFinite(output[i*4+1])&&Number.isFinite(output[i*4+2]),'Overflow fallback produced non-finite HDR');
      if(output[i*4+1]===0){check(output[i*4]>0,'Overflow fallback lost current HDR');fallbackPixels++;}
    }
    check(fallbackPixels >= pixels - 4096 && fallbackPixels < pixels,
      `Expected overlapping valid HDR and at least ${pixels - 4096} current-only pixels, got ${fallbackPixels}`);
    return {pixels,tableEntries:4096,fallbackPixels};
  }finally{window.dispose();}
}

async function exerciseFloatingPostCodes(device: GPUDevice) {
  const width=8,height=8,pixels=width*height,linear=.5;
  const input=new Float32Array(pixels*4);for(let i=0;i<pixels;i++)input.set([linear,linear,linear,1],i*4);
  const buffer=device.createBuffer({size:input.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
  device.queue.writeBuffer(buffer,0,input);
  const history = await TemporalHistoryGPU.create(device, width, height, 1, 1, false);
  const post = await TemporalPostGPU.create(history, 1);
  try{
    await post.setInput(0,buffer,'display');await post.filter(0,[]);
    const output=new Float32Array(await post.read());
    const expected=(1.055*Math.pow(linear,1/2.4)-.055)*255;
    check(Math.abs(output[0]-expected)<.1,`Post code lost float precision: ${output[0]} vs ${expected}`);
    check(output[0]!==Math.round(output[0]),'Post code was rounded to an integer');
    return {linear,expected,stored:output[0]};
  }finally{post.dispose();history.dispose();buffer.destroy();}
}

async function exerciseMaterialAcceptance(device: GPUDevice) {
  const width=8,height=8,pixels=width*height;
  const centerPosition=new Float32Array(pixels*4),centerDepth=new Float32Array(pixels*4),centerNormal=new Float32Array(pixels*4),motion=new Float32Array(pixels*4),id=new Uint32Array(pixels*4),hdr=new Float32Array(pixels*4),albedo=new Float32Array(pixels*4),normal=new Float32Array(pixels*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    const i=(y*width+x)*4;centerPosition.set([(2*(x+.5)/width)-1,1-(2*(y+.5)/height),0,1],i);
    centerDepth.set([1,0,0,1],i);centerNormal.set([0,0,1,1],i);motion.set([0,0,1,3],i);id.set([1,2,212,0],i);hdr.set([1,1,1,1],i);albedo.set([.5,.5,.5,1],i);normal.set([.5,.5,1,1],i);
  }
  const identity=new Float32Array(16);identity[0]=identity[5]=identity[10]=identity[15]=1;
  const meta={viewProjection:identity,projection:identity,apertureRadius:0,focusDistance:1};
  const window = await createTestWindow(device, width, height, 2);
  try{
    const upload=async(frame:number,rough:number,metal:number)=>{
      const roughness=new Float32Array(pixels*4);for(let i=0;i<pixels;i++)roughness.set([rough,metal,0,1],i*4);
      await window.upload(frame,meta,{centerPosition,centerDepth,centerNormal,roughness,motion,id,hdr,albedo,normal});
    };
    const accepted = async (roughness: number, metallic: number) => {
      await upload(1, roughness, metallic);
      await window.filter(1, [0], false, 8);
      return new Uint32Array(await window.read(window.rejects, 4))[0];
    };
    // The source material stays unchanged. Only the current-frame
    // properties should affect the surface radius.
    await upload(0, 0, 1);
    const diffuse = await accepted(.05, .10);
    const nearMirror = await accepted(.05, .100001);
    const tapered = await accepted(.15, 1);
    const rough = await accepted(.24, 1);
    check(diffuse === pixels, 'A dielectric lost its full surface window');
    check(nearMirror === 0, 'A near-mirror metal accepted a neighboring surface tap');
    check(tapered === pixels, 'A rougher metal lost its short surface window');
    check(rough === pixels, 'A rough metal lost its full surface window');
    return {materialId: 212, diffuse, nearMirror, tapered, rough};
  } finally { window.dispose(); }
}

// A moving occluder changes incident light while the light revision,
// camera, receiver and material stay fixed.
async function exerciseShadowHistory(device: GPUDevice) {
  const size = 8, center = size * 4 + 4;
  const window = await createTestWindow(device, size, size, 3, false, undefined, false, true);
  const projection = new Camera({projection: 'perspective', fov: 45}).getProjectionMatrix(1);
  const meta = {viewProjection: projection, projection, apertureRadius: 0, focusDistance: 1};
  const fill = (v: number[]) => Float32Array.from({length: size * size * 4}, (_, i) => v[i % 4]);
  const plane = {id: new Uint32Array(size * size * 4).fill(1), centerDepth: fill([1, 0, 0, 1]),
    centerNormal: fill([0, 0, 1, 1]), roughness: fill([.5, 0, 0, 1]),
    motion: fill([0, 0, 1, 3]), albedo: fill([.5, .5, .5, 1])};
  try {
    // The two-frame tap follows motion through the intervening frame.
    for (const frame of [1, 2]) await window.upload(frame, meta, {...plane, hdr: fill([1, 1, 1, 1])});
    async function sample(frame: number, isolated: boolean) {
      const hdr = fill(isolated ? [1, 1, 1, 1] : [2, 2, 2, 1]);
      hdr.set([2, 2, 2, 1], center * 4);
      await window.upload(frame, meta, {...plane, hdr});
      const output = await window.filter(2, [frame], true, 4, 4);
      return new Float32Array(await window.read(output))[center * 4];
    }
    check(await sample(0, false) === 1, 'Coherent brightness change reused distant history');
    check(await sample(0, true) > 1.3, 'A lone bright sample vetoed its own history');
    check(await sample(1, false) > 1.3, 'Local shadow test rejected immediate history');
  } finally { window.dispose(); }
}

async function exerciseFocusPull(device: GPUDevice) {
  const size = 8;
  const projection = new Camera({projection: 'perspective', fov: 45}).getProjectionMatrix(1);
  const window = await createTestWindow(device, size, size, 2);
  const fill = (value: number[]) => {
    const data = new Float32Array(size * size * 4);
    for (let i = 0; i < data.length; i += 4) data.set(value, i);
    return data;
  };
  try {
    for (const frame of [0, 1]) {
      await window.upload(frame, {viewProjection: projection, projection, apertureRadius: 1, focusDistance: 1+frame},
        {hdr: fill([1+frame, 0, 0, 1]), id: new Uint32Array(size * size * 4).fill(1),
          centerDepth: fill([1, 0, 0, 1]), centerNormal: fill([0, 0, 1, 1]),
          roughness: fill([.5, 0, 0, 1]), motion: fill([0, 0, 1, 3]), albedo: fill([.5, .5, .5, 1])});
    }
    const color = new Float32Array(await window.read(await window.filter(1, [0], true, 1, 1)));
    check(color[0] === 2, 'A focus pull mixed different blur footprints');
    await window.dispatch(1, 0, true, 1, 1, 1, false);
    const accepted = new Uint32Array(await window.read(window.rejects, 4))[0];
    check(accepted === size * size, 'A focus pull invalidated camera correspondence');
  } finally { window.dispose(); }
}

async function exerciseCurvedCapture(device: GPUDevice) {
  const width = 16, height = 8, pixels = width * height;
  const projection = new Camera({projection: 'perspective', fov: 45}).getProjectionMatrix(width / height);
  const history = await createTestWindow(device, width, height, 2, false, undefined, true);
  const readback = device.createBuffer({size: pixels * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  const id = new Uint32Array(pixels * 4).fill(1);
  const centerRecords = new Float32Array(pixels * 24);
  const records = new Uint32Array(centerRecords.buffer);
  const guide = new Float32Array(pixels * 4);
  const hdr = new Float32Array(pixels * 4).fill(1);
  const motion = new Float32Array(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    const x = (i % width - 8) * .05;
    records.set([1, 1, 1, 0], i * 8);
    const angle = 2*x;
    centerRecords.set([Math.sin(angle), 0, Math.cos(angle), 2, x, 0, -2, 1], (pixels + i) * 8);
    const endpoint = (2*pixels + i) * 8;
    centerRecords.set([0, 0, 6, 0, 4, 0, 1, 0], endpoint);
    records[endpoint + 3] = 0x3c000000;
    guide.set([0, 0, 1, 1], i * 4);
    motion.set([0, 0, 2, 3], i * 4);
  }
  try {
    for (const [frame, samples] of [[0, 3], [1, 16]]) {
      const albedo = hdr.slice();
      for (let i = 3; i < albedo.length; i += 4) albedo[i] = samples;
      await history.upload(frame, {viewProjection: projection, projection, apertureRadius: 0, focusDistance: 2},
        {hdr, id, centerNormal: guide, roughness: guide, motion, albedo, centerRecords, reflected: hdr});
    }
    // Rows are padded to 256 bytes, 128 half words.
    const read = async (texture: GPUTexture, frame: number) => {
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({texture, origin: [0, 0, frame]},
        {buffer: readback, bytesPerRow: 256}, [width, height, 1]);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const words = new Uint16Array(readback.getMappedRange().slice(0));
      readback.unmap();
      return words;
    };
    const halfToFloat = (h: number) => (h >> 15 ? -1 : 1)*((h >> 10) & 31 ?
      2**(((h >> 10) & 31) - 15)*(1 + (h & 1023)/1024) : 2**-14*(h & 1023)/1024);
    const sample = async (frame: number) => ({
      motion: (await read(history.history.reflections!.endpoint, frame))[4*128 + 8*8 + 4],
      model: halfToFloat((await read(history.history.reflections!.radiance, frame))[4*128 + 8*4 + 3]),
    });
    const low = await sample(0);
    const high = await sample(1);
    // Half-float codes for one and four pixels. Convex curvature reduces
    // the virtual displacement toward the one-pixel surface displacement.
    check(low.motion > 0x3c00 && low.motion < 0x4400, 'Curved motion did not reduce convex image parallax');
    // A negative model stores the curved candidate's confidence. With more
    // samples the sharp reflection keeps the candidate at reduced confidence,
    // so the history's effective sample count does not fall.
    check(high.motion === low.motion, 'Sharp high-sample reflections lost the curved candidate');
    check(low.model < 0 && high.model < 0, 'Curved reflections did not store a curved confidence');
    const ratio = high.model/low.model;
    check(Math.abs(ratio - Math.sqrt(3/16)) < .01, `High-sample curved confidence ratio ${ratio}`);
  } finally { readback.destroy(); history.dispose(); }
}

async function exerciseLightingConfidence(device: GPUDevice) {
  const width = 32, height = 16;
  const projection = new Camera({projection: 'perspective', fov: 45}).getProjectionMatrix(width / height);
  const meta = {viewProjection: projection, projection, apertureRadius: 0, focusDistance: 1};
  const window = await createTestWindow(device, width, height, 2);
  const fill = (value: number[]) => {
    const data = new Float32Array(width * height * 4);
    for (let i = 0; i < data.length; i += 4) data.set(value, i);
    return data;
  };
  try {
    for (const frame of [0, 1]) {
      const hdr = fill([1, 1, 1, 1]);
      const id = new Uint32Array(width * height * 4);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        id.set([1, 2, x < 27 ? 3 : 4, 0], i);
        if (x < 10) {
          // Opposing sample fluctuations cancel in the patch mean.
          const radiance = (y % 4 < 2) === (frame === 0) ? 1.125 : .875;
          hdr.set([radiance, radiance, radiance, 1], i);
        } else if (x < 20) {
          const step = frame === 0 ? 4 : 1;
          hdr.set([step, step, step, 1], i);
        } else if (x < 27 && frame === 0) {
          // Preserve luminance while changing chromaticity.
          hdr.set([2, 1 - .2126 / .7152, 1, 1], i);
        }
      }
      await window.upload(frame, meta, {hdr, id, centerDepth: fill([1, 0, 0, 1]),
        centerNormal: fill([0, 0, 1, 1]), roughness: fill([.5, 0, 0, 1]),
        motion: fill([0, 0, 1, 3]), albedo: fill([.5, .5, .5, 1])});
    }
    for (const frame of [0, 1]) {
      const neighbor = [1 - frame];
      const resolve = async (revisions: number[]) =>
        new Float32Array(await window.read(await window.filter(frame, neighbor, true, 1, 1, i => revisions[i])));
      const unchecked = await resolve([0, 0]);
      const checked = await resolve([0, 1]);
      const red = (x: number) => (8 * width + x) * 4;
      check(checked[red(5)] === unchecked[red(5)], 'Noise reduced unchanged lighting history');
      check(checked[red(15)] === (frame === 0 ? 4 : 1), 'An intensity step retained stale history');
      check(checked[red(23)] === (frame === 0 ? 2 : 1), 'A chromatic step retained stale history');
      check(checked[red(28)] === 1, 'A step reached across a material boundary');
      check(unchecked[red(15)] !== checked[red(15)], 'Matching light revisions did not bypass the lighting check');
    }
  } finally { window.dispose(); }
}

async function exerciseGlossyAcceptance(device: GPUDevice) {
  const size = 8, pixels = size * size;
  const projection = new Camera({projection: 'perspective', fov: 45}).getProjectionMatrix(1);
  const centerNormal = new Float32Array(pixels * 4), roughness = new Float32Array(pixels * 4);
  const albedo = new Float32Array(pixels * 4), id = new Uint32Array(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    centerNormal.set([0, 0, 1, 1], i * 4);
    roughness.set([.45, 0, 0, 1], i * 4);
    albedo.set([.5, .5, .5, 1], i * 4);
    id.set([1, 2, 3, 0], i * 4);
  }
  const window = await createTestWindow(device, size, size, 2, false, undefined, true);
  async function upload(frame: number, slide: number, gloss: number, reach = 0, endpoint = 1) {
    const centerRecords = new Float32Array(pixels * 24);
    const recordWords = new Uint32Array(centerRecords.buffer);
    const hdr = new Float32Array(pixels * 4), motion = new Float32Array(pixels * 4);
    const reflected = new Float32Array(pixels * 4);
    for (let i = 0; i < pixels; i++) {
      centerRecords.set([0, 0, 1, 1, 0, 0, 0, 1 + gloss], (pixels + i) * 8);
      hdr.set(frame === 0 ? [9, 7, 0, 1] : [1, 1, 0, 1], i * 4);
      reflected.set(frame === 0 ? [8, 0, 0, 0] : [0, 0, 0, 0], i * 4);
      motion.set([slide, 0, 1, 3], i * 4);
      const at = (2 * pixels + i) * 8;
      recordWords[at] = endpoint;
      centerRecords[at + 2] = reach;
      recordWords[at + 3] = 0x3c002800; // Half-float roughness 1/32 and cosine 1.
      centerRecords.set([slide, 0, slide, 0], at + 4);
    }
    await window.upload(frame, {viewProjection: projection, projection, apertureRadius: 0, focusDistance: 1},
      {centerRecords, centerNormal, roughness, albedo, hdr, motion, id, reflected});
  }
  async function resolve(slide: number, gloss: number, reach = 0) {
    await upload(1, slide, gloss, reach);
    const color = new Float32Array(await window.read(await window.filter(1, [0], true)));
    return color.slice(4 * (size * 4 + 4), 4 * (size * 4 + 4) + 2);
  }
  try {
    const narrowCoat = (16 << 8) | 10;
    await upload(0, 0, narrowCoat);
    const stationary = await resolve(0, narrowCoat);
    const glossy = await resolve(1, narrowCoat);
    const broad = await resolve(1, (16 << 8) | 115);
    check(Math.abs(stationary[0] - 81 / 17) < 1e-5, 'A stationary narrow coat lost its surface history');
    check(glossy[0] === 1, 'A sliding narrow coat accepted a stale highlight');
    check(Math.abs(glossy[1] - 65 / 17) < 1e-5, 'Reflected motion reduced diffuse history');
    check(broad[0] === stationary[0], 'A broad lobe lost its surface history');
    await upload(0, 0, narrowCoat, .02);
    const coincident = await resolve(1, narrowCoat, .02);
    check(coincident[0] > glossy[0], 'A validated close endpoint lost coincident reflection history');
    check(coincident[1] === glossy[1], 'Coincident reflection changed surface residual history');
    await upload(0, 0, narrowCoat, .02, 2);
    const differentEndpoint = await resolve(1, narrowCoat, .02);
    check(differentEndpoint[0] === glossy[0], 'Coincident fallback reused a different endpoint');
    await upload(0, 0, narrowCoat, 1);
    const distant = await resolve(1, narrowCoat, 1);
    check(distant[0] === glossy[0], 'A distant endpoint reduced the angular penalty');
    return {stationary: [...stationary], glossy: [...glossy], broad: [...broad], coincident: [...coincident],
      silhouette: await exerciseReflectionSilhouette(device)};
  } finally { window.dispose(); }
}

async function exerciseReflectionSilhouette(device: GPUDevice) {
  const size = 40, center = 20, pixels = size * size;
  const projection = new Camera({projection: 'perspective', fov: 45}).getProjectionMatrix(1);
  const metadata = {viewProjection: projection, projection, apertureRadius: 0, focusDistance: 1};
  const fixed = await createTestWindow(device, size, size, 2, false, undefined, true);
  const adaptive = await createTestWindow(device, size, size, 2, false, size, true);
  const readCenter = async (window: typeof fixed) => {
    const out = new Float32Array(await window.read(await window.filter(1, [0], true, 1)));
    const offset = (center * size + center) * 4;
    return [...out.subarray(offset, offset + 3)];
  };
  async function render(window: typeof fixed, edge: boolean, thin: boolean, slide: number) {
    for (const frame of [0, 1]) {
      const centerRecords = new Float32Array(pixels * 24);
      const recordWords = new Uint32Array(centerRecords.buffer);
      const centerNormal = new Float32Array(pixels * 4), roughness = new Float32Array(pixels * 4);
      const albedo = new Float32Array(pixels * 4), motion = new Float32Array(pixels * 4);
      const hdr = new Float32Array(pixels * 4), reflected = new Float32Array(pixels * 4);
      const id = new Uint32Array(pixels * 4);
      for (let i = 0; i < pixels; i++) {
        const x = i % size;
        const current = frame === 1;
        const differentEndpoint = current && edge && x === center - 1;
        const object = thin && Math.abs(x - center) >= 8 ? 2 : 1;
        const gloss = (16 << 8) | 10;
        const rgb = current ? [differentEndpoint ? 32 : x === center + 1 ? 4 : 2, 0,
          differentEndpoint ? 32 : x === center + 1 ? 4 : 2] :
          x === center + slide ? [16, 0, 0] : [0, 0, 16];
        id.set([object, 2, 3, 0], i * 4);
        centerNormal.set([0, 0, 1, 1], i * 4);
        roughness.set([.45, 0, 0, 1], i * 4);
        albedo.set([.5, .5, .5, 1], i * 4);
        motion.set([current ? slide : 0, 0, 1, 3], i * 4);
        hdr.set([rgb[0], current ? 1 : 7, rgb[2], 1], i * 4);
        reflected.set([...rgb, 0], i * 4);
        centerRecords.set([0, 0, 1, 1, 0, 0, 0, 1 + gloss], (pixels + i) * 8);
        const endpoint = (2 * pixels + i) * 8;
        recordWords[endpoint] = differentEndpoint ? 2 : 1;
        centerRecords[endpoint + 2] = 1;
        recordWords[endpoint + 3] = 0x3c002800; // Half-float roughness 1/32 and cosine 1.
        centerRecords.set([current ? slide + 1 : 0, 0, current ? slide : 0, 0], endpoint + 4);
      }
      await window.upload(frame, metadata, {centerRecords, centerNormal, roughness, albedo, hdr, motion, id, reflected});
    }
    if (window === adaptive) {
      for (const frame of [0, 1]) {
        window.setSampleTiles(frame, {width: size, height: size, tileSize: size, baseSamples: 3,
          targets: new Uint32Array([3])});
      }
    }
    return readCenter(window);
  }
  try {
    const recovered = await render(fixed, true, false, 1);
    const thin = await render(fixed, true, true, 1);
    const continuous = await render(fixed, false, false, 1);
    const bothRoutes = await render(fixed, true, false, 0);
    const uniformTiles = await render(adaptive, true, false, 1);
    adaptive.setSampleTiles(0, {width: size, height: size, tileSize: size, baseSamples: 3,
      targets: new Uint32Array([6])});
    const extraTiles = await readCenter(adaptive);
    check(recovered[0] === 2 && recovered[2] > 2 && recovered[2] < 4,
      `A recovered virtual tap did not use the same-endpoint clamp: ${recovered}`);
    check(thin[0] === 2 && thin[2] === 2, `A thin reflector accepted silhouette history: ${thin}`);
    check(continuous[0] < 2 && continuous[2] > 4, `An already accepted virtual tap was clamped: ${continuous}`);
    check(bothRoutes[0] > 2 && bothRoutes[0] < 4 && bothRoutes[2] > 2 && bothRoutes[2] < 4,
      `The restored surface and virtual taps did not independently carry their clamped colors: ${bothRoutes}`);
    check(recovered[1] === 3 && recovered[1] === thin[1] && recovered[1] === continuous[1],
      `Reflection silhouette handling changed diffuse residual history: ${recovered}, ${thin}, ${continuous}`);
    check(uniformTiles.every((v, channel) => v === recovered[channel]),
      `Uniform sample tiles changed reflection restoration: ${uniformTiles}, ${recovered}`);
    const fixedVirtualWeight = (recovered[2] - 2) / (4 - recovered[2]);
    const expectedBlue = (2 + 8 * fixedVirtualWeight) / (1 + 2 * fixedVirtualWeight);
    check(extraTiles[0] === 2 && extraTiles[1] === 4 && Math.abs(extraTiles[2] - expectedBlue) < 1e-5,
      `Adaptive extra samples changed the clamp or the restored tap vote: ${extraTiles}`);
    return {recovered, thin, continuous, bothRoutes, uniformTiles, extraTiles};
  } finally {
    adaptive.dispose();
    fixed.dispose();
  }
}

async function exerciseOfflineSampleWeights(device: GPUDevice) {
  const size = 8, pixels = size * size;
  const identity = new Float32Array(16);
  identity[0] = identity[5] = identity[10] = identity[15] = 1;
  const meta = {viewProjection: identity, projection: identity, apertureRadius: 0, focusDistance: 1};
  const window = await createTestWindow(device, size, size, 2, false, size);
  const buffer = (value: readonly number[]) => {
    const data = new Float32Array(pixels * 4);
    for (let i = 0; i < pixels; i++) data.set(value, i * 4);
    return data;
  };
  async function upload(frame: number, radiance: number, samples: number) {
    const id = new Uint32Array(pixels * 4).fill(1);
    await window.upload(frame, meta, {centerDepth: buffer([1, 0, 0, 1]), centerNormal: buffer([0, 0, 1, 1]),
      roughness: buffer([.5, 0, 0, 1]), motion: buffer([0, 0, 1, 3]), albedo: buffer([.5, .5, .5, 1]),
      hdr: buffer([radiance, radiance, radiance, 1]), id});
    window.setSampleTiles(frame, {width: size, height: size, tileSize: size, baseSamples: 3, targets: new Uint32Array([samples])});
  }
  try {
    await upload(0, 1, 3);
    await upload(1, 5, 6);
    const future = new Float32Array(await window.read(await window.filter(0, [1], true, 1)))[4 * (size*4+4)];
    const past = new Float32Array(await window.read(await window.filter(1, [0], true, 1)))[4 * (size*4+4)];
    check(future === 3, 'The future tap did not carry its own sample count');
    check(Math.abs(past - 4.2) < 1e-6, 'The center and past tap did not preserve their sample counts');
    return {future, past};
  } finally { window.dispose(); }
}

async function exerciseRetainedBaseSamples(engine: Engine) {
  const size = 32, tileSize = 8, base = 3;
  const render = new Render(engine, {width: size, height: size, maxSamples: base});
  const offset = 991;
  try {
    await render.converge({samples: base, sampleSequenceOffset: offset});
    const uniform = (await render.readPixels('hdr')).data;
    const columns = size / tileSize;
    const targets = Uint32Array.from({length: columns ** 2}, (_, i) => i % columns < columns / 2 ? base : 5);
    render.maxSamples = 5;
    const plan = await render._convergeWithSampleTiles({samples: 5, sampleSequenceOffset: offset},
      {width: size, height: size, tileSize, baseSamples: base, targets});
    check(plan.averageSamplesPerPixel === 4, 'The adaptive pass did not spend its additional sample budget');
    const adaptive = (await render.readPixels('hdr')).data;
    let maxDelta = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size / 2; x++) {
        const offset = (y * size + x) * 4;
        for (let c = 0; c < 4; c++) maxDelta = Math.max(maxDelta, Math.abs(uniform[offset + c] - adaptive[offset + c]));
      }
    }
    check(maxDelta === 0, 'Adaptive sampling changed the base samples in unselected tiles');
    return {average: plan.averageSamplesPerPixel, maxDelta};
  } finally { render.dispose(); }
}

async function exerciseForwardMotionSeed(device: GPUDevice) {
  const width = 32;
  const height = 8;
  const pixels = width * height;
  const identity = new Float32Array(16);
  identity[0] = identity[5] = identity[10] = identity[15] = 1;
  const metadata = {viewProjection: identity, projection: identity, apertureRadius: 0, focusDistance: 1};
  const window = await createTestWindow(device, width, height, 3, true);

  async function upload(frame: number, start: number, brightness: number, visible: boolean, motionX = -3) {
    const depth = new Float32Array(pixels * 4);
    const position = new Float32Array(pixels * 4);
    const normal = new Float32Array(pixels * 4);
    const guideNormal = new Float32Array(pixels * 4);
    const albedo = new Float32Array(pixels * 4);
    const roughness = new Float32Array(pixels * 4);
    const motion = new Float32Array(pixels * 4);
    const hdr = new Float32Array(pixels * 4);
    const id = new Uint32Array(pixels * 4);
    for (let i = 0; i < pixels; i++) {
      const x = i % width;
      const inside = x >= start && x < start + 2;
      const at = i * 4;
      position.set([0, 0, 0, 1], at);
      depth.set([1, 0, 0, 1], at);
      normal.set([0, 0, 1, 1], at);
      // The white row represents fully covered glass. A neighboring
      // background pixel has a different guide from the moving footprint.
      const grey = inside ? brightness / 4 : 0;
      albedo.set(i < width ? [1, 1, 1, 1] : [grey, grey, grey, brightness === 1 ? .5 : 1], at);
      guideNormal.set(inside ? [0.5, 0.5, 0.5 + grey / 2, 1] : [0, 0, 0, 0], at);
      roughness.set([.5, 0, 0, 1], at);
      if (inside && visible) motion.set([motionX, 0, 1, 3], at);
      hdr.set([brightness, brightness, brightness, 1], at);
      id.set([inside ? 1 : 9, 0, 1, 0], at);
    }
    await window.upload(frame, metadata, {
      centerPosition: position, centerDepth: depth, centerNormal: normal,
      albedo, normal: guideNormal, roughness, motion, hdr, id,
    });
  }

  try {
    await upload(0, 4, 1, true);
    await upload(1, 7, 3, true);
    const pixel = (3 * width + 4) * 4;
    const accumulated = await window.filter(0, [1], true);
    const accepted = new Float32Array(await window.read(accumulated));
    const expected = (1 + 3 * 8 / 9) / (1 + 8 / 9);
    check(Math.abs(accepted[pixel] - expected) < 1e-6,
      'A visible forward solution was lost because the earlier coordinate fell off the later surface');

    const guides = window.guides!;
    const guideTolerance = 2 / 255; // Guides are stored as 8-bit unorm.
    const albedo = new Float32Array(await window.read(guides.albedo));
    const normal = new Float32Array(await window.read(guides.normal));
    check(Math.abs(albedo[pixel] - expected / 4) < guideTolerance, 'Albedo used a different landing point or weight from beauty');
    check(Math.abs(normal[pixel + 2] - expected / 4) < guideTolerance, 'Guide normals lost their accumulated length');
    check(albedo[4 * 4] === 1, 'The window changed neutral glass albedo');
    const packed = await readPackedWindowGuides(device, window, accumulated, [4, 3]);
    check(Math.abs(packed.albedo[0] - expected / 2) < guideTolerance && packed.albedo[3] === 1,
      'Packing lost the averaged albedo or changed current coverage');
    check(Math.abs(packed.normal[2] - expected / 2) < guideTolerance && packed.normal[3] === 2,
      'Packing changed the weighted normal or sample count');
    const oidnPixel = async (source: number) => {
      const output = await window.filter(0, [source], true, 8, 8, undefined, undefined, true);
      return new Float32Array(await window.read(output))[pixel];
    };
    check(await oidnPixel(1) === 1, 'Fast motion contaminated the current OIDN input');
    const currentAlbedo = new Float32Array(await window.read(guides.albedo))[pixel];
    check(Math.abs(currentAlbedo - .25) < guideTolerance, 'OIDN albedo retained rejected fast history');
    await upload(2, 4, 3, true, 3);
    check(await oidnPixel(2) === 1, 'A return to the same pixel hid an intermediate fast step');
    await upload(0, 4, 1, true, -1);
    await upload(1, 5, 3, true, -1);
    const tapered = await oidnPixel(1);
    check(tapered > 1 && tapered < expected, 'Intermediate OIDN motion did not taper history');
    await upload(1, 4, 3, true, 0);
    check(Math.abs(await oidnPixel(1) - expected) < 1e-6, 'OIDN lost stationary history');
    await upload(0, 4, 1, true);
    await upload(1, 7, 3, true, -2.6);
    const contour = new Float32Array(await window.read(await window.filter(0, [1], true)));
    check(contour[pixel] >= 1 && contour[pixel] < expected,
      'A partial forward footprint carried as much history as a fully covered landing');
    await upload(1, 7, 3, false);
    await upload(2, 10, 9, true);
    const occluded = new Float32Array(await window.read(await window.filter(0, [2], true)));
    check(occluded[pixel] === 1, 'The predictor used history beyond invalid intermediate motion');
    const occludedAlbedo = new Float32Array(await window.read(guides.albedo))[pixel];
    check(Math.abs(occludedAlbedo - .25) < guideTolerance, 'Guides used rejected history beyond invalid intermediate motion');
    // A newly visible strip has no backward vector. A shift of eight pixels
    // also puts its next observation outside the local inverse search.
    identity[15] = 0;
    identity[11] = -1;
    await upload(0, 4, 1, false);
    identity[12] = .5;
    await upload(1, 12, 3, true, -8);
    const entering = new Float32Array(await window.read(await window.filter(0, [1], true)));
    check(entering[pixel] === 1, 'The projection extrapolated across the screen boundary');
    const interior = (3 * width + 12) * 4;
    identity[12] = 0;
    await upload(0, 12, 1, false);
    identity[12] = .5;
    await upload(1, 20, 3, true, -8);
    const revealed = new Float32Array(await window.read(await window.filter(0, [1], true)));
    check(Math.abs(revealed[interior] - expected) < 1e-6, 'Newly visible geometry lost a valid future tap');
    await upload(1, 20, 3, true, -5);
    const invalid = new Float32Array(await window.read(await window.filter(0, [1], true)));
    check(invalid[interior] === 1, 'Camera projection bypassed inverse motion validation');
    return {visible: accepted[pixel], occluded: occluded[pixel], albedo: albedo[pixel], normal: normal[pixel + 2], packed};
  } finally {
    window.dispose();
  }
}

async function readPackedWindowGuides(device: GPUDevice,
  window: Pick<Awaited<ReturnType<typeof createTestWindow>>, 'history' | 'read'> &
    Pick<DirectWindowGPU, 'guides'>, accumulated: GPUBuffer, [x, y]: [number, number], frame = 0) {
  const {history, guides} = window;
  const {width, height} = history;
  const params = device.createBuffer({size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
  const outputs = Array.from({length: 3}, () => device.createBuffer({
    size: history.bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  }));
  try {
    const module = device.createShaderModule({code: createComposePackWGSL(!!guides)});
    const pipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint: 'main'}});
    device.queue.writeBuffer(params, 0, new Uint32Array([width, height, 2, history.guideSlot(frame)]));
    const guideResources = guides ? [guides.albedo, guides.normal] : [];
    const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
      entries: [params, accumulated, history.guides, ...outputs, ...guideResources]
        .map((value, binding) => ({binding, resource: value instanceof GPUBuffer
          ? {buffer: value} : value.createView({dimension: '2d-array'})}))});
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();
    device.queue.submit([encoder.finish()]);
    const offset = ((height - 1 - y) * width + x) * 4;
    const read = async (buffer: GPUBuffer) =>
      Array.from(new Float32Array(await window.read(buffer)).subarray(offset, offset + 4));
    return {albedo: await read(outputs[1]), normal: await read(outputs[2])};
  } finally {
    params.destroy();
    for (const output of outputs) output.destroy();
  }
}

async function blobPixels(blob:Blob){const image=await createImageBitmap(blob);const canvas=new OffscreenCanvas(image.width,image.height);const context=canvas.getContext('2d')!;context.drawImage(image,0,0);return context.getImageData(0,0,image.width,image.height).data;}

Object.assign(window, {runTemporalDenoiseTests: run, runPreviewReconstructionTests});
