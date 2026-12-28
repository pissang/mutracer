import {resolve} from 'node:path';
import {offlineSampleCap} from '../../src/temporal/offlineSamplePlan.ts';
import {temporalWindows} from './temporal-windows.mjs';
import presets from '../../src/video/presets.json';

export const defaultPreset = presets.default;

function withPreset(input, command, values) {
  if (values.preset !== undefined && !['render','validate'].includes(command)) {
    throw new Error('--preset requires validate or render.');
  }
  const name = values.preset ?? input.preset;
  if (name === undefined || !['render','validate'].includes(command)) return input;
  if (typeof name !== 'string' || !Object.hasOwn(presets.profiles,name)) {
    throw new Error('Unknown preset. Choose ' + Object.keys(presets.profiles).join(', ') + '.');
  }
  const profile = presets.profiles[name];
  if (values.preset === undefined) return {...input,spp:input.spp ?? profile.spp,denoise:input.denoise ?? profile.denoise};
  const {cuts, motionBlur} = input.temporal ?? {};
  const temporal = cuts ? {cuts} : {};
  if (profile.denoise === 'temporal' && motionBlur !== undefined) temporal.motionBlur = motionBlur;
  return {...input,...profile,upscale:undefined,sampleSequence:undefined,temporal:Object.keys(temporal).length ? temporal : undefined};
}

export const number = (value, label, min, max) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be an integer in [${min}, ${max}].`);
  return n;
};

export function temporalLatency(settings) {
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

function canonicalDisplay(input, warnDeprecated, warn) {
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

export function options(input, command, values, warn) {
  if (!input || typeof input !== 'object') throw new Error('Export output from the shot module.');
  input = withPreset(input,command,values);
  const preset = values.preset ?? input.preset;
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
  if (w * h > 16777216 || (command === 'render' || preview || command === 'validate' && preset !== undefined) && (w % 2 || h % 2)) {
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
  if (preview && temporal) delete temporal.motionBlur;
  if (temporal?.motionBlur !== undefined) {
    const blur = temporal.motionBlur;
    if (!Number.isFinite(blur?.shutterAngle) || blur.shutterAngle < 0 || blur.shutterAngle > 360 ||
        Object.keys(blur).some(key => key !== 'shutterAngle')) {
      throw new Error('Use temporal.motionBlur with shutterAngle between 0 and 360 degrees.');
    }
    if (blur.shutterAngle && denoise !== 'temporal') throw new Error('Motion blur requires temporal denoising.');
  }
  if (values['warmup-frames'] !== undefined) {
    if (denoise !== 'oidn3Temporal') throw new Error('--warmup-frames requires OIDN 3 Temporal.');
    temporal.warmupFrames = number(values['warmup-frames'], 'warmup frames', 0, 64);
  }
  if (temporal?.warmupFrames !== undefined) number(temporal.warmupFrames, 'warmup frames', 0, 64);
  if (preset !== undefined && denoise !== 'oidn3Temporal' && temporal?.warmupFrames !== undefined) {
    throw new Error('Remove temporal.warmupFrames or choose OIDN 3 Temporal.');
  }
  if (temporal?.cuts !== undefined && (!Array.isArray(temporal.cuts) || temporal.cuts.some(cut =>
    Number.isInteger(cut) ? cut < 0 || cut >= count : !Number.isFinite(cut?.time) || cut.time < 0 || cut.time >= duration))) {
    throw new Error('Use temporal.cuts with frame indices or {time} inside the shot.');
  }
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
  return {preset, presetVersion:preset && presets.version, duration, fps, first, last, time, pngCompression, sampleBudget, sampleFloor, stride: preview ? 2 : 1,
    supplementMap: supplement?.map,
    settings: {size:[w,h], spp, seed, denoise, upscale, seedValue, sampleSequenceOffset:offset, tracer,
      sampleSequence, ...(experimental && {experimentalCapture:true}), ...(region && {region}),
      ...(supplement && {experimentalSupplement: {goal:supplement.goal, cap:supplement.cap, mode:supplement.mode, compact:supplement.compact, radius:supplement.radius, hold:supplement.hold, sparse:supplement.sparse}}),
      ...(values['artifact-scan'] && {experimentalScan:true}),
      ...(sequenceStride !== undefined && {experimentalSequenceStride: sequenceStride}),
      ...(projection === 'planar' && {experimentalPlanar:true}), ...(temporal && {temporal}), display: canonicalDisplay(display, command === 'validate', warn), format,
      render: values.bounces === undefined ? render : {...render, bounces:number(values.bounces, 'Bounces', 1, 20)}}};
}
