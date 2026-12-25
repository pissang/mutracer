// Compiled by typecheck:examples; validates the discriminant and inferred capabilities.
import {TemporalDenoiser, TemporalSequence, type CustomTemporalFilter, type TemporalDenoiserOptions, type TemporalDenoiserType} from '../src/temporal.js';
import {loadTemporalDenoiser} from 'oidn-webgpu';
import type Engine from '../src/Engine.js';
import type Render from '../src/Render.js';

const builtinDefault: TemporalDenoiserOptions = {};
const builtin: TemporalDenoiserOptions = {type: 'builtin', strength: .75, reflectionMotion: 'auto',
  spatial: {type: 'oidn', model: 'small'}, memoryBudget: 2 ** 30};
const model = (device: GPUDevice) => loadTemporalDenoiser('model.tza', {device});
const oidn: TemporalDenoiserOptions = {type: 'oidn', model};
const denoiser: CustomTemporalFilter = {reset() {}, async denoise() {}};
const custom: TemporalDenoiserOptions = {type: 'custom', denoiser};
// @ts-expect-error The model requires an explicit implementation type.
const missingType: TemporalDenoiserOptions = {model};
// @ts-expect-error OIDN requires a model or loader.
const missingModel: TemporalDenoiserOptions = {type: 'oidn'};
// @ts-expect-error Custom requires a real filter.
const missingCustom: TemporalDenoiserOptions = {type: 'custom'};
// @ts-expect-error Spatial denoising is a builtin option.
const oidnSpatial: TemporalDenoiserOptions = {type: 'oidn', model, spatial: null};
// @ts-expect-error Builtin strength is not an OIDN option.
const oidnStrength: TemporalDenoiserOptions = {type: 'oidn', model, strength: .5};
// @ts-expect-error An OIDN model cannot configure builtin.
const builtinModel: TemporalDenoiserOptions = {type: 'builtin', model};
// @ts-expect-error The old API has no aliases.
const legacy: TemporalDenoiserOptions = {mode: 'offline', denoiser: null};
// @ts-expect-error Explicit window radius is internal.
const windowRadius: TemporalDenoiserOptions = {type: 'builtin', historyRadius: 4};
// @ts-expect-error Atrous and TAA are removed.
const atrous: TemporalDenoiserOptions = {spatial: {type: 'atrous'}};
// @ts-expect-error TAA is removed.
const taa: TemporalDenoiserOptions = {taa: true};
const type: TemporalDenoiserType = 'builtin';
void builtinDefault; void builtin; void oidn; void custom; void missingType; void missingModel; void missingCustom;
void oidnSpatial; void oidnStrength; void builtinModel; void legacy; void windowRadius; void atrous; void taa; void type;

async function useTemporal(engine: Engine, render: Render) {
  const defaultFilter = new TemporalDenoiser(engine);
  const builtinType: 'builtin' = defaultFilter.type; void builtinType;
  const oidnFilter = new TemporalDenoiser(engine, {type: 'oidn', model});
  const oidnType: 'oidn' = oidnFilter.type; void oidnType;
  const customFilter = new TemporalDenoiser(engine, {type: 'custom', denoiser});
  const customType: 'custom' = customFilter.type; void customType;
  // @ts-expect-error Only begin creates sequences.
  new TemporalSequence();
  // @ts-expect-error OIDN has no automatic scene invalidation policy.
  new TemporalDenoiser(engine, {type: 'oidn', model, historyInvalidation: 'auto'});
  // @ts-expect-error Per-frame denoising belongs to the sequence.
  await defaultFilter.denoise(render);
  // @ts-expect-error begin owns the attachment.
  defaultFilter.attach(render);
  // @ts-expect-error Builtin does not accept upscale.
  defaultFilter.begin(render, {upscale: 2});
  // @ts-expect-error Push belongs to the sequence.
  defaultFilter.push(render);
  // @ts-expect-error No mode compatibility alias.
  new TemporalDenoiser(engine, {mode: 'interactive', model});
  // @ts-expect-error An explicit OIDN type parameter needs its options.
  new TemporalDenoiser<'oidn'>(engine);
  const sequence = oidnFilter.begin(render, {upscale: {width: 640, height: 384}});
  await sequence.prepare();
  await render.converge({samples: 1});
  const frame = await sequence.push();
  engine.display.present(frame); await engine.display.toBlob(frame);
  sequence.dispose();
  const offline = defaultFilter.begin(render);
  await render.converge({samples: 1});
  const delayed = await offline.push();
  // @ts-expect-error Builtin outputs can be delayed.
  await delayed.readPixels();
  if (delayed) await engine.display.toBlob(delayed);
  for await (const frame of offline.flush()) await frame.readPixels();
  const live = customFilter.begin(render, {upscale: 2});
  await render.converge({samples: 1});
  await (await live.push()).readPixels();
  live.reset();
  oidnFilter.dispose(); defaultFilter.dispose(); customFilter.dispose();
}
void useTemporal;
