import {WGPUFullQuadPass} from './WGPUFullQuadPass.js';
import {composeDefine, compositeDenoiseOutputMain, createComposeMain} from './wgsl/compose.frag.wgsl.js';
import {createDenoiseLayersMain, resampleDenoiseLayer} from './wgsl/customDenoise.wgsl.js';

/** Shared texture composition for traced and reconstructed scene-linear color. */
export function createWebGPUComposePass(device: GPUDevice, regional: boolean) {
  return new WGPUFullQuadPass('compose', device, {
    textureWillBeRead: true,
    fsMain: createComposeMain('srgb', regional, {temporalCoverage: true, toneLayout: 'packed'}) + compositeDenoiseOutputMain,
    fsDefine: composeDefine,
    uniforms: [
      ...(regional ? [{label: 'rasterWindow', type: 'vec4f' as const, data: [0, 0, 0, 0]}] : []),
      {label: 'toneMappingParams', type: 'vec4f', data: [0, 0, 1, 0]},
      {label: 'colorGradingParams', type: 'vec4f', data: [1, 1, 0, 0]},
      {label: 'agxParams', type: 'vec2f', data: [1, 0]},
      {label: 'flatBackgroundColor', type: 'vec4f', data: [0, 0, 0, 0]},
      {label: 'useTemporalCoverage', type: 'f32', data: 0},
      {label: 'shadowCatcherColor', type: 'vec3f', data: [0, 0, 0]},
      {label: 'shadowCatcherAlpha', type: 'f32', data: 1},
      {label: 'shadowCatcherEnabled', type: 'f32', data: 0},
      {label: 'bloomIntensity', type: 'f32', data: 0}
    ],
    outputs: ['color', 'denoiseColor', 'denoiseAlbedo'],
    inputs: ['colorTex', 'foregroundTex', 'catcherBackgroundTex', 'guideBackgroundTex', 'flatBackgroundMaskTex', 'shadowCatcherTex', 'bloomTex']
  });
}

/** Bring the catcher layers and opacity to the HDR reconstruction grid before composing. */
export function createReconstructedLayersPass(device: GPUDevice) {
  const {source, main} = createDenoiseLayersMain(true);
  const pass = new WGPUFullQuadPass('Reconstructed HDR layers', device, {
    textureWillBeRead: true, fsDefine: source, fsMain: main,
    inputs: ['originalTex', 'filteredTex', 'foregroundTex', 'backgroundTex'],
    outputs: ['foreground', 'background']
  });
  pass.setOutputParams({foreground: {format: 'rgba32float'}, background: {format: 'rgba32float'}});
  return pass;
}

export function createReconstructedShadowPass(device: GPUDevice) {
  const pass = new WGPUFullQuadPass('Reconstructed shadow catcher', device, {
    inputs: ['shadowTex'], outputs: ['shadow'], fsDefine: resampleDenoiseLayer('shadowTex'),
    fsMain: 'output.shadow = resample_shadowTex(uv2);'
  });
  pass.setOutputParams({shadow: {format: 'rgba16float'}});
  return pass;
}
