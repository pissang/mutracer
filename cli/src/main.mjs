import {sketchControlValues} from '../../src/util/sketchControls.ts';
import {applyLens, createMaterialXBinding} from '../../src/util/shot.ts';
import {createHash, webcrypto} from 'node:crypto';
import {mkdir, open, readFile, readdir, rename, unlink, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import * as THREE from 'three';
import * as mutracer from '../../src/main.ts';
import {validateSketchVolumes} from '../../src/util/threeVolumes.ts';
import {THREESync, fromTHREECamera} from '../../src/three.ts';
import {CAMERA as C} from '../../native/src/layout.ts';
import {NativeSceneEncoder} from '../../native/src/scene-descriptor.ts';
import {DescriptorReplica,fullPacketParts} from '../../native/src/descriptor-transport.ts';
import {createSketchLibraries} from '../../viewer/src/engine/sketchLibraries.ts';
import {loaders} from './load.mjs';
import {strictConversion} from './strict.mjs';
import {NativeError, Worker, nativeCommand} from './worker.mjs';
import {planSampling} from './offline-sampling.mjs';
import {Report} from './report.mjs';
import {offlineSampleCap} from '../../src/temporal/offlineSamplePlan.ts';
import {temporalWindows} from './temporal-windows.mjs';

const report = new Report(record => process.stdout.write(JSON.stringify(record) + '\n'));
const emit = record => report.emit(record);
const emittedWarnings = new Set();
const warn = warning => {
  const key = JSON.stringify(warning);
  if (emittedWarnings.has(key)) return;
  emittedWarnings.add(key);
  emit({event:'warning', ...warning});
  console.error(`Warning ${warning.pointer}: ${warning.message} ${warning.hint}`.trim());
};
const openWorker = async () => {
  const worker = await Worker.open();
  worker.onPlan = emit;
  worker.onReport = emit;
  worker.onWarning = warning => emit({event:'warning', ...warning});
  return worker;
};
const digest = data => createHash('sha256').update(data).digest('hex');
const digestAsync = async data => Buffer.from(await webcrypto.subtle.digest('SHA-256', data)).toString('hex');
const hashJson = object => digest(JSON.stringify(object));
const number = (value, label, min, max) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be an integer in [${min}, ${max}].`);
  return n;
};

function temporalLatency(settings) {
  const {historyRadius, postRadius, stabilizationRadius} = temporalWindows(settings.temporal);
  return historyRadius.max + postRadius + stabilizationRadius;
}

// Experimental supplemental samples for pixels with weak temporal history.
// Without a map, each frame selects pixels from the past half of its window.
// A map directory replays per-frame extra samples, either into the center only
// or as ordinary history counted at the actual sample count (control). Past
// selection may follow geometry-planned base tiles from a sample budget.
function supplementOptions(values, denoise, tracer, temporal, sampleBudget) {
  const keys = ['supplement-goal','supplement-cap','supplement-map','supplement-mode','supplement-dispatch','supplement-radius','supplement-region','supplement-hold','supplement-estimate','supplement-feather'];
  if (keys.every(key => values[key] === undefined)) return;
  if (denoise !== 'temporal' || tracer !== 'hardware' || temporal?.experimentalWindows?.accumulateGuides) {
    throw new Error('Supplemental samples need hardware temporal rendering with current-frame guides.');
  }
  const cap = number(values['supplement-cap'] ?? '16', 'supplement cap', 1, 64);
  const map = values['supplement-map'];
  const mode = values['supplement-mode'] ?? (map ? 'center' : 'past');
  if (!['past','center','history'].includes(mode) || (mode === 'past') !== (map === undefined)) {
    throw new Error('Use --supplement-mode center or history with --supplement-map DIR:KIND, and past without a map.');
  }
  if (sampleBudget !== undefined && map) throw new Error('A sample budget combines only with past selection.');
  const goal = Number(values['supplement-goal'] ?? (map ? '1' : '4'));
  if (!Number.isFinite(goal) || goal < 1) throw new Error('Supplement goal must be at least 1.');
  let parsed;
  if (map) {
    const split = map.lastIndexOf(':');
    if (split <= 0) throw new Error('Use --supplement-map DIR:KIND, for example DIR:past.f32 or DIR:need.u8.');
    parsed = {directory: resolve(map.slice(0, split)), kind: map.slice(split + 1)};
    if (!/^[\w-]+\.(f32|u8)$/.test(parsed.kind)) throw new Error('Supplement map kinds end in .f32 or .u8.');
  }
  const dispatch = values['supplement-dispatch'] ?? 'list';
  if (!['list','image'].includes(dispatch)) throw new Error('Use --supplement-dispatch list or image.');
  const region = values['supplement-region'] ?? 'weakest';
  if (!['weakest','mean'].includes(region)) throw new Error('Use --supplement-region weakest or mean.');
  const feather = number(values['supplement-feather'] ?? '0', 'supplement feather', 0, 8);
  if (feather && region === 'mean') throw new Error('A supplement feather needs the weakest region.');
  const radius = number(values['supplement-radius'] ?? '2', 'supplement radius', 0, 8) | (region === 'mean' ? 256 : 0) | feather << 16;
  const hold = Number(values['supplement-hold'] ?? '0');
  if (!(hold >= 0 && hold < 1) || map && hold) throw new Error('Supplement hold must lie in [0, 1) and needs past selection.');
  const estimate = values['supplement-estimate'] ?? 'full';
  if (!['full','sparse'].includes(estimate) || map && estimate !== 'full') {
    throw new Error('Use --supplement-estimate full or sparse with past selection.');
  }
  return {goal, cap, mode, map: parsed, compact: dispatch === 'list', radius, hold, sparse: estimate === 'sparse'};
}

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

function args() {
  const {values, positionals} = parseArgs({
    allowPositionals: true,
    options: {
      output: {type: 'string', short: 'o'}, help: {type: 'boolean', short: 'h'},
      size: {type: 'string'}, spp: {type: 'string'}, upscale: {type:'string'}, 'warmup-frames': {type:'string'}, fps: {type: 'string'}, frames: {type: 'string'},
      t: {type: 'string'}, set: {type: 'string', multiple: true}, seed: {type: 'string'}, denoise: {type: 'string'}, tracer: {type: 'string'},
      bounces: {type: 'string'}, format: {type: 'string'}, 'png-compression': {type:'string'}, 'sample-sequence': {type: 'string'},
      'keep-frames': {type: 'string'}, 'contact-sheet': {type: 'string'},
      'seed-value': {type: 'string'}, 'sample-stride': {type: 'string'},
      'reflection-motion': {type: 'string'}, 'history-radius': {type: 'string'},
      'post-radius': {type: 'string'}, 'stabilization-radius': {type:'string'}, 'timing-only': {type: 'boolean'},
      'context': {type: 'string'}, 'sample-budget': {type: 'string'}, region: {type: 'string'},
      'artifact-scan': {type: 'boolean'},
      'sample-floor': {type: 'string'}, 'save-geometry': {type: 'boolean'},
      'supplement-goal': {type: 'string'}, 'supplement-cap': {type: 'string'},
      'supplement-map': {type: 'string'}, 'supplement-mode': {type: 'string'},
      'supplement-dispatch': {type: 'string'}, 'supplement-radius': {type: 'string'},
      'supplement-region': {type: 'string'}, 'supplement-hold': {type: 'string'},
      'supplement-estimate': {type: 'string'}, 'supplement-feather': {type: 'string'},
    },
  });
  if (values.help) return {};
  const [command, file] = positionals;
  if (positionals.length !== 2 || !['validate','still','preview','render','capture'].includes(command)) {
    throw new Error('Usage: mutracer-node validate|still|preview|render|capture SHOT.mjs [-o FILE]');
  }
  if (command !== 'validate' && !values.output) throw new Error('Specify -o FILE.');
  return {command, file: resolve(file), values};
}

function canonicalDisplay(input, warnDeprecated) {
  if (!input) return input;
  const display = {...input};
  if (display.tonemap !== undefined && display.toneMapping === undefined) {
    display.toneMapping = display.tonemap === 'none' ? 'linear' : display.tonemap;
    delete display.tonemap;
    if (warnDeprecated) warn({code:'deprecated-field', pointer:'/output/display/tonemap', message:'Deprecated field.', hint:'Use toneMapping.'});
  }
  if (display.exposure !== undefined && display.toneMappingExposure === undefined) {
    if (warnDeprecated) warn({code:'deprecated-field', pointer:'/output/display/exposure', message:'Deprecated field.', hint:'Use toneMappingExposure in linear units.'});
    // A legacy track interpolates in stops. The native worker must evaluate it.
    if (typeof display.exposure === 'number') {
      const linear = Math.fround(2 ** Math.fround(display.exposure));
      if (Number.isFinite(linear) && linear > 0) {
        display.toneMappingExposure = linear;
        delete display.exposure;
      }
    }
  }
  return display;
}

function options(input, command, values) {
  if (!input || typeof input !== 'object') throw new Error('Export output from the shot module.');
  const duration = input.duration ?? 0;
  if (input.duration !== undefined && !(Number.isFinite(duration) && duration > 0)) {
    throw new Error('Export output.duration as a positive number of seconds, or omit it for a still.');
  }
  if (!duration && !['still','validate'].includes(command)) throw new Error('Export output.duration to render video.');
  const preview = command === 'preview';
  const fps = number(values.fps ?? input.fps ?? 24, 'fps', 1, 240);
  // A shot without a duration is one still frame at t = 0.
  const count = Math.max(1, Math.ceil(fps * duration));
  if (count > 100000) throw new Error('A shot can contain at most 100000 frames.');
  const size = values.size ? values.size.split(/[xX]/) : preview ? [384,216] : input.size ?? [1280,720];
  if (!Array.isArray(size) || size.length !== 2) throw new Error('Expected a frame size WxH.');
  const [w,h] = size.map(edge => number(edge, 'Frame edge', 1, 8192));
  if (w * h > 16777216 || (command === 'render' || preview) && (w % 2 || h % 2)) {
    throw new Error('Use at most 16777216 pixels and even edges for MP4.');
  }
  const spp = number(values.spp ?? (preview ? 8 : input.spp ?? 32), 'spp', 1, 16384);
  const seed = values.seed ?? input.seed ?? 'fixed';
  if (!['fixed','frame'].includes(seed)) throw new Error('Use --seed fixed or frame.');
  const denoise = values.denoise === 'oidn3-temporal' ? 'oidn3Temporal' : values.denoise ?? (preview ? 'none' : input.denoise ?? 'oidn');
  const upscale = values.upscale === undefined ? input.upscale : Number(values.upscale);
  if (upscale !== undefined && (!Number.isFinite(upscale) || upscale < 1 || upscale > 3 || (upscale > 1 && denoise !== 'oidn3Temporal'))) {
    throw new Error('Use --upscale 1–3 with --denoise oidn3-temporal.');
  }
  if (denoise === 'oidn3Temporal' && spp !== 1) throw new Error('OIDN 3 Temporal requires --spp 1.');
  if (!['oidn','cleanAuxLarge','temporal','oidn3Temporal','none'].includes(denoise)) throw new Error('Use --denoise oidn, cleanAuxLarge, temporal, oidn3-temporal or none.');
  const tracer = values.tracer ?? input.tracer ?? 'hardware';
  if (!['hardware','software'].includes(tracer)) throw new Error('Use --tracer hardware or software.');
  const seedValue = number(values['seed-value'] ?? input.seedValue ?? 12345, 'seedValue', 0, 0xffffffff);
  const offset = number(input.sampleSequenceOffset ?? 0, 'sampleSequenceOffset', 0, 0xffffffff);
  if (offset + spp > 0x100000000) throw new Error('Sequence range exceeds 32-bit sample indices.');
  if (values.frames !== undefined && !/^\d+(?:-\d+)?$/.test(values.frames)) {
    throw new Error('Expected --frames N or A-B (inclusive).');
  }
  const range = values.frames?.split('-') ?? [0,count-1];
  const first = number(range[0],'Frame',0,count-1);
  const last = number(range[1] ?? first,'Frame',0,count-1);
  if (first > last) throw new Error('Frame range starts after it ends.');
  const time = Number(values.t ?? 0);
  if (command === 'still' && (!Number.isFinite(time) || time < 0 || time > duration)) throw new Error('Still time must be within the shot.');
  const render = input.render;
  const display = input.display;
  for (const [name, group] of [['render', render], ['display', display]]) {
    if (group !== undefined && (group === null || typeof group !== 'object' || Array.isArray(group))) {
      throw new Error(`output.${name} must be an object.`);
    }
  }
  const sampleSequence = values['sample-sequence'] ?? input.sampleSequence ??
    (denoise === 'temporal' || denoise === 'oidn3Temporal' ? 'frame' : undefined);
  if (sampleSequence !== undefined && !['fixed','frame'].includes(sampleSequence)) {
    throw new Error('Use sampleSequence fixed or frame.');
  }
  if (denoise === 'temporal' && (preview || sampleSequence !== 'frame')) {
    throw new Error('Temporal rendering requires stride 1 and output.sampleSequence set to frame.');
  }
  const experimentalKeys = ['seed-value','sample-stride','reflection-motion','history-radius','post-radius','stabilization-radius','timing-only','context','region','sample-budget','sample-floor','save-geometry','artifact-scan','supplement-goal','supplement-cap','supplement-map','supplement-mode','supplement-dispatch','supplement-radius','supplement-region','supplement-hold','supplement-estimate','supplement-feather'];
  const experimental = command === 'capture';
  if (!experimental && experimentalKeys.some(key => values[key] !== undefined)) {
    throw new Error('Experimental options require the capture command.');
  }
  if (values['artifact-scan'] && (values['timing-only'] || denoise !== 'temporal')) {
    throw new Error('--artifact-scan requires temporal denoising and sidecar output.');
  }
  const temporal = denoise === 'temporal' && experimental || values['warmup-frames'] !== undefined ? {...input.temporal} : input.temporal && {...input.temporal};
  if (values['warmup-frames'] !== undefined) {
    if (denoise !== 'oidn3Temporal') throw new Error('--warmup-frames requires OIDN 3 Temporal.');
    temporal.warmupFrames = number(values['warmup-frames'], 'warmup frames', 0, 64);
  }
  if (temporal?.warmupFrames !== undefined) number(temporal.warmupFrames, 'warmup frames', 0, 64);
  const projection = values['reflection-motion'];
  if (projection !== undefined) {
    if (!temporal || denoise !== 'temporal' || !['off','planar','curved'].includes(projection)) {
      throw new Error('Use --reflection-motion off, planar or curved with temporal denoising.');
    }
    temporal.reflectionMotion = projection !== 'off';
  }
  if (input.temporal?.experimentalWindows !== undefined) throw new Error('Set experimental windows with capture flags.');
  for (const [flag, key] of [['history-radius','historyRadius'], ['post-radius','postRadius'], ['stabilization-radius','stabilizationRadius']]) {
    if (values[flag] === undefined) continue;
    if (!temporal || denoise !== 'temporal') throw new Error(`--${flag} requires temporal denoising.`);
    temporal.experimentalWindows = {...temporal.experimentalWindows, [key]: number(values[flag], flag, 0, key === 'postRadius' ? 3 : 32)};
  }
  if (temporal?.experimentalWindows?.postRadius === 0) temporal.experimentalWindows.stabilizeSparkle = false;
  const sampleBudget = values['sample-budget'] === undefined ? undefined : Number(values['sample-budget']);
  const sampleFloor = values['sample-floor'] === undefined ? 10 : Number(values['sample-floor']);
  if (sampleBudget !== undefined && (denoise !== 'temporal' || tracer !== 'hardware' ||
      temporal?.experimentalWindows?.accumulateGuides || !Number.isFinite(sampleBudget) || sampleBudget < spp || sampleBudget > Math.max(spp, offlineSampleCap))) {
    throw new Error('Sample budgets need hardware offline rendering with current-frame guides and a budget between base spp and max(base spp, 8).');
  }
  if ((values['sample-floor'] !== undefined || values['save-geometry']) && sampleBudget === undefined) {
    throw new Error('Specify a sample budget to configure or save the geometry pilot.');
  }
  if (!Number.isFinite(sampleFloor) || sampleFloor <= 0) throw new Error('Sample floor must be positive.');
  const supplement = supplementOptions(values, denoise, tracer, temporal, sampleBudget);
  let region;
  if (values.region !== undefined) {
    if (!/^\d+,\d+,\d+,\d+$/.test(values.region)) throw new Error('Use --region x,y,width,height.');
    const [x,y,width,height] = values.region.split(',').map(Number);
    if (!width || !height || x + width > w || y + height > h) {
      throw new Error('The capture region must fit inside the full frame.');
    }
    if (sampleBudget !== undefined || supplement) {
      throw new Error('--region cannot be combined with adaptive or supplemental sampling.');
    }
    region = [x,y,width,height];
  }
  const strideMinimum = supplement ? (sampleBudget === undefined ? spp : Math.max(spp, offlineSampleCap)) + supplement.cap :
    sampleBudget === undefined ? spp : Math.max(spp, offlineSampleCap);
  const sequenceStride = values['sample-stride'] === undefined ? (sampleBudget === undefined && !supplement ? undefined : Math.max(32, strideMinimum)) :
    number(values['sample-stride'], 'sample stride', strideMinimum, 0xffffffff);
  const format = values.format;
  if (format !== undefined && (command !== 'still' || !['png','exr'].includes(format))) {
    throw new Error('Use --format png or exr for a still.');
  }
  if (values['png-compression'] !== undefined && !['render','preview'].includes(command)) throw new Error('Use --png-compression with render or preview.');
  const pngCompression = values['png-compression'] ?? input.pngCompression ?? 'fast';
  if (!['fast','balanced','high','none'].includes(pngCompression)) throw new Error('Use --png-compression fast, balanced, high or none.');
  return {duration, fps, first, last, time, pngCompression, sampleBudget, sampleFloor, stride: preview ? 2 : 1,
    supplementMap: supplement?.map,
    settings: {size:[w,h], spp, seed, denoise, upscale, seedValue, sampleSequenceOffset:offset, tracer,
      sampleSequence, ...(experimental && {experimentalCapture:true}), ...(region && {region}),
      ...(supplement && {experimentalSupplement: {goal:supplement.goal, cap:supplement.cap, mode:supplement.mode, compact:supplement.compact, radius:supplement.radius, hold:supplement.hold, sparse:supplement.sparse}}),
      ...(values['artifact-scan'] && {experimentalScan:true}),
      ...(sequenceStride !== undefined && {experimentalSequenceStride: sequenceStride}),
      ...(projection === 'planar' && {experimentalPlanar:true}), ...(temporal && {temporal}), display: canonicalDisplay(display, command === 'validate'), format,
      render: values.bounces === undefined ? render : {...render, bounces:number(values.bounces, 'Bounces', 1, 20)}}};
}

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state,1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function approximateLegacy(material) {
  if (!material.isMeshLambertMaterial && !material.isMeshPhongMaterial) return;
  if (Object.keys(material).some(key => /map$/i.test(key) && material[key]?.isTexture)) return;
  return new mutracer.OpenPBRMaterial({
    baseColor: material.color.toArray(),
    specularRoughness: material.isMeshPhongMaterial ? Math.sqrt(2 / (Math.max(0, material.shininess) + 2)) : 1,
    specularColor: material.isMeshPhongMaterial ? material.specular.toArray() : [1,1,1],
    specularWeight: material.isMeshLambertMaterial ? 0 : 1,
    geometryOpacity: material.opacity,
    alphaMode: material.transparent ? 'blend' : 'auto',
    emissionColor: material.emissive.toArray(), emissionLuminance: material.emissiveIntensity,
  });
}

const libraries = createSketchLibraries(bytes =>
  import('data:text/javascript;base64,' + Buffer.from(bytes).toString('base64')));

async function prepare(module, url, worker, settings, defaults) {
  if (typeof module.setup !== 'function' || typeof module.frame !== 'function') {
    throw new Error('Export setup(context) and frame(context) from the shot module.');
  }
  const dependencies = new Map();
  const shared = await libraries(module.requires, dependencies);
  const setup = await module.setup({...shared, THREE, load:loaders(worker,url,dependencies), mutracer, rng:rng(settings.seedValue)});
  const {scene,camera} = setup ?? {};
  const threeScene = scene?.isScene;
  const threeCamera = camera?.isPerspectiveCamera || camera?.isOrthographicCamera;
  const nativeScene = !threeScene && Array.isArray(scene?.meshes) && Array.isArray(scene?.lights);
  if (!(threeScene && threeCamera || nativeScene && (threeCamera || camera instanceof mutracer.Camera))) {
    throw new Error('setup must return a Three.js Scene and camera, or a MuTracer scene with a Three.js or MuTracer camera.');
  }
  if (threeScene) validateSketchVolumes(scene);
  const sink = {};
  const legacy = new WeakMap();
  const applyMaterialX = createMaterialXBinding();
  const materialNames = new WeakMap();
  const sync = threeScene ? new THREESync(sink, {
    scene, camera, convertMaterial:approximateLegacy,
    onMeshConverted(mesh, source, group) {
      const original = Array.isArray(source.material) ? source.material[group.materialIndex ?? 0] : source.material;
      if (original?.name) materialNames.set(mesh.materials[0], original.name);
      const converted = applyMaterialX(mesh, original);
      if (!converted) return;
      if (original.name) materialNames.set(converted, original.name);
    },
  }) : undefined;
  const encoder = new NativeSceneEncoder(async () => {throw new Error('Use a loaded HDR texture for the environment.');}, undefined, 'ordered');
  const replica = new DescriptorReplica();
  let revision;
  async function encodeFrame(scene, lens, forceFull) {
    if (forceFull) {
      encoder.reset();
      replica.reset();
      revision = undefined;
    }
    const prepared = await encoder.prepare(scene,lens,settings.size);
    const descriptor = replica.apply(prepared.parts);
    const data = Buffer.from(descriptor.buffer,descriptor.byteOffset,descriptor.byteLength);
    // Preserve the full-descriptor identity for replay and resuming. WebCrypto
    // snapshots its input synchronously, so the next pose can reuse the replica.
    const source = digestAsync(data);
    source.catch(() => {});
    const previous = revision;
    revision = {};
    prepared.accept();
    return {...prepared,descriptor:data,source,previous,revision,fullParts:()=>fullPacketParts(descriptor.length,[descriptor])};
  }
  return {
    geometryCuts: module.experimentalGeometryCuts ?? [],
    artifactEvents: module.artifactEvents ?? [],
    get aovNames() {
      const meshes = (sync ? sink.scene : scene).meshes;
      const materials = [...new Set(meshes.flatMap(mesh => mesh.materials))];
      return {objects: meshes.map(mesh => mesh.name || null),
        materials: materials.map(material => materialNames.get(material) || material.name || null)};
    },
    get materialsByMeshName() {
      const meshes = (sync ? sink.scene : scene).meshes;
      const materials = [...new Set(meshes.flatMap(mesh => mesh.materials))];
      return Object.fromEntries(meshes.filter(mesh => mesh.name)
        .map(mesh => [mesh.name, mesh.materials.map(material => materials.indexOf(material) + 1)]));
    },
    get assets() { return [...dependencies.entries()].sort(([a],[b]) => a.localeCompare(b)); },
    async frame(t, index, forceFull = false) {
      await module.frame({t,frame:index,scene,camera,state:{...defaults}});
      if (threeCamera) {
        camera.aspect = settings.size[0] / settings.size[1];
        camera.updateProjectionMatrix();
      }
      if (!sync) {
        const lens = threeCamera ? applyLens(THREE, fromTHREECamera(camera),camera,undefined) : camera;
        return encodeFrame(scene,lens,forceFull);
      }
      scene.traverseVisible(node => {
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        for (const material of materials) {
          if (!material?.isMeshLambertMaterial && !material?.isMeshPhongMaterial) continue;
          const snapshot = JSON.stringify([material.color,material.specular,material.shininess,material.opacity,material.transparent,material.emissive,material.emissiveIntensity, Object.keys(material).filter(key => /map$/i.test(key) && material[key]?.isTexture)]);
          const previous = legacy.get(material);
          if (previous && previous !== snapshot) material.needsUpdate = true;
          legacy.set(material,snapshot);
        }
      });
      strictConversion(scene,()=>sync.update());
      const nativeCamera = sink.camera ?? fromTHREECamera(camera);
      nativeCamera.fStop = 0;
      nativeCamera.focusDistance = 10;
      nativeCamera.sensorHeight = 24;
      return encodeFrame(sink.scene,applyLens(THREE,nativeCamera,camera,scene),forceFull);
    },
    dispose() {sync?.dispose();},
  };
}

async function atomic(file, data) {
  const temporary = `${file}.${process.pid}.tmp`;
  try { await writeFile(temporary,data); await rename(temporary,file); }
  finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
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

async function captureShot(worker, shot, replayShot, opts, values, directory, denoiserWeights) {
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
      if (plan && await scene.source !== planning.sources[index - begin]) {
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

async function main() {
  const {command,file,values} = args();
  if (!command) {
    console.log('Usage: mutracer-node validate|still|preview|render|capture SHOT.mjs [-o FILE] [--size WxH] [--spp N] [--frames N|A-B] [--set NAME=VALUE]\n' +
      'Frame indices are zero-based. Ranges are inclusive. By default, use the whole shot.\n' +
      'render and preview accept --png-compression fast|balanced|high|none.\n' +
      'capture --region x,y,width,height selects a top-left rectangle within --size.');
    return;
  }
  const url = pathToFileURL(file);
  if (['still','preview','render'].includes(command)) report.start(command,file,resolve(values.output));
  // Keep authored diagnostics away from the CLI's JSON lines.
  console.log = console.error.bind(console);
  console.info = console.log;
  const module = await import(url.href);
  const opts = options(module.output,command,values);
  const state = sketchControlValues(module.controls,values.set);
  if (command !== 'still') report.frames(Math.floor((opts.last - opts.first) / opts.stride) + 1);
  const extension = command === 'still' ? (opts.settings.format ?? 'png') : 'mp4';
  if (command !== 'capture' && values.output && !values.output.toLowerCase().endsWith('.' + extension)) {
    throw new Error(`Output must end in .${extension}.`);
  }
  if (values['artifact-scan']) {
    process.env.MUTRACER_TEMPORAL_SCAN = resolve(values.output);
    process.env.MUTRACER_TEMPORAL_SCAN_FRAMES = `${opts.first}-${opts.last}`;
  }
  let worker = await openWorker();
  let release;
  let shot;
  try {
    async function setupShot() {
      shot?.dispose();
      shot = await prepare(module,url,worker,opts.settings,state);
    }
    await setupShot();
    const {settings,fps,duration,first,last,time,stride} = opts;
    if (['render','preview'].includes(command)) {
      if (!worker.info.capabilities.includes('async-png')) throw new NativeError('Update the native CLI for asynchronous PNG encoding.', 2);
      settings.pngCompression = opts.pngCompression;
    }
    const frame = (t,index,forceFull) => shot.frame(t,index,forceFull);
    const timeA = command === 'still' ? time : first / fps;
    const indexA = command === 'still' ? Math.floor(time * fps) : first;
    const other = Math.min(duration,timeA + 1 / fps);
    let orderedReplay = false;
    async function checkReplay() {
      const early = await (await frame(timeA,indexA,true)).source;
      if (orderedReplay) return early;
      await frame(other,Math.floor(other * fps),true);
      if (await (await frame(timeA,indexA,true)).source === early) return early;
      if (command === 'capture') {
        // Capture can replay identical frame sequences from a fresh setup,
        // even when a shot's transforms retain floating-point pose state.
        await setupShot();
        if (await (await frame(timeA,indexA,true)).source === early) {
          orderedReplay = true;
          return early;
        }
      }
      throw new Error(`frame(t=${timeA}) is not deterministic. Assign an absolute pose from t and frame.`);
    }
    const early = await checkReplay();
    const canCheck = worker.info.capabilities.includes('check-settings');
    let denoiserWeights, directLightCandidates, warmupFrames = 0;
    if (canCheck || command === 'validate') {
      const scene = await frame(timeA,indexA);
      await worker.scene(scene);
      if (canCheck) {
        const index = command === 'still' ? indexA : first + Math.floor((last-first)/stride)*stride;
        const {header} = await worker.request('check',{t:command === 'still' ? time : index/fps,frame:index,settings});
        denoiserWeights = header.denoiserWeights ?? undefined;
        directLightCandidates = header.directLightCandidates;
        warmupFrames = header.warmupFrames ?? 0;
      } else if (settings.render || settings.display || settings.sampleSequence || settings.denoise === 'cleanAuxLarge') {
        throw new Error('Update the native CLI to validate the requested render settings.');
      }
    }
    if (command === 'validate') {
      emit({event:'validated',module:file,directLightCandidates,pixelSamples:settings.size[0]*settings.size[1]*settings.spp*(last-first+1+warmupFrames)});
      return;
    }
    const retryGpu = async (nextFrame, operation) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await operation();
        } catch (error) {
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
      }, opts, values, output, denoiserWeights);
      return;
    }
    if (command === 'still' && settings.denoise === 'temporal') {
      const scene = await frame(time,indexA);
      const inputs = [{frame:indexA,t:time,scene}];
      const bytes = await retryGpu(() => indexA, async () => {
        let image;
        for await (const result of worker.temporalFrames(inputs,settings)) {
          if (result.frame !== indexA || image) throw new NativeError('Unexpected temporal still frame.');
          image = result.bytes;
        }
        if (!image) throw new NativeError('Missing temporal still frame.');
        return image;
      });
      await atomic(output,bytes);
      emit({event:'frame',frame:indexA,path:output});
      return;
    }
    if (command === 'still') {
      const {header,bytes} = await render(await frame(time,indexA), indexA,time);
      await atomic(output,bytes);
      emit({event:'frame',frame:indexA,path:output,elapsedMs:header.elapsedMs});
      return;
    }

    const directory = resolve(values['keep-frames'] ?? `${output}.frames`);
    await mkdir(directory,{recursive:true});
    release = await lock(directory);
    const key = hashJson({version:1,build:worker.info.build,settings,denoiserWeights,fps,stride,first,last,early,assets:shot.assets,module:digest(await readFile(file))});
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
    let publishedAt = performance.now();
    const published = event => {
      const now = performance.now();
      emit({...event,elapsedMs:now-publishedAt});
      publishedAt = now;
    };
    const pastOnly = settings.denoise === 'oidn3Temporal';
    if (settings.denoise === 'temporal' || pastOnly) {
      // Submit the surrounding shot context even when only a subrange is exported.
      const latency = pastOnly ? 0 : temporalLatency(settings);
      const end = Math.min(Math.ceil(duration*fps)-1,last+latency);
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
        canTrim = !settings.display?.autoExposure && !plan.temporal.reduced && settings.temporal?.reflectionMotion !== 'auto' &&
          (plan.temporal.selected.stabilizationRadius > 0 ||
            typeof (settings.display?.toneMappingExposure ?? settings.display?.exposure) !== 'object');
      };
      await retryGpu(() => Math.min(next,last), async () => {
        // The three symmetric windows compose. Include the preceding input for
        // motion, stationary intervals and lighting transitions at the left edge.
        begin = pastOnly ? first : Math.max(0,(canTrim ? next : first)-latency-1);
        const sources = new Map();
        async function* inputs() {
          for (let index=begin; index<=end; index+=stride) {
            const started = performance.now();
            const scene = await frame(index/fps,index);
            if (index>=next && index<=last) {
              sources.set(index,{source:scene.source,started,sceneMs:performance.now()-started});
            }
            yield {frame:index,t:index/fps,scene};
          }
        }
        const submitted = (index,header,timing) => {
          checkWindow(index,header);
          const source = sources.get(index);
          if (source) Object.assign(source,timing);
        };
        let expected = begin;
        for await (const {frame:index,bytes,actualExposure,timing} of worker.temporalFrames(inputs(),settings,submitted,{prefetch:true})) {
          if (index !== expected) throw new NativeError(`Unexpected temporal frame ${index}.`);
          expected += stride;
          if (index<next || index>last) continue;
          const path = resolve(directory,`frame_${String(index).padStart(6,'0')}.png`);
          const writeStarted = performance.now();
          const {source,started,sceneMs,sceneTransferMs,requestMs} = sources.get(index);
          await atomic(path,bytes);
          await atomic(path+'.json',JSON.stringify({source:await source,png:digest(bytes)}));
          sources.delete(index);
          published({event:'frame',frame:index,t:index/fps,path,samples:settings.spp,actualExposure,
            timing:{...timing,sceneMs,sceneTransferMs,requestMs,writeMs:performance.now()-writeStarted,totalMs:performance.now()-started}});
          next += stride;
        }
        if (expected <= end) throw new NativeError('Incomplete temporal sequence.');
      });
    } else {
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
            const source = scene.source;
            const path = resolve(directory,`frame_${String(index).padStart(6,'0')}.png`);
            const sidecar = path + '.json';
            try {
              const cache = JSON.parse(await readFile(sidecar,'utf8'));
              if (cache.source !== await source) throw new Error(`Frame ${index} changed. Use a new frame directory.`);
              if (digest(await readFile(path)) === cache.png) {
                completed.add(index);
                emit({event:'reused',frame:index,path});
                continue;
              }
            } catch (error) {
              if (error.code !== 'ENOENT') throw error;
            }
            pending.set(index,{source,path,sidecar,t,started,sceneMs:performance.now()-started});
            current = pending.keys().next().value;
            yield {frame:index,t,scene};
          }
        }
        const submitted = (index,_header,timing) => Object.assign(pending.get(index),timing);
        for await (const {frame:index,bytes,timing} of worker.temporalFrames(inputs(),settings,submitted,{prefetch:true})) {
          if (index !== pending.keys().next().value) throw new NativeError(`Unexpected frame ${index}.`);
          const {source,path,sidecar,t,started,sceneMs,sceneTransferMs,requestMs} = pending.get(index);
          const writeStarted = performance.now();
          await atomic(path,bytes);
          await atomic(sidecar,JSON.stringify({source:await source,png:digest(bytes)}));
          pending.delete(index);
          completed.add(index);
          published({event:'frame',frame:index,t,path,samples:settings.spp,timing:{...timing,sceneMs,sceneTransferMs,requestMs,writeMs:performance.now()-writeStarted,totalMs:performance.now()-started}});
          current = pending.keys().next().value ?? index + stride;
        }
        if (pending.size) throw new NativeError('Incomplete PNG sequence.');
      });
    }
    const encode = ['encode',directory,'--fps',String(fps),'-o',output];
    if (stride !== 1) encode.push('--stride',String(stride));
    if (values['contact-sheet']) encode.push('--contact-sheet',resolve(values['contact-sheet']));
    await nativeCommand(encode);
  } finally {
    shot?.dispose();
    if (release) await release();
    await worker.close();
  }
}

main().then(() => report.finish(), error => {
  console.error(error.message);
  process.exitCode = error instanceof NativeError ? error.code : 2;
  report.finish({code:process.exitCode, message:error.message});
});
