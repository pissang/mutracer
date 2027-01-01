import {sobolWgsl} from './sobol.wgsl.js';
export {default, sobolWgsl} from './sobol.wgsl.js';

// Raster tiles use full-image coordinates and stride for the sample sequence.
export function raySamplingWgsl(rasterWindow: boolean, directSobol: boolean, splitGuide = false) {
  const raster = rasterWindow ? /* wgsl */ `
fn rasterSize(local: vec2f) -> vec2f {
  return select(local, cameraUniform.rasterWindow.zw, cameraUniform.rasterWindow.z > 0.0);
}
fn rasterPixel(local: vec2u) -> vec2u {
  return local + vec2u(cameraUniform.rasterWindow.xy);
}
` : splitGuide ? /* wgsl */ `
fn rasterPixel(local: vec2u) -> vec2u { return local; }
` : '';
  // Queues and guide records address the local output, even though the
  // random sequence and camera jitter use the full-image pixel.
  const index = 'var<private> rasterIndex: u32;\n';
  return raster + index + sobolWgsl(rasterWindow ? 'u32(rasterSize(rtUniform.outputSize).x)' : undefined, directSobol);
}
