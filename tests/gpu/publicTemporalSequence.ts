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
    // Reuse one filter as the first committed material changes across shots.
    const offline = new TemporalDenoiser(engine, {spatial: {type: 'oidn', weightsBaseUrl: '/oidn/weights/', model: 'standard'}});
    const material = surface.materials[0], roughness = material.specularRoughness;
    try {
      for (const smooth of [true, false, true]) {
        material.specularRoughness = smooth ? .05 : .7;
        engine.update();
        const sequence = offline.begin(render);
        check(sequence.latency === (smooth ? 23 : 19), 'Attachment reused the previous stabilization radius');
        await pose(0);
        await sequence.push();
        const plan = sequence.plan;
        check(plan?.reflectionMotion === smooth && (plan.stabilizationRadius ?? 0) === (smooth ? 4 : 0) &&
          plan.strength === (smooth ? .5 : .15) && !plan.reduced, 'Default window disagrees with reflection tracking');
        sequence.dispose();
      }
    } finally {
      offline.dispose();
      material.specularRoughness = roughness;
      engine.update();
    }
    const clip = builtin.begin(render, {frameCount: 3});
    check(clip.latency > 3, 'Builtin short clip did not exercise delayed output');
    for (let i = 0; i < 3; i++) {
      if (i === 1) clip.reset();
      light.intensity = i === 0 ? .2 : 2;
      await pose(i);
      check(!await clip.push(), 'Unexpected early output');
    }
    const shortBytes = clip.plan!.bytes;
    check(clip.plan?.reduced === false, 'Short clip downgraded the requested windows');
    for await (const frame of clip.flush()) {
      indices.push(frame.index);
      const pixels = await frame.readPixels('accumulated');
      images.push(pixels.data);
      check(pixels.width === 31 && pixels.height === 17, 'Builtin changed the fixed output size');
      check(engine.display.present(frame) === frame, 'Builtin sequence presentation failed');
    }
    check(JSON.stringify(indices) === '[0,1,2]', 'Builtin short clip lost or reordered its tail');
    for (const [start, frameCount] of [[0, 1], [1, 2]]) {
      const isolated = builtin.begin(render);
      for (let i = 0; i < frameCount; i++) {
        light.intensity = start ? 2 : .2;
        await pose(start + i);
        await isolated.push();
      }
      for await (const frame of isolated.flush()) {
        const data = (await frame.readPixels('accumulated')).data;
        const expected = images[start + frame.index];
        const mae = data.reduce((sum, value, i) => sum + Math.abs(value - expected[i]), 0) / data.length;
        check(mae < 1e-4, `Builtin cut differs from an isolated shot: ${start + frame.index}, MAE ${mae}`);
      }
    }
    let held: TemporalFrame | undefined;
    const bounded = builtin.begin(render, {frameCount: 1});
    await pose(0); await bounded.push();
    bounded.reset();
    await pose(1);
    const error = await bounded.push().catch(error => error);
    check(error instanceof RangeError && /frameCount/.test(error.message) && !bounded.plan,
      'Push past the total sequence limit did not release the clip');
    const longer = builtin.begin(render);
    for (let i = 0; i <= longer.latency; i++) { await pose(i); held = await longer.push(); }
    check(longer.plan!.bytes > shortBytes, 'An unknown sequence reused the previous bound');
    check(held?.index === 0, 'Builtin push did not deliver the first ready frame');
    for await (const frame of longer.flush()) { held = frame; break; }
    let expired = false; try { await held!.readPixels(); } catch { expired = true; }
    check(expired, 'Breaking the animation retained a borrowed frame');
    const abort = new AbortController();
    let cancelled = false, cancelledOutputs = 0;
    try {
      const cancelledClip = builtin.begin(render, {signal: abort.signal});
      for (let i = 0; i < 3; i++) {
        await pose(i);
        if (i === 1) abort.abort();
        if (await cancelledClip.push()) cancelledOutputs++;
      }
    } catch (error) { cancelled = error instanceof DOMException && error.name === 'AbortError'; }
    check(cancelled && !cancelledOutputs, 'Cancelling a delayed animation emitted or retained its tail');
    const resumed: number[] = [];
    const restart = builtin.begin(render);
    await pose(0);
    await restart.push();
    for await (const frame of restart.flush()) resumed.push(frame.index);
    check(JSON.stringify(resumed) === '[0]', 'Builtin animation failed to restart after an early break');
    const tracking = new TemporalDenoiser(engine, {reflectionMotion: true, spatial: null});
    try {
      const changing = tracking.begin(render, {frameCount: 5});
      await pose(0); await changing.push();
      const compact = changing.plan!.bytes;
      surface.materials[0].baseColor = [.2, .8, .1];
      await pose(1); await changing.push();
      check(changing.plan!.bytes === compact, 'Material revision changed key capacity');
      surface.materials[0].aovId = 0xfffffffe;
      await pose(2); await changing.push();
      const wide = changing.plan!.bytes;
      check(wide > compact, 'Large material ID did not expand the history');
      changing.reset();
      surface.aovId = 0xfffffffd;
      await pose(3); await changing.push();
      check(changing.plan!.bytes > wide && changing.plan!.reflectionMotion && !changing.plan!.reduced,
        'Large object ID did not expand reflection endpoints independently');
      let n = 0;
      for await (const frame of changing.flush()) {
        check(frame.index === n++ && (await frame.readPixels()).data.every(Number.isFinite), 'Lost a pending frame during expansion');
      }
      check(n === 4, 'Flushing before frameCount did not finish the actual inputs');
    } finally { tracking.dispose(); }
    const customIndices: number[] = [];
    const live = custom.begin(render, {upscale: {width: 61, height: 33}});
    for (let i = 0; i < 3; i++) {
      if (i === 2) live.reset();
      camera.position = [i * .012, 0, 3]; camera.lookAt([0, 0, 0]); await pose(i);
      const frame = await live.push();
      customIndices.push(frame.index);
      const image = await createImageBitmap(await engine.display.toBlob(frame));
      check(image.width === 61 && image.height === 33, 'Custom temporal export did not preserve exact reconstruction size'); image.close();
      const pixels = await frame.readPixels();
      check(pixels.width === 61 && pixels.height === 33 && pixels.data.every(Number.isFinite), 'Custom output readback is invalid');
      check(engine.display.present(frame) === frame, 'Custom sequence presentation failed');
    }
    for await (const _ of live.flush()) throw new Error('Unexpected custom tail');
    check(JSON.stringify(customIndices) === '[0,1,2]' && customFilter.blends === 1, 'Custom history did not advance and reset at the cut');
    return {builtin: indices, cancelled, restarted: resumed, custom: customIndices, customBlends: customFilter.blends, customResets: customFilter.resets};
  } finally { builtin.dispose(); custom.dispose(); customFilter.dispose(); render.dispose(); engine.dispose(); }
}
