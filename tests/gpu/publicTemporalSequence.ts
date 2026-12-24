import {AmbientLight, Engine, Mesh, OpenPBRMaterial, Render, createPlaneGeometry} from '../../src/main';
import Camera from '../../src/scene/Camera';
import {TemporalDenoiser, type CustomTemporalFilter, type CustomTemporalPrepareContext, type CustomTemporalContext,
  type TemporalModelInputs, type TemporalFrame} from '../../src/temporal';

function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }

// A caller-owned motion-reprojected history filter. It samples the current input
// and only keeps history in its own texture, never retaining a borrowed image.
class MotionBlend implements CustomTemporalFilter {
  private history?: GPUTexture;
  private pipeline?: GPUComputePipeline;
  private params?: GPUBuffer;
  private valid = false;
  blends = 0;
  resets = 0;

  reset() { this.valid = false; this.resets++; }

  prepare({device, outputSize, signal}: CustomTemporalPrepareContext) {
    signal.throwIfAborted();
    if (this.history?.width === outputSize.width && this.history.height === outputSize.height) return;
    this.history?.destroy();
    this.history = device.createTexture({label: 'Third-party temporal history', size: outputSize, format: 'rgba32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST});
    this.valid = false;
    this.params ??= device.createBuffer({size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    this.pipeline ??= device.createComputePipeline({layout: 'auto', compute: {entryPoint: 'main', module: device.createShaderModule({code: `
      @group(0) @binding(0) var color: texture_2d<f32>;
      @group(0) @binding(1) var<storage, read> motion: array<f32>;
      @group(0) @binding(2) var<storage, read> depth: array<f32>;
      @group(0) @binding(3) var history: texture_2d<f32>;
      @group(0) @binding(4) var result: texture_storage_2d<rgba32float, write>;
      @group(0) @binding(5) var<uniform> params: vec4u;
      @compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id: vec3u) {
        let size = textureDimensions(result);
        if (any(id.xy >= size)) { return; }
        let inSize = textureDimensions(color);
        let pixel = min(vec2u((vec2f(id.xy) + .5) * vec2f(inSize) / vec2f(size)), inSize - 1u);
        let i = pixel.x + pixel.y * inSize.x;
        var current = textureLoad(color, pixel, 0);
        let previous = vec2i(id.xy) + vec2i(round(vec2f(motion[i*3u], motion[i*3u+1u]) * vec2f(size) / vec2f(inSize)));
        if (params.x != 0u && all(previous >= vec2i(0)) && all(previous < vec2i(size)) && depth[i] + motion[i*3u+2u] > 0.) {
          current = mix(current, textureLoad(history, previous, 0), .35);
        }
        textureStore(result, id.xy, current);
      }`})}});
  }

  denoise(inputs: TemporalModelInputs, {device, output, signal}: CustomTemporalContext) {
    signal.throwIfAborted();
    check(this.pipeline && this.history && this.params, 'Custom filter was not prepared');
    device.queue.writeBuffer(this.params, 0, new Uint32Array([Number(this.valid), 0, 0, 0]));
    if (this.valid) this.blends++;
    const group = device.createBindGroup({layout: this.pipeline.getBindGroupLayout(0), entries: [
      {binding: 0, resource: inputs.color.createView()}, {binding: 1, resource: {buffer: inputs.motion.data}},
      {binding: 2, resource: {buffer: inputs.depth.data}}, {binding: 3, resource: this.history.createView()},
      {binding: 4, resource: output.createView()}, {binding: 5, resource: {buffer: this.params}}
    ]});
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(this.pipeline); pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(output.width / 8), Math.ceil(output.height / 8)); pass.end();
    encoder.copyTextureToTexture({texture: output}, {texture: this.history}, {width: output.width, height: output.height});
    device.queue.submit([encoder.finish()]); this.valid = true;
  }

  dispose() { this.history?.destroy(); this.params?.destroy(); }
}

export async function exercisePublicTemporalSequences(device: GPUDevice) {
  const engine = new Engine({canvas: document.createElement('canvas'), device});
  await engine.init();
  const camera = new Camera({projection: 'perspective', fov: 45});
  camera.position = [0, 0, 3]; camera.lookAt([0, 0, 0]);
  const surface = new Mesh(createPlaneGeometry(2, 2, 'vertical'), new OpenPBRMaterial({baseColor: [.6, .4, .2]}));
  const light = new AmbientLight({intensity: 1});
  engine.scene = {meshes: [surface], lights: [light], background: [.1, .1, .1, 1]}; engine.camera = camera; engine.update();
  engine.display.setSize(61, 33);
  const render = new Render(engine, {width: 31, height: 17, maxSamples: 1});
  const builtin = new TemporalDenoiser(engine, {spatial: null, historyInvalidation: 'manual'});
  const customFilter = new MotionBlend();
  const custom = new TemporalDenoiser(engine, {type: 'custom', denoiser: customFilter});
  const pose = async (index: number) => {
    engine.update(); await render.converge({samples: 1, sampleSequenceOffset: index});
  };
  const indices: number[] = [], images: Float32Array[] = [];
  try {
    check(builtin.latency > 3, 'Builtin short clip did not exercise delayed output');
    for await (const frame of builtin.denoiseFrames(render, {frameCount: 3, async renderFrame(i) {
      if (i === 1) builtin.reset();
      light.intensity = i === 0 ? .2 : 2;
      await pose(i);
    }})) {
      indices.push(frame.index);
      const pixels = await frame.readPixels('accumulated');
      images.push(pixels.data);
      check(pixels.width === 31 && pixels.height === 17, 'Builtin changed the fixed output size');
      check(engine.display.present(frame) === frame, 'Builtin sequence presentation failed');
    }
    check(JSON.stringify(indices) === '[0,1,2]', 'Builtin short clip lost or reordered its tail');
    for (const [start, frameCount] of [[0, 1], [1, 2]]) {
      for await (const frame of builtin.denoiseFrames(render, {frameCount, async renderFrame(i) {
        light.intensity = start ? 2 : .2;
        await pose(start + i);
      }})) {
        const data = (await frame.readPixels('accumulated')).data;
        const expected = images[start + frame.index];
        const mae = data.reduce((sum, value, i) => sum + Math.abs(value - expected[i]), 0) / data.length;
        check(mae < 1e-4, `Builtin cut differs from an isolated shot: ${start + frame.index}, MAE ${mae}`);
      }
    }
    let held: TemporalFrame | undefined;
    for await (const frame of builtin.denoiseFrames(render, {frameCount: 2, renderFrame: pose})) { held = frame; break; }
    let expired = false; try { await held!.readPixels(); } catch { expired = true; }
    check(expired, 'Breaking the animation retained a borrowed frame');
    const abort = new AbortController();
    let cancelled = false, cancelledOutputs = 0;
    try {
      for await (const frame of builtin.denoiseFrames(render, {frameCount: 3, signal: abort.signal, async renderFrame(i) {
        await pose(i);
        if (i === 1) abort.abort();
      }})) { void frame; cancelledOutputs++; }
    } catch (error) { cancelled = error instanceof DOMException && error.name === 'AbortError'; }
    check(cancelled && !cancelledOutputs, 'Cancelling a delayed animation emitted or retained its tail');
    const resumed: number[] = [];
    for await (const frame of builtin.denoiseFrames(render, {frameCount: 1, renderFrame: pose})) resumed.push(frame.index);
    check(JSON.stringify(resumed) === '[0]', 'Builtin animation failed to restart after an early break');
    const customIndices: number[] = [];
    for await (const frame of custom.denoiseFrames(render, {frameCount: 3, upscale: {width: 61, height: 33}, async renderFrame(i) {
      if (i === 2) custom.reset();
      camera.position = [i * .012, 0, 3]; camera.lookAt([0, 0, 0]); await pose(i);
    }})) {
      customIndices.push(frame.index);
      const image = await createImageBitmap(await engine.display.toBlob(frame));
      check(image.width === 61 && image.height === 33, 'Custom temporal export did not preserve exact reconstruction size'); image.close();
      const pixels = await frame.readPixels();
      check(pixels.width === 61 && pixels.height === 33 && pixels.data.every(Number.isFinite), 'Custom output readback is invalid');
      check(engine.display.present(frame) === frame, 'Custom sequence presentation failed');
    }
    check(JSON.stringify(customIndices) === '[0,1,2]' && customFilter.blends === 1, 'Custom history did not advance and reset at the cut');
    return {builtin: indices, cancelled, restarted: resumed, custom: customIndices, customBlends: customFilter.blends, customResets: customFilter.resets};
  } finally { builtin.dispose(); custom.dispose(); customFilter.dispose(); render.dispose(); engine.dispose(); }
}
