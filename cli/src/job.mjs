import {sketchControlValues} from '../../src/util/sketchControls.ts';
import {atomic, digest, framePath, hashJson, readFrame, runtimeIdentity, sequenceCache, writeFrame} from './frame-cache.mjs';
import {mkdir, open, readFile, readdir, unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {CAMERA as C} from '../../native/src/layout.ts';
import {NativeError, Worker, nativeCommand} from './worker.mjs';
import {planSampling} from './offline-sampling.mjs';
import {prepare} from './shot.mjs';
import {number, options, temporalLatency} from './options.mjs';

// A missing map file means no supplemental samples for that frame.
async function supplementMap(map, index, [width, height], cap) {
  const file = resolve(map.directory, `frame-${String(index).padStart(4,'0')}.${map.kind}`);
  let bytes;
  try { bytes = await readFile(file); }
  catch (error) { if (error.code === 'ENOENT') return Buffer.alloc(width * height); throw error; }
  const pixels = width * height;
  if (map.kind.endsWith('.u8')) {
    if (bytes.length !== pixels) throw new Error(`${file} must hold one byte per pixel.`);
    return bytes;
  }
  // Need dumps hold four floats per pixel; the fourth is the extra sample count.
  if (bytes.length !== pixels * 16) throw new Error(`${file} must hold four floats per pixel.`);
  const info = new Float32Array(bytes.buffer, bytes.byteOffset, pixels * 4);
  const counts = Buffer.alloc(pixels);
  for (let i = 0; i < pixels; i++) counts[i] = Math.min(cap, Math.max(0, Math.round(info[4 * i + 3])));
  return counts;
}

async function lock(directory) {
  const path = resolve(directory,'node.lock');
  for (;;) {
    try {
      const file = await open(path,'wx');
      await file.writeFile(String(process.pid));
      return async () => { await file.close(); await unlink(path); };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(await readFile(path,'utf8'));
      if (!Number.isInteger(pid) || pid <= 1) throw new Error(`Render directory is locked: ${directory}`);
      try {
        process.kill(pid,0);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        await unlink(path);
        continue;
      }
      throw new Error(`Render directory is locked by process ${pid}.`);
    }
  }
}

async function captureShot(worker, shot, replayShot, opts, values, directory, denoiserWeights, emit) {
  if (!worker.info.capabilities.includes('experimental-capture')) {
    throw new Error('Build the native worker with experimental capture support.');
  }
  if (opts.settings.region && !worker.info.capabilities.includes('capture-region')) {
    throw new Error('Build the native worker with region capture support.');
  }
  const {settings, fps, duration, first, last} = opts;
  const scan = !!values['artifact-scan'];
  if (scan && !worker.info.capabilities.includes('experimental-artifact-scan')) {
    throw new Error('Build the native worker with artifact scan support.');
  }
  const latency = settings.denoise === 'temporal' ? temporalLatency(settings) : 0;
  const context = values.context?.split('-');
  if (context && !/^\d+-\d+$/.test(values.context)) throw new Error('Use --context FIRST-LAST.');
  const maxFrame = Math.ceil(duration * fps) - 1;
  const begin = context ? number(context[0], 'Context start', 0, first) :
    latency ? Math.max(0, first - latency - 1) : first;
  const end = context ? number(context[1], 'Context end', last, maxFrame) :
    Math.min(maxFrame, last + latency);
  const save = index => index >= first && index <= last;
  const prefix = index => resolve(directory, `frame-${String(index).padStart(4,'0')}`);
  const started = performance.now();
  const timing = {renderMs: [], workerMs: [], outputMs: {}};
  let planning;
  if (opts.sampleBudget !== undefined) {
    const saveGeometry = values['save-geometry'] ? async (index, header, bytes) => {
      await atomic(prefix(index) + '.geometry.bin', bytes);
      await atomic(prefix(index) + '.geometry.json', JSON.stringify(header));
    } : undefined;
    // MUTRACER_SAVE_SAMPLE_PLAN keeps the plan and its predicted support without the pilot packets.
    const savePlan = !!saveGeometry || !!process.env.MUTRACER_SAVE_SAMPLE_PLAN;
    const supports = [];
    planning = await planSampling(worker, shot, settings, fps, begin, end, opts.sampleBudget, opts.sampleFloor, saveGeometry,
      savePlan ? (index, support) => supports.push([index, Buffer.from(support.slice().buffer)]) : undefined);
    for (const [index, bytes] of supports) {
      await atomic(prefix(index) + '.support.f32', bytes);
      await atomic(prefix(index) + '.samples.u32', Buffer.from(planning.plans[index - begin].targets.buffer));
    }
    Object.assign(timing, {
      pilotMs: performance.now() - started, geometryMs: planning.geometryMs, allocationMs: planning.allocationMs,
      beautySamples: planning.plans.map(plan => plan.average),
      belowMinimum: planning.plans.map(plan => plan.belowMinimum),
    });
    emit({event:'sample-plan', frames:planning.plans.length, elapsedMs:timing.pilotMs});
    shot = await replayShot();
  }
  const materials = {}, cameras = {}, aovNames = {};
  async function saveInput(index) {
    if (!save(index) || values['timing-only']) return;
    const {header,bytes} = await worker.request('capture', scan ? {scan:true} : {});
    const [width,height] = settings.region ? settings.region.slice(2) : settings.size;
    const length = width * height * 16;
    if (header.size?.[0] !== width || header.size?.[1] !== height || header.type !== 'capture' || bytes?.length !== length * 2) throw new NativeError('Invalid capture readback.');
    materials[index] = shot.materialsByMeshName;
    if (scan) aovNames[index] = shot.aovNames;
    await Promise.all([
      atomic(prefix(index) + (scan ? '.motion.f32' : '.hdr.f32'), bytes.subarray(0,length)),
      atomic(prefix(index) + '.id.u32', bytes.subarray(length)),
    ]);
  }
  async function saveOutput(index, bytes) {
    if (!save(index)) return;
    await atomic(prefix(index) + '.png', bytes);
    timing.outputMs[index] = performance.now() - started;
    emit({event:'frame',frame:index,path:prefix(index) + '.png'});
  }
  let tick;
  async function* inputs() {
    for (let index = begin; index <= end; index++) {
      tick = performance.now();
      const t = index / fps;
      const scene = await shot.frame(t,index);
      const plan = planning?.plans[index - begin];
      if (plan && scene.source !== planning.sources[index - begin]) {
        throw new Error(`frame(${index}) changed when replayed after the geometry pilot.`);
      }
      const words = new Float32Array(scene.camera.buffer,scene.camera.byteOffset,C.WORDS);
      cameras[index] = {transform: [...words.slice(C.TRANSFORM)], fov: words[C.FOV], zoom: words[C.ZOOM]};
      const map = opts.supplementMap &&
        await supplementMap(opts.supplementMap, index, settings.size, settings.experimentalSupplement.cap);
      yield {frame:index,t,scene,tiles:map ?? (plan && Buffer.from(plan.targets.buffer))};
    }
  }
  async function submitted(index, header) {
    timing.renderMs.push(performance.now() - tick);
    timing.workerMs.push(header.elapsedMs);
    if (header.supplement) (timing.supplement ??= []).push({frame:index, ...header.supplement});
    await saveInput(index);
  }
  if (settings.denoise === 'temporal') {
    let expected = begin;
    for await (const {frame,bytes} of worker.temporalFrames(inputs(),settings,submitted)) {
      if (frame !== expected++) throw new NativeError(`Unexpected capture frame ${frame}.`);
      await saveOutput(frame,bytes);
    }
    if (expected !== end + 1) throw new NativeError('Incomplete capture sequence.');
  } else {
    for await (const {frame,t,scene} of inputs()) {
      await worker.scene(scene);
      const {header,bytes} = await worker.request('render',{frame,t,settings});
      await submitted(frame,header);
      await saveOutput(frame,bytes);
    }
  }
  await atomic(resolve(directory,'capture.json'),JSON.stringify({
    backend:settings.tracer, build:worker.info.build, first:begin, last:end, saved:[[first,last]],
    fps, settings, materials, cameras,
    ...(scan && {scan: {aovNames, events: shot.artifactEvents, cuts: shot.geometryCuts, denoiserWeights}}),
    sampleBudget:opts.sampleBudget, sampleFloor:planning && opts.sampleFloor,
    samplePlanHashes:planning?.plans.map(plan => digest(Buffer.from(plan.targets.buffer))), seconds:(performance.now()-started)/1000, timing,
  },null,2) + '\n');
}

/**
 * @param {{command:string, file?:string, url?:string|URL, values:Record<string,any>,
 *   module:{output:object, controls?:import('../../src/util/sketchControls.ts').Controls}, signal?:AbortSignal, quiet?:boolean, strict?:boolean,
 *   report:{emit:Function, warn?:Function, frames?:Function, scan?:Function},
 *   onFrame?:(frame:{frame:number,t:number,bytes:Buffer})=>unknown}} job
 */
export async function runJob({command, file, url, values, module, report, signal, onFrame, quiet = false, strict = false},
  {observeHash, workerFactory = Worker.open, encodeVideo = nativeCommand, runtime = runtimeIdentity} = {}) {
  const check = () => signal?.throwIfAborted();
  const emit = record => {
    check();
    report.emit(record);
    check();
  };
  const emittedWarnings = new Set();
  function warn(warning) {
    const key = JSON.stringify(warning);
    if (emittedWarnings.has(key)) return;
    emittedWarnings.add(key);
    emit({event:'warning',...warning});
    report.warn?.(warning);
  }
  async function openWorker() {
    check();
    const worker = await workerFactory({signal,quiet});
    worker.onPlan = emit;
    worker.onReport = emit;
    worker.onWarning = warning => emit({event:'warning', ...warning});
    return worker;
  }
  const opts = options(module.output,command,values,warn);
  const state = sketchControlValues(module.controls,values.set);
  if (command !== 'still') report.frames?.(Math.floor((opts.last - opts.first) / opts.stride) + 1);
  const extension = command === 'still' ? (opts.settings.format ?? 'png') : 'mp4';
  if (command !== 'capture' && values.output && !values.output.toLowerCase().endsWith('.' + extension)) {
    throw new Error(`Output must end in .${extension}.`);
  }
  if (values['artifact-scan']) {
    report.scan(opts.first,opts.last);
  }
  const video = command === 'render' || command === 'preview';
  const cache = values['cache-dir'];
  const refresh = values['refresh-cache'];
  // Only the still cache and the default video manifest include file dependencies.
  const trackAssets = video ? !cache : command === 'still' && !!cache;
  let worker = await openWorker();
  let release;
  let shot;
  try {
    async function setupShot() {
      shot?.dispose();
      shot = await prepare(module,url,worker,opts.settings,state,{observeHash,trackAssets});
    }
    await setupShot();
    const {settings,fps,duration,first,last,time,stride} = opts;
    if (video) {
      if (!worker.info.capabilities.includes('async-png')) throw new NativeError('Update the native CLI for asynchronous PNG encoding.', 2);
      settings.pngCompression = opts.pngCompression;
    }
    const frame = async (t,index,forceFull) => {
      check();
      const scene = await shot.frame(t,index,forceFull);
      check();
      return scene;
    };
    if (worker.info.capabilities.includes('settings-fps')) settings.fps = fps;
    const timeA = command === 'still' ? time : first / fps;
    const indexA = command === 'still' ? Math.floor(time * fps) : first;
    const otherIndex = Math.min(Math.max(0,Math.ceil(duration*fps)-1),indexA+1);
    const history = settings.denoise === 'oidn3Temporal' || settings.denoise === 'temporal';
    // Only resumable manifests and jobs that may recreate the shot need an
    // identity across setups. Forced full packets own separate allocations.
    const identifyReplay = command === 'capture' ? opts.sampleBudget !== undefined :
      video && !history && !cache;
    let orderedReplay = false;
    async function checkReplay() {
      if (orderedReplay) return (await frame(timeA,indexA,true)).source;
      const firstPose = (await frame(timeA,indexA,true)).descriptor;
      await frame(otherIndex/fps,otherIndex,true);
      let replay = await frame(timeA,indexA,true);
      if (!firstPose.equals(replay.descriptor)) {
        if (command !== 'capture') throw new Error(`frame(t=${timeA}) is not deterministic. Assign an absolute pose from t and frame.`);
        // Capture can replay an ordered sequence from a fresh setup.
        await setupShot();
        replay = await frame(timeA,indexA,true);
        if (!firstPose.equals(replay.descriptor)) throw new Error('Shot setup is not deterministic.');
        orderedReplay = true;
      }
      return identifyReplay ? replay.source : undefined;
    }
    const early = await checkReplay();
    const canCheck = worker.info.capabilities.includes('check-settings');
    let preflight;
    let estimate, denoiserWeights, directLightCandidates, warmupFrames = 0;
    if (canCheck || command === 'validate') {
      const scene = await frame(timeA,indexA);
      await worker.scene(scene);
      if (video && history && cache && !refresh) preflight = scene;
      if (canCheck) {
        const index = command === 'still' ? indexA : first + Math.floor((last-first)/stride)*stride;
        const {header} = await worker.request('check',{t:command === 'still' ? time : index/fps,frame:index,settings});
        estimate = header.estimate;
        denoiserWeights = header.denoiserWeights ?? undefined;
        directLightCandidates = header.directLightCandidates;
        warmupFrames = header.warmupFrames ?? 0;
      } else if (settings.render || settings.display || settings.sampleSequence || settings.denoise === 'cleanAuxLarge') {
        throw new Error('Update the native CLI to validate the requested render settings.');
      }
    }
    const fallback = settings.denoise === 'temporal' && !denoiserWeights;
    if (strict && fallback) throw new NativeError('Set MUTRACER_OIDN_WEIGHTS to the three cleanAuxLarge weights or disable strict.',2);
    const frames = command === 'still' ? 1 : Math.floor((last-first)/stride)+1;
    const traceSize = settings.size.map(edge => Math.ceil(Math.fround(edge / Math.fround(settings.upscale ?? 1))));
    const latency = settings.denoise === 'temporal' ? temporalLatency(settings) : 0;
    const contextStart = history && opts.preset ? 0 : latency ? Math.max(0,first-latency-1) : first;
    const contextEnd = Math.min(Math.max(0,Math.ceil(duration*fps)-1),last+latency);
    const contextFrames = history && command !== 'still' ? first-contextStart+contextEnd-last : 0;
    const plan = {estimatedContextFrames:contextFrames,preset:opts.preset,presetVersion:opts.presetVersion,settings,traceSize,fps,frames,first,last,
      denoiserWeights,directLightCandidates,warmupFrames, ...estimate,
      model:settings.denoise === 'temporal' ? fallback ? 'standard' : 'cleanAuxLarge' : settings.denoise,
      pixelSamples:traceSize[0]*traceSize[1]*settings.spp*(frames+warmupFrames+(opts.preset ? contextFrames : 0))};
    if (command === 'validate') {
      emit({event:'validated',module:file,...plan});
      return;
    }
    if (quiet || opts.preset) emit({event:'plan',...plan});
    const retryGpu = async (nextFrame, operation) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await operation();
        } catch (error) {
          check();
          if (!(error instanceof NativeError) || error.code !== 5 || attempt >= 2) throw error;
          emit({event:'retry',frame:nextFrame(),attempt:attempt+1,message:error.message});
          await worker.close();
          worker = await openWorker();
        }
      }
    };
    const render = (scene, index, t) => retryGpu(() => index, async () => {
      await worker.scene(scene);
      return worker.request('render',{t,frame:index,settings});
    });
    const output = resolve(values.output);
    if (command === 'capture') {
      await mkdir(output,{recursive:true});
      release = await lock(output);
      if ((await readdir(output)).some(name => name.startsWith('frame-') || name === 'capture.json')) {
        throw new Error('Use an empty capture directory.');
      }
      if (denoiserWeights) emit({event:'denoiser',weights:denoiserWeights});
      await captureShot(worker, shot, async () => {
        // Replay from the same setup and preflight state as the pilot.
        await setupShot();
        if (await checkReplay() !== early) throw new Error('Shot setup changed between pilot and render.');
        if (canCheck) await frame(timeA,indexA);
        return shot;
      }, opts, values, output, denoiserWeights, emit);
      return;
    }
    if (cache && (!canCheck || !worker.info.build)) throw Error('Update the native worker to use --cache-dir.');
    const identity = cache && {runtime:await runtime(),build:worker.info.build,settings,denoiserWeights,
      fps,command,directLightCandidates,warmupFrames};
    if (command === 'still') {
      const scene = await frame(time,indexA);
      let path, source;
      if (cache) {
        const slot = hashJson({version:2,identity,file,state,time,indexA,assets:shot.assets});
        const identify = () => hashJson([slot,scene.source]);
        const directory = resolve(cache,'stills');
        await mkdir(directory,{recursive:true});
        path = resolve(directory,slot+'.'+extension);
        const bytes = !refresh && await readFrame(path,identify);
        if (bytes) {
          await atomic(output,bytes);
          emit({event:'reused',frame:indexA,path:output});
          return;
        }
        source = identify();
      }
      const result = settings.denoise === 'temporal' ? await retryGpu(() => indexA, async () => {
        let image;
        for await (const frame of worker.temporalFrames([{frame:indexA,t:time,scene}],settings)) {
          if (frame.frame !== indexA || image) throw new NativeError('Unexpected temporal still frame.');
          image = frame;
        }
        if (!image) throw new NativeError('Missing temporal still frame.');
        return image;
      }) : await render(scene,indexA,time);
      if (quiet) emit({event:'submitted',frame:indexA,t:time});
      if (path) await writeFrame(path,source,result.bytes);
      await atomic(output,result.bytes);
      emit({event:'frame',frame:indexA,path:output,elapsedMs:result.header?.elapsedMs});
      return;
    }

    // Independent frames are identified by their actual worker descriptors.
    // A change elsewhere in the timeline need not invalidate every pose.
    const key = cache ? hashJson({version:2,identity,file,stride,first,last,preset:opts.preset,presetVersion:opts.presetVersion})
      : hashJson({version:1,build:worker.info.build,settings,denoiserWeights,fps,stride,first,last,early,
        assets:shot.assets,module:file ? digest(await readFile(file)) : undefined,state,preset:opts.preset,presetVersion:opts.presetVersion});
    const directory = cache ? resolve(cache,'videos',key) : resolve(values['keep-frames'] ?? `${output}.frames`);
    await mkdir(directory,{recursive:true});
    release = await lock(directory);
    if (!cache) {
      const manifest = resolve(directory,'node-manifest.json');
      try {
        if ((await readFile(manifest,'utf8')).trim() !== key) throw new Error('Render settings changed. Use a new frame directory.');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if ((await readdir(directory)).some(name => name.toLowerCase().endsWith('.png'))) {
          throw new Error('Frame directory contains PNGs without a manifest.');
        }
        await atomic(manifest,key + '\n');
      }
    }
    let publishedAt = performance.now();
    const published = event => {
      const now = performance.now();
      emit({...event,elapsedMs:now-publishedAt});
      publishedAt = now;
    };
    const pastOnly = settings.denoise === 'oidn3Temporal';
    const sequence = cache && history ? sequenceCache(directory,key,contextStart,contextEnd,first,last,stride) : undefined;
    let reused = false;
    if (sequence && !refresh) {
      let beforeVerification;
      const verified = await sequence.verify(index => {
        beforeVerification ??= preflight.source;
        return frame(index/fps,index);
      });
      if (verified) {
        for (let index=first; index<=last; index+=stride) {
          emit({event:'reused',frame:index,path:framePath(directory,index)});
        }
        reused = true;
      } else if (verified === false) {
        // Restore the same absolute-pose preflight state after a failed replay.
        await setupShot();
        await checkReplay();
        if ((await frame(timeA,indexA)).source !== beforeVerification) throw Error('Shot setup changed during cache verification.');
      }
    }
    preflight = undefined;
    if (history && !reused) {
      await sequence?.start();
      // Submit the surrounding shot context even when only a subrange is exported.
      const end = contextEnd;
      let next = first, windowKey, begin, canTrim = false;
      const checkWindow = (index, {plan}) => {
        if (pastOnly || index !== begin) return;
        if (!plan?.temporal?.selected) throw new Error('Update the native CLI to verify the selected temporal windows.');
        const key = hashJson(plan.temporal.selected);
        if (next > first && key !== windowKey) throw new Error('Temporal radii changed during GPU retry. Restart the render.');
        windowKey = key;
        // Auto reflections and budget reductions can depend on the first scene.
        // Without HDR stabilization, animated exposure accumulates a floating-point
        // distance from the last cut, used at a strict post-reuse threshold.
        // Auto exposure also depends on readings before the temporal window.
        canTrim = !settings.display?.autoExposure && !plan.temporal.reduced && typeof plan.temporal.requested?.reflectionMotion === 'boolean' &&
          (plan.temporal.selected.stabilizationRadius > 0 ||
            typeof (settings.display?.toneMappingExposure ?? settings.display?.exposure) !== 'object');
      };
      await retryGpu(() => Math.min(next,last), async () => {
        // The three symmetric windows compose. Include the preceding input for
        // motion, stationary intervals and lighting transitions at the left edge.
        begin = !opts.preset && canTrim ? Math.max(0,next-latency-1) : contextStart;
        const sources = new Map();
        async function* inputs() {
          for (let index=begin; index<=end; index+=stride) {
            const started = performance.now();
            const scene = await frame(index/fps,index);
            if (sequence) sequence.input(scene.source);
            if (index>=next && index<=last) {
              sources.set(index,{started,sceneMs:performance.now()-started});
            }
            yield {frame:index,t:index/fps,scene};
          }
        }
        const submitted = (index,header,timing) => {
          checkWindow(index,header);
          if (quiet) emit({event:'submitted',frame:index,t:index/fps,context:index<first || index>last});
          const source = sources.get(index);
          if (source) Object.assign(source,timing);
        };
        let expected = begin;
        for await (const {frame:index,bytes,actualExposure,timing} of worker.temporalFrames(inputs(),settings,submitted,{prefetch:true})) {
          if (index !== expected) throw new NativeError(`Unexpected temporal frame ${index}.`);
          expected += stride;
          if (index<next || index>last) continue;
          const path = framePath(directory,index);
          const writeStarted = performance.now();
          const {started,sceneMs,sceneTransferMs,requestMs} = sources.get(index);
          if (onFrame) await onFrame({frame:index,t:index/fps,bytes:Buffer.from(bytes)});
          check();
          await atomic(path,bytes);
          sequence?.output(bytes);
          sources.delete(index);
          published({event:'frame',frame:index,t:index/fps,path,samples:settings.spp,actualExposure,
            timing:{...timing,sceneMs,sceneTransferMs,requestMs,writeMs:performance.now()-writeStarted,totalMs:performance.now()-started}});
          next += stride;
        }
        if (expected <= end) throw new NativeError('Incomplete temporal sequence.');
      });
      await sequence?.complete();
    } else if (!history) {
      const completed = new Set();
      let current = first;
      await retryGpu(() => current, async () => {
        const pending = new Map();
        async function* inputs() {
          for (let index=first; index<=last; index+=stride) {
            if (completed.has(index)) continue;
            const started = performance.now();
            const t = index / fps;
            const scene = await frame(t,index);
            const identify = () => cache ? hashJson([key,index,scene.source]) : scene.source;
            const path = framePath(directory,index);
            if (!refresh && await readFrame(path,identify,cache ? undefined : index)) {
              completed.add(index);
              emit({event:'reused',frame:index,path});
              continue;
            }
            pending.set(index,{source:identify(),path,t,started,sceneMs:performance.now()-started});
            current = pending.keys().next().value;
            yield {frame:index,t,scene};
          }
        }
        const submitted = (index,_header,timing) => Object.assign(pending.get(index),timing);
        for await (const {frame:index,bytes,timing} of worker.temporalFrames(inputs(),settings,submitted,{prefetch:true})) {
          if (index !== pending.keys().next().value) throw new NativeError(`Unexpected frame ${index}.`);
          const {source,path,t,started,sceneMs,sceneTransferMs,requestMs} = pending.get(index);
          const writeStarted = performance.now();
          await writeFrame(path,source,bytes);
          pending.delete(index);
          completed.add(index);
          published({event:'frame',frame:index,t,path,samples:settings.spp,timing:{...timing,sceneMs,sceneTransferMs,requestMs,writeMs:performance.now()-writeStarted,totalMs:performance.now()-started}});
          current = pending.keys().next().value ?? index + stride;
        }
        if (pending.size) throw new NativeError('Incomplete PNG sequence.');
      });
    }
    // The native encoder reads every numbered PNG in the directory.
    if (cache && (await readdir(directory)).filter(name => /\d\.png$/i.test(name)).length !== frames) {
      throw Error('Unexpected images in the video cache. Use a fresh --cache-dir.');
    }
    const encode = ['encode',directory,'--fps',String(fps),'-o',output];
    if (stride !== 1) encode.push('--stride',String(stride));
    if (values['contact-sheet']) encode.push('--contact-sheet',resolve(values['contact-sheet']));
    check();
    await encodeVideo(encode,{signal,quiet,expectedFrames:quiet ? frames : undefined});
  } finally {
    try { shot?.dispose(); }
    finally { await Promise.all([release?.(), worker.close()]); }
  }
}
