import {AOV_BACKGROUND_ID} from '../scene/aovId.js';

// Mesh IDs exclude the background ID. Its second word distinguishes the
// environment (all ones) from the scene's analytic light slots.
export const reflectionBackgroundWGSL = `const REFLECTION_BACKGROUND = ${AOV_BACKGROUND_ID}u;`;

// The transient center record uses the sign of its nonnegative half-float
// roughness to carry eligibility. Capture removes it before decoding the lobes.
export const reflectionEndpointEligibleBit = '0x8000u';
export const reflectionEndpointShrinkSamples = 16;

const wordBits = 32;

export function reflectionEndpointSlotBytes(pixels: number) {
  return Math.ceil(pixels / wordBits) * Uint32Array.BYTES_PER_ELEMENT;
}

export const reflectionEndpointBitmapWGSL = /* wgsl */ `
fn endpointBitmapWord(pixel: u32, slot: u32) -> u32 {
  let wordsPerSlot = (p.size.x*p.size.y+31u)/32u;
  return slot*wordsPerSlot+pixel/32u;
}
fn endpointBitmapMask(pixel: u32) -> u32 { return 1u << (pixel%32u); }
`;
