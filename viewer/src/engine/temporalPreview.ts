import { Render, createEasuPass, type Engine } from '@meimu/mutracer';
import { TemporalDenoiser } from '@meimu/mutracer/temporal';

const WEIGHTS = 'https://media.githubusercontent.com/media/RenderKit/oidn-weights/8dbb37d77409ddc85afe581898600b2d6e175358/rtvtdu_col_dsalb_nrm_rgh_z_mvzb_i8.tza';
import type { GpuFrameStage } from './frameGpuTimer';
import {oidn3Resolution, sameExtent, type Extent} from './oidn3Resolution';

export interface TemporalPreviewConfig {
  /** Render scale relative to the display canvas; fixed for each history. */
  resolutionScale: number;
  /** OIDN output scale relative to the viewport. */
  outputScale: number;
  /** Complete samples rendered per interactive frame. */
  samples: number;
  bounces: number;
  samplingPattern: Render['samplingPattern'];
  clamping: number;
  caustics: Render['caustics'];
  radianceCache: boolean;
}

const COMPILE_RECHECK_MS = 500;

/**
 * idle: no history. preparing: allocating and compiling a history. ready: a
 * history can render the next frame. running: a frame is rendering; scene
 * commits must wait until it finishes. failed: the last history failed; a
 * different shot or stop() allows a new one.
 */
export type TemporalPreviewState = 'idle' | 'preparing' | 'ready' | 'running' | 'failed';

/** History is sized by the canvas, tracing scale and reconstruction extent. */
interface HistoryShot {
  width: number;
  height: number;
  resolutionScale: number;
  output: Extent;
}

function sameShot(a: HistoryShot, b: HistoryShot) {
  return a.width === b.width && a.height === b.height && a.resolutionScale === b.resolutionScale && sameExtent(a.output, b.output);
}

/**
 * Interactive-mode temporal denoising for camera and scene motion. Each step
 * converges a fixed-resolution render, pushes it into a past-only history and
 * presents the zero-latency result.
 */
export class TemporalPreview {
  private readonly render: Render;
  private readonly easu = createEasuPass({albedoDetail: false});
  private readonly removeEasu: () => void;
  private upscaling = false;
  private temporal?: TemporalDenoiser<'oidn'>;
  /** The live history's shot; undefined once it is reset. */
  private shot?: HistoryShot;
  private frame = 0;
  private current: TemporalPreviewState = 'idle';
  /** The shot whose history failed; the same shot is not prepared again. */
  private failedShot?: HistoryShot;
  private cutPending = false;
  /** Scene revision and settings whose shaders were last found compiled, and when. */
  private compiled = '';
  private compiledAt = 0;
  private disposed = false;

  constructor(private readonly engine: Engine, private readonly onPresented?: () => void) {
    this.render = new Render(engine, {resolutionScale: .5, maxSamples: 1, bounces: 2, bevel: false,
      dispersionWavelengths: 1, directLightCandidates: 2});
    this.removeEasu = engine.display.addPostProcess(this.easu, {outputSize: (_, display) => display,
      _appliesTo: render => render === this.render && this.upscaling});
  }

  get size() { return {width: this.render.width, height: this.render.height}; }
  get outputSize() { return this.shot?.output; }
  get state(): TemporalPreviewState { return this.current; }
  get directPresentationRender() { return this.render; }

  /**
   * Starts compiling and loading the history for this size, and
   * returns that preparation. A history for another shot that is still
   * preparing or running is reset; call again once it settles. After a
   * failure, only a different shot starts a new history.
   */
  prepare(config: TemporalPreviewConfig): Promise<void> | undefined {
    if (this.disposed) return;
    const {width, height} = this.engine.display.canvas;
    const dimensions = oidn3Resolution({width, height}, config.resolutionScale, config.outputScale);
    if (!dimensions) throw new RangeError('Unsupported temporal preview dimensions');
    const shot: HistoryShot = {width, height, resolutionScale: config.resolutionScale, output: dimensions.output};
    if (this.shot && sameShot(shot, this.shot)) return;
    if (this.failedShot) {
      // Switching cache paths can recover from a failed trace pipeline.
      if (sameShot(shot, this.failedShot) && config.radianceCache === this.render.radianceCache) return;
      this.failedShot = undefined;
    }
    if (this.current === 'running' || this.current === 'preparing') {
      this.reset();
      return;
    }
    if (!this.temporal) {
      // The viewer signals scene and camera cuts explicitly. Keep OIDN history
      // through edits, including each step of a light or mesh emission fade.
      this.temporal = new TemporalDenoiser(this.engine, {type: 'oidn', historyInvalidation: 'manual', model: async device => {
        const {loadTemporalDenoiser} = await import('./oidn3Runtime');
        return loadTemporalDenoiser(WEIGHTS, {device, priority: 'throughput'});
      }});
      this.temporal.attach(this.render);
    } else this.temporal.reset();
    this.shot = shot;
    this.compiled = '';
    this.render.resolutionScale = config.resolutionScale;
    this.render.maxSamples = config.samples;
    // Match the first step so preparation compiles the shaders it uses.
    this.apply(config);
    this.cutPending = false;
    this.current = 'preparing';
    return this.temporal.prepare(this.render, {upscale: shot.output}).catch((error: unknown) => {
      if (this.shot === shot) {
        this.fail(shot);
        throw error;
      }
    }).finally(() => this.settle(shot));
  }

  /**
   * Converges, denoises and presents one frame of the committed scene.
   * Resolves true once the frame is on the canvas.
   */
  async step(config: TemporalPreviewConfig, stage?: (stage: GpuFrameStage) => void,
    canPresent?: () => boolean, onComplete?: () => Promise<void>): Promise<boolean> {
    if (this.current !== 'ready' || this.disposed || !this.temporal) return false;
    const temporal = this.temporal;
    this.apply(config);
    if (this.cutPending) {
      temporal.reset();
      this.cutPending = false;
    }
    this.current = 'running';
    const shot = this.shot;
    try {
      const render = this.render;
      // Independent sequences let the history average noise across frames.
      await render._submitTemporalSamples(config.samples, this.frame++ * config.samples);
      let shown = false;
      if (this.live(shot) && !this.cutPending && canPresent?.() !== false) {
        stage?.('temporal');
        stage?.('denoise');
        const frame = await temporal.denoise(render, {upscale: shot!.output});
        if (!this.cutPending && this.live(shot) && canPresent?.() !== false) {
          stage?.('present');
          this.upscaling = !sameExtent(shot!, shot!.output);
          try {
            if (this.engine.display.present(frame)) {
              shown = true;
              this.onPresented?.();
            }
          } finally { this.upscaling = false; }
        }
      }
      // Bound GPU work even for a discarded frame.
      const device = this.engine.device;
      if (device && !this.disposed) await this.engine._awaitDevice(device.queue.onSubmittedWorkDone());
      if (shown && onComplete) await onComplete();
      return shown;
    } catch (error) {
      // Disposal or a new history cancels the frame; a cut only restarts the
      // history at the next frame, so errors during it still surface.
      if (!this.live(shot)) return false;
      this.fail(shot!);
      throw error;
    } finally {
      this.settle(shot);
    }
  }

  /** Whether work started for `shot` still belongs to the live history. */
  private live(shot: HistoryShot | undefined) { return !this.disposed && !!shot && this.shot === shot; }

  /** Ends the history of `shot` after an error; settle() then releases it. */
  private fail(shot: HistoryShot) {
    this.failedShot = shot;
    this.shot = undefined;
  }

  /** Ends a preparation or frame started for `shot`. */
  private settle(shot: HistoryShot | undefined) {
    this.current = 'ready';
    if (!this.live(shot)) this.reset();
  }

  /**
   * Compiles the shaders for a newly committed scene or changed settings while
   * idle, so the next motion does not wait for them.
   */
  compile(config: TemporalPreviewConfig, now = performance.now()) {
    if (this.current !== 'ready' || this.disposed || !this.temporal) return;
    const key = this.compileKey(config);
    // Material-graph upgrades replace shader variants without a scene change.
    if (key === this.compiled && now - this.compiledAt < COMPILE_RECHECK_MS) return;
    this.apply(config);
    const state = this.render._compileSampling();
    // A render that cannot compile yet is retried on the next tick, not recorded as compiled.
    if (state === 'unavailable') return;
    this.compiledAt = now;
    this.compiled = state === 'ready' ? key : '';
  }

  /** Starts a new history at a known camera or scene jump, keeping prepared resources. */
  cut() { this.cutPending = true; }

  /** Discards the history; the next step starts a new one. */
  reset() {
    this.shot = undefined;
    if (this.current === 'running' || this.current === 'preparing') return;
    this.temporal?.dispose(); this.temporal = undefined;
    this.current = this.failedShot ? 'failed' : 'idle';
    this.cutPending = false;
  }

  /** Discards the history and any failure: temporal preview was turned off. */
  stop() {
    this.failedShot = undefined;
    this.reset();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.reset();
    this.removeEasu();
    this.easu.dispose();
    this.render.dispose();
  }

  private apply(config: TemporalPreviewConfig) {
    const render = this.render;
    render.radianceCache = config.radianceCache;
    render.bounces = config.bounces;
    render.samplingPattern = config.samplingPattern;
    render.clamping = config.clamping;
    render.caustics = config.caustics;
  }

  private compileKey(config: TemporalPreviewConfig) {
    return JSON.stringify([this.engine._inputs.scene, config.bounces, config.samplingPattern, config.caustics, config.radianceCache]);
  }

}
