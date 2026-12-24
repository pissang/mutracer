// Compiled by typecheck:examples; these assertions validate both temporal modes.
import {TemporalDenoiser, type TemporalDenoiserOptions, type TemporalMode} from '../src/temporal.js';
import {loadTemporalDenoiser} from 'oidn-viewport';
import type Engine from '../src/Engine.js';
import type Render from '../src/Render.js';

// Existing valid configurations keep compiling.
const offlineDefault: TemporalDenoiserOptions = {};
const offline: TemporalDenoiserOptions = {mode: 'offline', strength: 0.75, reflectionMotion: 'auto',
  denoiser: {type: 'oidn', model: 'small'}, memoryBudget: 2 ** 30};
void offlineDefault; void offline;
const interactive: TemporalDenoiserOptions = {mode: 'interactive', model: device => loadTemporalDenoiser('model.tza', {device})};
// @ts-expect-error The model requires an explicit interactive mode.
const missingMode: TemporalDenoiserOptions = {model: interactive.model};
void missingMode;
// @ts-expect-error An interactive model or loader is required.
const missingModel: TemporalDenoiserOptions = {mode: 'interactive'};
// @ts-expect-error Spatial denoising is an offline option.
const interactiveSpatial: TemporalDenoiserOptions = {mode: 'interactive', model: interactive.model, denoiser: null};
// @ts-expect-error Offline strength is not a Temporal OIDN option.
const interactiveStrength: TemporalDenoiserOptions = {mode: 'interactive', model: interactive.model, strength: .5};
// @ts-expect-error The OIDN model belongs to interactive mode.
const offlineModel: TemporalDenoiserOptions = {mode: 'offline', model: interactive.model};
void missingModel; void interactiveSpatial; void interactiveStrength; void offlineModel;

async function useInteractive(engine: Engine, render: Render) {
  const model = await loadTemporalDenoiser('model.tza', {device: engine.device!});
  const filter = new TemporalDenoiser(engine, {mode: 'interactive', model});
  filter.attach(render);
  await filter.prepare(render, {upscale: 1.5});
  await render.converge({samples: 1});
  const frame = await filter.denoise(render, {upscale: {width: 640, height: 384}});
  engine.display.present(frame); await engine.display.toBlob(frame);
  await frame.readPixels('denoised'); filter.reset(); filter.dispose(); model.dispose();
}
void useInteractive;
// @ts-expect-error Offline temporal windows follow strength.
const offlineWindows: TemporalDenoiserOptions = {mode: 'offline', historyRadius: 4};
// @ts-expect-error The legacy preview filter has been removed.
const atrous: TemporalDenoiserOptions = {denoiser: {type: 'atrous'}};
// @ts-expect-error The old TAA resolve has been removed.
const taa: TemporalDenoiserOptions = {taa: true};
const mode: TemporalMode = 'offline';
void interactive; void offlineWindows; void atrous; void taa; void mode;
