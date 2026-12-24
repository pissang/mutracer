// Compiled by typecheck:examples; these assertions validate the offline temporal options.
import type {TemporalDenoiserOptions, TemporalMode} from '../src/temporal.js';

// Existing valid configurations keep compiling.
const offlineDefault: TemporalDenoiserOptions = {};
const offline: TemporalDenoiserOptions = {mode: 'offline', strength: 0.75, reflectionMotion: 'auto',
  denoiser: {type: 'oidn', model: 'small'}, memoryBudget: 2 ** 30};
void offlineDefault; void offline;
// @ts-expect-error TemporalDenoiser is for offline animation.
const interactive: TemporalDenoiserOptions = {mode: 'interactive'};
// @ts-expect-error Offline temporal windows follow strength.
const offlineWindows: TemporalDenoiserOptions = {mode: 'offline', historyRadius: 4};
// @ts-expect-error The legacy preview filter has been removed.
const atrous: TemporalDenoiserOptions = {denoiser: {type: 'atrous'}};
// @ts-expect-error The old TAA resolve has been removed.
const taa: TemporalDenoiserOptions = {taa: true};
const mode: TemporalMode = 'offline';
void interactive; void offlineWindows; void atrous; void taa; void mode;
