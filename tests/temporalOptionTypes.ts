// Compiled by typecheck:examples; these assertions validate the mode-specific temporal option union.
import type {TemporalDenoiserOptions, TemporalMode} from '../src/temporal.js';

// Existing valid configurations keep compiling.
const offlineDefault: TemporalDenoiserOptions = {};
const offline: TemporalDenoiserOptions = {mode: 'offline', historyRadius: {min: 4, max: 8}, accumulateGuides: true,
  reflectionMotion: true, denoiser: {type: 'oidn', model: 'small'}, postRadius: 2};
const interactive: TemporalDenoiserOptions = {mode: 'interactive', historyRadius: 5, postRadius: 0,
  stabilizeSparkle: false, denoiser: {type: 'atrous', specular: false}, taa: true};
const interactiveOidn: TemporalDenoiserOptions = {mode: 'interactive', historyRadius: 0, denoiser: {type: 'oidn', model: 'standard'}};
const mode = 'interactive' as TemporalMode;
const dynamic: TemporalDenoiserOptions = {mode, historyRadius: 4, denoiser: null};
void offlineDefault; void offline; void interactive; void interactiveOidn; void dynamic;

// @ts-expect-error Adaptive history radii are offline only.
const adaptiveInteractive: TemporalDenoiserOptions = {mode: 'interactive', historyRadius: {min: 2, max: 4}};
// @ts-expect-error The à-trous denoiser is interactive only.
const offlineAtrous: TemporalDenoiserOptions = {mode: 'offline', denoiser: {type: 'atrous'}};
// @ts-expect-error The default mode is offline, so it rejects the à-trous denoiser too.
const defaultAtrous: TemporalDenoiserOptions = {denoiser: {type: 'atrous'}};
// @ts-expect-error Preview TAA is interactive only.
const offlineTaa: TemporalDenoiserOptions = {taa: true};
// @ts-expect-error Guide accumulation is offline only.
const interactiveGuides: TemporalDenoiserOptions = {mode: 'interactive', accumulateGuides: true};
// @ts-expect-error Reflection motion is offline only, even when disabled.
const interactiveReflections: TemporalDenoiserOptions = {mode: 'interactive', reflectionMotion: false};
void adaptiveInteractive; void offlineAtrous; void defaultAtrous; void offlineTaa; void interactiveGuides; void interactiveReflections;
