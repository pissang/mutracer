// One optional compiler/runtime boundary for both backends.
export {createGraphCompiler} from './state.js';
export {materialGraphShader} from './shader.js';
export {materialGraphConstants} from './features.js';
export {materialSlotPlan} from './slotTextures.js';
export {canInlineGraphPlan} from './inlinePolicy.js';
