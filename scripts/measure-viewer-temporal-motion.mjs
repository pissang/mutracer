// Capture paired, fixed-path viewer sequences. Run against a viewer started
// from this checkout, with VIEWER_URL set if it uses a custom port.
// Motion can be static, slow, fast, or auto. Adjust angleOffset and dragScale
// for interiors where the orbit would otherwise cross a wall.
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {delay, launchChrome} from './reference-runtime.mjs';

const options = JSON.parse(process.argv[2] ?? '{}');
const origin = process.env.VIEWER_URL ?? 'http://localhost:3012';
const repo = process.env.MUTRACER_REPO ?? resolve(import.meta.dirname, '..');
const out = resolve(options.out ?? 'viewer-temporal-motion');

async function setup(repo, options) {
  const src = path => import('/@fs' + repo + '/src/' + path);
  const {getEngine} = await import('/src/engine/ViewerEngine.ts');
  const {useViewer} = await import('/src/store.ts');
  const {TemporalPreview} = await import('/src/engine/temporalPreview.ts');
  const {normalizeTemporalOptions} = await src('temporal/options.ts');
  const {default: Display} = await src('Display.ts');
  const viewer = getEngine();
  const engine = viewer.engine;
  const device = engine.device;
  const movesCamera = options.motion !== 'static' || !!options.angleOffset;
  if (movesCamera) viewer.beginOrbit();
  await new Promise(requestAnimationFrame);
  // A committed camera move normally unpauses the viewer through OrbitControls.
  // This probe owns both the camera and presentation until the trial ends.
  const controlsUpdate = viewer.controls.update;
  viewer.controls.update = () => false;
  useViewer.setState({paused: true});
  await engine._enqueueDenoise(async () => undefined);
  await device.queue.onSubmittedWorkDone();

  const errors = [];
  device.addEventListener('uncapturederror', event => errors.push(event.error.message));
  const target = viewer.controls.target.clone();
  const camera = viewer.activeCamera();
  const home = camera.position.clone().sub(target);
  const axis = camera.up.clone().normalize();
  const settings = useViewer.getState().settings;
  const config = {resolutionScale: settings.previewMaxResolutionScale, samples: options.samples ?? 1,
    bounces: Math.min(options.bounces ?? viewer._temporalPreviewBounces, settings.bounces),
    samplingPattern: settings.samplingPattern, clamping: settings.clamping,
    caustics: viewer.final.caustics, denoiser: {type: 'oidn', model: 'small', weightsBaseUrl: '/oidn/weights/',
      ...(options.timing ? {dynamicTile: false, maxTileSize: 432} : {})}};
  if (options.asset) viewer.selectClip(2);

  const preview = new TemporalPreview(engine);
  if (options.history !== undefined || options.post !== undefined || options.reflectionMotion) {
    const restart = preview.restart;
    preview.restart = function (...args) {
      restart.apply(this, args);
      const temporal = this.temporal;
      temporal.options = temporal.activeOptions = normalizeTemporalOptions({
        mode: 'interactive', historyRadius: options.history ?? temporal.options.historyRadius.max,
        postRadius: options.post ?? 0, stabilizeSparkle: options.sparkle ?? false,
        denoiser: config.denoiser, reflectionMotion: options.reflectionMotion,
      });
    };
  }
  await preview.prepare(config);

  let phase = 'frame', batch;
  const submitSamples = preview.render._submitTemporalSamples;
  preview.render._submitTemporalSamples = function (samples, offset) {
    return submitSamples.call(this, samples, offset + (options.seed ?? 0));
  };
  const canvas = engine.display.canvas;
  const width = 640, height = Math.round(width * canvas.height / canvas.width);
  const bitmap = new OffscreenCanvas(width, height);
  const context = bitmap.getContext('2d');
  let shown;
  const present = Display.prototype.present;
  Display.prototype.present = function (input) {
    const result = present.call(this, input);
    if (result && input?._temporalFrame) {
      if (options.capture !== false) context.drawImage(canvas, 0, 0, width, height);
      shown = input.index;
    }
    return result;
  };
  const temporal = preview.temporal;
  for (const [owner, method, name] of [
    [temporal.window, 'dispatchInteractive', 'window'], [temporal.history, 'capture', 'capture'],
    [temporal, 'publishReady', 'post'],
    ...(temporal.post ? [[temporal.post, 'setDisplayBuffer', 'post']] : []),
  ]) {
    const operation = owner[method];
    owner[method] = function (...args) {
      const prior = phase;
      phase = name;
      try {
        const result = operation.apply(this, args);
        if (result instanceof Promise) return result.finally(() => { phase = prior; });
        phase = prior;
        return result;
      } catch (error) {
        phase = prior;
        throw error;
      }
    };
  }
  if (options.timing && !device.features.has('timestamp-query')) throw Error('Timestamp queries unavailable');
  const queryCount = 512;
  const query = options.timing ? device.createQuerySet({type: 'timestamp', count: queryCount}) : undefined;
  const resolveBuffer = query && device.createBuffer({size: queryCount * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC});
  const read = query && device.createBuffer({size: queryCount * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  const originalPasses = [];
  if (query) for (const key of ['beginComputePass', 'beginRenderPass']) {
    const begin = GPUCommandEncoder.prototype[key];
    originalPasses.push([key, begin]);
    GPUCommandEncoder.prototype[key] = function (descriptor) {
      if (!batch || !['capture', 'window', 'post'].includes(phase) || descriptor?.timestampWrites) return begin.call(this, descriptor);
      const index = batch.length * 2;
      if (index === query.count) throw Error('Timestamp query capacity exceeded');
      batch.push([phase, descriptor?.label || this.label || key]);
      return begin.call(this, {...descriptor, timestampWrites: {
        querySet: query, beginningOfPassWriteIndex: index, endOfPassWriteIndex: index + 1,
      }});
    };
  }
  async function timestamps() {
    if (!batch?.length) return undefined;
    const passes = batch;
    batch = undefined;
    const bytes = passes.length * 16;
    const encoder = device.createCommandEncoder();
    encoder.resolveQuerySet(query, 0, passes.length * 2, resolveBuffer, 0);
    encoder.copyBufferToBuffer(resolveBuffer, 0, read, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ, 0, bytes);
    const values = new BigUint64Array(read.getMappedRange(0, bytes));
    const origin = values.reduce((min, stamp) => stamp && stamp < min ? stamp : min, values[0]);
    const result = passes.map(([phase, label], i) => {
      const start = values[i * 2], end = values[i * 2 + 1];
      if (!start || end < start) throw Error('Invalid GPU timestamp');
      return {phase, label, startMs: Number(start - origin) / 1e6, ms: Number(end - start) / 1e6};
    });
    read.unmap();
    return result;
  }
  const history = preview.temporal.history;
  const bytesPerRow = Math.ceil(history.width / 16) * 256;
  const maskBuffer = options.regions || options.regionIds ? device.createBuffer({size: bytesPerRow * history.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ}) : undefined;
  let regionIds = options.regionIds;
  async function mask(index) {
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({texture: history.id, origin: [0, 0, history.slot(index)]},
      {buffer: maskBuffer, bytesPerRow}, [history.width, history.height]);
    device.queue.submit([encoder.finish()]);
    await maskBuffer.mapAsync(GPUMapMode.READ);
    const ids = new Uint32Array(maskBuffer.getMappedRange());
    function at(x, y) {
      return Math.floor(y * history.height) * (bytesPerRow / 4) + Math.floor(x * history.width) * 4;
    }
    regionIds ??= options.regions.map(points => points.map(([x, y]) => {
      const i = at(x, y);
      return [ids[i], ids[i + 1]];
    }));
    const pixels = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const i = at((x + .5) / width, (y + .5) / height);
      const region = regionIds.findIndex(keys => keys.some(([mesh, material]) => mesh === ids[i] && material === ids[i + 1]));
      pixels[y * width + x] = region + 1;
    }
    maskBuffer.unmap();
    return pixels.toBase64();
  }
  const moving = options.moving ?? 32;
  const warmup = options.warmup ?? 12;
  window.motionProbe = {
    async frame(index) {
      const i = Math.max(0, Math.min(index, moving - 1));
      const dragRate = options.motion === 'slow' ? .085 : options.motion === 'fast' ? .34 : .18;
      const angle = (options.angleOffset ?? 0) + (options.motion === 'static' ? 0 : options.motion === 'auto'
        ? .007 * (moving - 1 - i) : (options.dragScale ?? .12) * (1 - Math.cos(i * dragRate)));
      if (movesCamera) {
        camera.position.copy(home).applyAxisAngle(axis, angle).add(target);
        camera.lookAt(target);
        camera.updateMatrixWorld(true);
      }
      if (options.asset) viewer.setAnimation({time: i / 30, playing: false});
      viewer.sync.update();
      viewer.viewSync.update();
      engine.update();
      if (!useViewer.getState().paused) throw Error('Viewer playback resumed during the fixed path');
      shown = undefined;
      if (query) batch = [];
      const start = performance.now();
      if (!await preview.step(config) || shown === undefined) throw Error('Temporal preview failed to present frame ' + index);
      if (!useViewer.getState().paused) throw Error('Viewer playback resumed during the temporal step');
      const stepMs = performance.now() - start;
      const gpu = await timestamps();
      let hdr;
      if (options.hdr) {
        const {data} = await preview.render.readPixels('hdr');
        const hash = await crypto.subtle.digest('SHA-256', data);
        hdr = [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, '0')).join('');
      }
      let png;
      if (options.capture !== false && index >= 0) {
        const blob = await bitmap.convertToBlob({type: 'image/png'});
        const buffer = new Uint8Array(await blob.arrayBuffer());
        png = buffer.toBase64();
      }
      const regions = maskBuffer && index >= 0 ? await mask(preview.temporal.frames - 1) : undefined;
      return {index, angle, shown, hdr, stepMs, gpu, png, regions, regionIds, bytes: preview.temporal.plan.bytes, epoch: preview.temporal.epoch,
        size: [preview.render.width, preview.render.height], errors};
    },
    dispose() {
      viewer.controls.update = controlsUpdate;
      Display.prototype.present = present;
      for (const [key, begin] of originalPasses) GPUCommandEncoder.prototype[key] = begin;
      query?.destroy();
      resolveBuffer?.destroy();
      read?.destroy();
      maskBuffer?.destroy();
      preview.dispose();
    },
  };
  return {adapter: engine.info.adapterName, canvas: [canvas.width, canvas.height], home: home.toArray(),
    target: target.toArray(), config, warmup, settings};
}

const hash = options.hash ?? 'model=research-bathroom&envId=model&groundShadow=false&displayUpscale=true&maxSamples=16&resolutionScale=0.5&previewMaxResolutionScale=0.5';
const preset = new URLSearchParams(hash).get('model');
const chrome = await launchChrome();
try {
  const trials = Object.entries(options.trials ?? {'': {}});
  for (const [name, trial] of trials) {
    const directory = resolve(out, name);
    const manifest = resolve(directory, 'frames.json');
    if (existsSync(manifest)) continue;
    mkdirSync(directory, {recursive: true});
    const config = {...options, ...trial};
    delete config.trials;
    const page = await chrome.page('about:blank');
    const {tab} = page;
    await tab.call('Page.addScriptToEvaluateOnNewDocument', {source: `
      window.motionProbeErrors = [];
      window.addEventListener('error', e => window.motionProbeErrors.push(String(e.message)));
      window.addEventListener('unhandledrejection', e => window.motionProbeErrors.push(String(e.reason)));
    `});
    await tab.call('Emulation.setDeviceMetricsOverride', {width: 1280, height: 800, deviceScaleFactor: 2, mobile: false});
    await tab.call('Page.navigate', {url: origin + '/#' + hash + '&temporalPreview=false'});
    async function ready(fresh = false) {
      for (let i = 0; i < 240; i++) {
        await delay(250);
        const result = await tab.evaluate(`(async () => {
          try {
            const s = (await import('/src/store.ts')).useViewer.getState();
            return !s.loading && !s.envLoading && s.stats.samples >= 8 &&
              (${fresh} ? !!s.animation : (!${preset?.startsWith('research-')} || s.model?.presetId === ${JSON.stringify(preset)}))
              ? s.backend.name : null;
          } catch { return null; }
        })()`);
        if (result === 'WebGPU') return;
        if (result) throw Error('Unexpected backend: ' + result);
      }
      const state = await tab.evaluate(`(async () => {
        const errors = window.motionProbeErrors;
        try {
          const {useViewer} = await import('/src/store.ts');
          const {stats, loading, backend} = useViewer.getState();
          return {stats, loading, backend, errors};
        } catch (error) { return {import: String(error), errors}; }
      })()`);
      throw Error('Viewer scene did not converge: ' + JSON.stringify(state));
    }
    await ready();
    if (options.asset) {
      const bytes = readFileSync(options.asset).toString('base64');
      await tab.evaluate(`(async () => {
        const {getEngine} = await import('/src/engine/ViewerEngine.ts');
        const file = new File([Uint8Array.fromBase64(${JSON.stringify(bytes)})], 'Fox.glb');
        await getEngine().loadFiles([{path: file.name, file}]);
      })()`);
      await ready(true);
    }
    try {
      const info = await tab.evaluate(`(${setup})(${JSON.stringify(repo)},${JSON.stringify(config)})`);
      const frames = [];
      for (let index = -info.warmup; index < Math.min(config.limit ?? Infinity, (config.moving ?? 32) + (config.tail ?? 5)); index++) {
        const {png, regions, ...frame} = await tab.evaluate('window.motionProbe.frame(' + index + ')');
        if (frame.errors.length) throw Error(frame.errors.join('\n'));
        if (index < 0) continue;
        if (png) writeFileSync(resolve(directory, String(index).padStart(3, '0') + '.png'), Buffer.from(png, 'base64'));
        if (regions) writeFileSync(resolve(directory, String(index).padStart(3, '0') + '.mask'), Buffer.from(regions, 'base64'));
        frames.push(frame);
      }
      await tab.evaluate('window.motionProbe.dispose()');
      writeFileSync(manifest, JSON.stringify({options: config, info, frames}, null, 2) + '\n');
      console.log(JSON.stringify({out: directory, frames: frames.length, size: frames[0]?.size,
        bytes: frames[0]?.bytes, adapter: info.adapter}));
    } finally {
      await page.close();
    }
  }
} finally {
  await chrome.close();
}
