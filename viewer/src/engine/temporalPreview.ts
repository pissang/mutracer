import { Render, type Engine } from '@meimu/mutracer';
import { TemporalDenoiser, type TemporalSpatialDenoiser } from '@meimu/mutracer/temporal';
import type { GpuFrameStage } from './frameGpuTimer';

export interface TemporalPreviewConfig {
  /** Render scale relative to the display canvas; fixed for each history. */
  resolutionScale: number;
  /** Complete samples rendered per interactive frame. */
  samples: number;
  bounces: number;
  samplingPattern: Render['samplingPattern'];
  clamping: number;
  caustics: Render['caustics'];
  radianceCache: boolean;
  denoiser: TemporalSpatialDenoiser;
  taa?: boolean;
}

const COMPILE_RECHECK_MS = 500;

/**
 * Interactive-mode temporal denoising for camera and scene motion. Each step
 * converges a fixed-resolution render, pushes it into a past-only history and
 * presents the zero-latency result.
 */
export class TemporalPreview {
  private readonly render: Render;
  private temporal?: TemporalDenoiser;
  /** Identifies the canvas size, scale and spatial denoiser of the current history and whether it uses the cache. */
  private shot = '';
  private frame = 0;
  private running = false;
  private cutPending = false;
  private preparation?: Promise<void>;
  /** Scene revision and settings whose shaders were last found compiled, and when. */
  private compiled = '';
  private compiledAt = 0;
  private disposed = false;

  constructor(private readonly engine: Engine, private readonly onPresented?: () => void) {
    this.render = new Render(engine, {resolutionScale: .5, maxSamples: 1, bounces: 2, bevel: false,
      dispersionWavelengths: 1, directLightCandidates: 2});
  }

  /** Whether a frame is rendering. Scene commits must wait until it finishes. */
  get busy() { return this.running; }

  get preparing() { return !!this.preparation; }

  /** Starts compiling and loading the history for this size and filter. */
  prepare(config: TemporalPreviewConfig): Promise<void> | undefined {
    const {width, height} = this.engine.display.canvas;
    const shot = JSON.stringify([width, height, config.resolutionScale, config.denoiser, config.radianceCache, config.taa]);
    if (shot === this.shot || this.disposed) return;
    if (this.running || this.preparation) {
      this.reset();
      return;
    }
    this.restart(config, shot);
    this.render.resolutionScale = config.resolutionScale;
    this.render.maxSamples = config.samples;
    this.render.radianceCache = config.radianceCache;
    // Match the first step so preparation compiles the shaders it uses.
    this.apply(config);
    this.cutPending = false;
    this.preparation = this.temporal!._prepareInteractive(this.render, {
      _stationaryHistoryWeight: 16, _movingHistoryWeight: 16, _validateMovingHistoryNeighborhood: true,
      _fillEdges: true, _carryMixedHistory: true, _guideHistory: {stationary: 16, moving: 4},
    }).catch((error: unknown) => {
      if (this.shot === shot) {
        this.shot = '';
        throw error;
      }
    }).finally(() => {
      this.preparation = undefined;
      if (!this.shot) this.reset();
    });
    return this.preparation;
  }

  /**
   * Converges, denoises and presents one frame of the committed scene.
   * Resolves true once the frame is on the canvas.
   */
  async step(config: TemporalPreviewConfig, stage?: (stage: GpuFrameStage) => void,
    canPresent?: () => boolean, onComplete?: () => Promise<void>): Promise<boolean> {
    if (this.running || this.preparation || this.disposed || !this.temporal) return false;
    const temporal = this.temporal;
    this.apply(config);
    if (this.cutPending) {
      temporal.cut();
      this.cutPending = false;
    }
    this.running = true;
    const shot = this.shot;
    try {
      const render = this.render;
      // Independent sequences let the history average noise across frames.
      await render._submitTemporalSamples(config.samples, this.frame++ * config.samples);
      let shown = false;
      if (this.current(shot) && !this.cutPending) {
        stage?.('temporal');
        if (stage) temporal._onSpatialStage = stage;
        await temporal.push(render);
        for await (const frame of temporal.drain()) {
          if (this.disposed) break;
          if (this.cutPending || !this.current(shot) || canPresent?.() === false) continue;
          stage?.('present');
          if (this.engine.display.present(frame)) {
            shown = true;
            this.onPresented?.();
          }
        }
      }
      // Bound GPU work even for a discarded frame or a history without OIDN.
      const device = this.engine.device;
      if (device && !this.disposed) await this.engine._awaitDevice(device.queue.onSubmittedWorkDone());
      if (shown && onComplete) await onComplete();
      return shown;
    } catch (error) {
      // Disposal or a new history cancels the frame; a cut only restarts the
      // history at the next frame, so errors during it still surface.
      if (!this.current(shot)) return false;
      throw error;
    } finally {
      if (stage) temporal._onSpatialStage = undefined;
      this.running = false;
      if (!this.current(shot)) this.reset();
    }
  }

  /** Whether a frame started for `shot` still belongs to the live history. */
  private current(shot: string) { return !this.disposed && !!shot && this.shot === shot; }

  /**
   * Compiles the shaders for a newly committed scene or changed settings while
   * idle, so the next motion does not wait for them.
   */
  compile(config: TemporalPreviewConfig, now = performance.now()) {
    if (this.running || this.preparation || this.disposed || !this.temporal) return;
    const key = this.compileKey(config);
    // Material-graph upgrades replace shader variants without a scene change.
    if (key === this.compiled && now - this.compiledAt < COMPILE_RECHECK_MS) return;
    this.apply(config);
    this.compiledAt = now;
    this.compiled = this.render._compileSampling() ? '' : key;
  }

  /** Starts a new history at a known camera or scene jump, keeping prepared resources. */
  cut() { this.cutPending = true; }

  /** Discards the history; the next step starts a new one. */
  reset() {
    this.shot = '';
    if (this.running || this.preparation) return;
    this.temporal?.dispose(); this.temporal = undefined;
    this.cutPending = false;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.reset();
    this.render.dispose();
  }

  private apply(config: TemporalPreviewConfig) {
    const render = this.render;
    // A bounce change starts a new history.
    if (render.bounces !== config.bounces) this.cutPending = true;
    render.bounces = config.bounces;
    render.samplingPattern = config.samplingPattern;
    render.clamping = config.clamping;
    render.caustics = config.caustics;
  }

  private compileKey(config: TemporalPreviewConfig) {
    return JSON.stringify([this.engine._inputs.scene, config.bounces, config.samplingPattern, config.caustics]);
  }

  private restart({denoiser, taa}: TemporalPreviewConfig, shot: string) {
    this.reset();
    this.temporal = new TemporalDenoiser(this.engine, {
      mode: 'interactive', historyRadius: 5, postRadius: 0, stabilizeSparkle: false, denoiser, taa,
    });
    this.temporal.attach(this.render);
    this.shot = shot;
    this.compiled = '';
  }
}
