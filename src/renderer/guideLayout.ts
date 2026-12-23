import { CONTINUATION_BINDING } from './continuationLayout.js';

// The guide pass consumes a complete batch before the main pass reuses the slots.
export const GUIDE_OFFSET_BINDING = CONTINUATION_BINDING + 1;
export const guideTaskVectors = 5;
