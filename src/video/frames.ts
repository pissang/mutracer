import table from './profiles.js';
import type {Scene, PerspectiveCamera, OrthographicCamera} from 'three';
import {Box3, Vector3} from 'three';
import Engine from '../Engine.js';
import Render, {type RenderSettings} from '../Render.js';
import type {DisplaySettings} from '../Display.js';
import {THREESync} from '../three.js';
import {applyLens,createMaterialXBinding} from '../util/shot.js';
import {TemporalDenoiser, type TemporalPlan} from '../temporal.js';
import {sequencePNGs} from './sequence.js';

type Camera = PerspectiveCamera | OrthographicCamera;
export interface VideoProgress {
  event: 'plan'|'submitted'|'frame'|'encoded'|'warning';
  message?: string;
  frame?: number;
  total: number;
  completed: number;
  plan?: TemporalPlan;
}
export interface VideoOptions {
  /** Caller-owned scene. Required. */
  scene: Scene;
  /** Caller-owned camera. Required. */
  camera: Camera;
  /** Duration in seconds. Required. */
  duration: number;
  /** Absolute pose at t seconds. Default static. */
  frame?: (pose: {t: number; frame: number; scene: Scene; camera: Camera}) => void | Promise<void>;
  /** Integer frames per second from 1 to 240. Default 24. */
  fps?: number;
  /** Output pixels. Default [1280,720]. */
  size?: readonly [number,number];
  /** Experimental video profile. Default balanced. */
  preset?: string;
  /** Samples per pixel from 1 to 16384. Default from preset. */
  spp?: number;
  /** OIDN 3 reconstruction factor, 1–3. Default 1. */
  upscale?: number;
  /** History settings. Default continuous history. */
  temporal?: {
    /** Frame numbers or times in seconds. Default empty. */
    cuts?: readonly (number|{time:number})[];
    /** Initial OIDN 3 iterations. Default 8. */
    warmupFrames?: number;
    /** Bidirectional strength from 0 to 1. Default 0.5 adds up to four frames per side when tracking reflections. */
    strength?: number;
    /** Bidirectional reflection tracking. Default auto. */
    reflectionMotion?: boolean|'auto';
    /** GPU budget for bidirectional filtering in bytes. Default full window. */
    memoryBudget?: number;
  };
  /** Overrides video defaults of six bounces and automatic light candidates. */
  render?: Pick<RenderSettings,'bounces'|'directLightCandidates'|'clamping'|'samplingPattern'|'caustics'>;
  /** Display controls. Default AgX with exposure 1. */
  display?: Pick<DisplaySettings,'toneMapping'|'toneMappingExposure'|'agxContrast'>;
  /** Directory of Large spatial weights. Default oidn-weights CDN. */
  weightsBaseUrl?: string | URL;
  /** OIDN 3 model URL. Default pinned RenderKit Temporal weights. */
  temporalWeightsUrl?: string | URL;
  /** Optional host device. Default shared WebGPU device. */
  device?: GPUDevice;
  /** Optional cancellation. Default none. */
  signal?: AbortSignal;
  /** Progress notification. Default none. */
  onProgress?: (event: VideoProgress) => void;
}

/** @internal */
export function videoSettings(options: VideoOptions) {
  options.signal?.throwIfAborted();
  const {duration, fps = 24, size = [1280,720], preset = table.default, temporal = {}, upscale = 1} = options;
  if (!Object.hasOwn(table.profiles,preset)) throw new Error(`Unknown video preset: ${preset}`);
  const profile = table.profiles[preset as keyof typeof table.profiles];
  const spp = options.spp ?? profile.spp;
  const preview = profile.denoise === 'oidn3Temporal';
  const count = Math.ceil(duration * fps);
  if (!Number.isInteger(fps) || fps < 1 || fps > 240 || !Number.isFinite(duration) || count < 1 || count > 100000)
    throw new RangeError('Use 1–240 fps and 1–100000 frames.');
  if (size.length !== 2 || size.some(n => !Number.isInteger(n) || n < 1 || n > 8192) || size[0]*size[1] > 16777216)
    throw new RangeError('Use integer edges from 1 to 8192 and at most 16777216 pixels.');
  if (!Number.isInteger(spp) || spp < 1 || spp > 16384) throw new RangeError('Use 1–16384 samples per pixel.');
  if (!(upscale >= 1 && upscale <= 3) || !preview && (upscale > 1 || temporal.warmupFrames !== undefined))
    throw new RangeError('Use upscale 1–3 and warmupFrames only with OIDN 3 Temporal.');
  if (temporal.warmupFrames !== undefined && (!Number.isInteger(temporal.warmupFrames) || temporal.warmupFrames < 0 || temporal.warmupFrames > 64))
    throw new RangeError('Use 0–64 warmupFrames.');
  const cuts = new Set<number>();
  for (const cut of temporal.cuts ?? []) {
    const index = typeof cut === 'number' ? cut : Math.ceil(cut.time * fps);
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new RangeError('Use a cut inside the shot.');
    cuts.add(index);
  }
  return {fps,size,count,spp,preview,cuts,upscale};
}

/** Produce one owned PNG per frame. Await consumption to apply backpressure. */
export function renderFrames(options: VideoOptions): AsyncGenerator<Blob> {
  return generateFrames(options, videoSettings(options));
}

/** @internal */
export async function* generateFrames(options: VideoOptions, settings: ReturnType<typeof videoSettings>): AsyncGenerator<Blob> {
  const {fps,size:[width,height],count,spp,preview,cuts,upscale} = settings;
  const {scene,camera,temporal = {},weightsBaseUrl,onProgress} = options;
  const loss = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal,loss.signal]) : loss.signal;
  signal.throwIfAborted();
  const engine = new Engine({device:options.device});
  engine.on('devicelost', ({reason}) => loss.abort(new Error(`Video device lost: ${reason}`)));
  const perspective = 'aspect' in camera ? camera : undefined;
  const aspect = perspective?.aspect;
  const projection = camera.projectionMatrix.clone(), inverse = camera.projectionMatrixInverse.clone();
  let render: Render | undefined, sync: THREESync | undefined;
  let filter: TemporalDenoiser<'oidn'> | TemporalDenoiser<'builtin'> | undefined;
  try {
    if (preview && (options.render?.caustics?.lightTracing || options.render?.caustics?.photonMapping)) {
      onProgress?.({event:'warning',message:'Check moving caustics against a bidirectional export.',total:count,completed:0});
    }
    await engine.init();
    signal.throwIfAborted();
    if (Math.max(width,height) > engine.device!.limits.maxTextureDimension2D) throw new Error('Video exceeds GPU texture limits.');
    engine.display.setSize(width,height);
    Object.assign(engine.display,options.display);
    const applyMaterial = createMaterialXBinding();
    const adapter = sync = new THREESync(engine,{scene,camera,onMeshConverted(mesh,object,group) {
      const material = Array.isArray(object.material) ? object.material[group.materialIndex ?? 0] : object.material;
      applyMaterial(mesh,material);
    }});
    const target = render = new Render(engine,{bounces:6,directLightCandidates:'auto',...options.render,
      maxSamples:spp,width:Math.ceil(width/upscale),height:Math.ceil(height/upscale)});
    filter = preview ? new TemporalDenoiser(engine,{type:'oidn',model:async device => {
      const {loadTemporalDenoiser} = await import('oidn-webgpu');
      const weights = options.temporalWeightsUrl ?? 'https://media.githubusercontent.com/media/RenderKit/oidn-weights/8dbb37d77409ddc85afe581898600b2d6e175358/rtvtdu_col_dsalb_nrm_rgh_z_mvzb_i8.tza';
      const response = await fetch(weights,{signal});
      if (!response.ok) throw new Error(`Cannot load OIDN 3 weights at ${weights}: ${response.status}`);
      return loadTemporalDenoiser(await response.arrayBuffer(),{device,priority:'throughput'});
    }}) : new TemporalDenoiser(engine,{type:'builtin',strength:temporal.strength,
      reflectionMotion:temporal.reflectionMotion,memoryBudget:temporal.memoryBudget,
      spatial:{type:'oidn',model:'cleanAuxLarge',weightsBaseUrl,signal}});
    const pose = async (frame: number) => {
      await options.frame?.({scene,camera,frame,t:frame/fps});
      signal.throwIfAborted();
      if (perspective) perspective.aspect = width/height;
      camera.updateProjectionMatrix();
      adapter.update();
      applyLens({Box3,Vector3},engine.camera!,camera,scene);
      engine.update();
    };
    // Auto reflection capture inspects the first committed scene at begin().
    if (!preview) await pose(0);
    const sequence = filter.type === 'oidn'
      ? filter.begin(target,{signal,warmupFrames:temporal.warmupFrames,upscale:upscale === 1 ? 1 : {width,height}})
      : filter.begin(target,{signal,frameCount:count});
    if (preview) await sequence.prepare();
    let completed = 0;
    const frames = sequencePNGs(target,sequence,count,signal,async frame => {
      if (frame && cuts.has(frame)) sequence.reset();
      if (frame || preview) await pose(frame);
      await target.converge({samples:spp,signal});
      onProgress?.({event:'submitted',frame,completed,total:count});
    },(_,plan) => onProgress?.({event:'plan',plan,completed,total:count}));
    for await (const blob of frames) {
      signal.throwIfAborted();
      onProgress?.({event:'frame',frame:completed,completed:++completed,total:count});
      signal.throwIfAborted();
      yield blob;
    }
    signal.throwIfAborted();
  } finally {
    if (perspective) perspective.aspect = aspect!;
    camera.projectionMatrix.copy(projection);
    camera.projectionMatrixInverse.copy(inverse);
    filter?.dispose();
    render?.dispose();
    sync?.dispose();
    engine.dispose();
  }
}
