import { Render, type Engine } from '@meimu/mutracer';
import { TemporalDenoiser, type TemporalSpatialDenoiser } from '@meimu/mutracer/temporal';

export interface TemporalPreviewConfig {
  /** Render scale relative to the display canvas; fixed for each history. */
  resolutionScale: number;
  /** Complete samples rendered per interactive frame. */
  samples: number;
  bounces: number;
  samplingPattern: Render['samplingPattern'];
  clamping: number;
  caustics: Render['caustics'];
  denoiser: TemporalSpatialDenoiser;
}

/**
 * Interactive-mode temporal denoising for camera and scene motion. Each step
 * converges a fixed-resolution render, pushes it into a past-only history and
 * presents the zero-latency result.
 */
export class TemporalPreview {
  private readonly render: Render;
  private temporal?: TemporalDenoiser;
  private detach?: () => void;
  /** Identifies the canvas size, scale and spatial denoiser of the current history. */
  private shot = '';
  private frame = 0;
  private running = false;
  private disposed = false;

  constructor(private readonly engine: Engine) {
    this.render = new Render(engine, {resolutionScale: .5, maxSamples: 1, bounces: 2, bevel: false,
      dispersionWavelengths: 1, directLightCandidates: 2});
  }

  /** Whether a frame is rendering. Scene commits must wait until it finishes. */
  get busy() { return this.running; }

  /**
   * Converges, denoises and presents one frame of the committed scene.
   * Resolves true once the frame is on the canvas.
   */
  async step(config: TemporalPreviewConfig): Promise<boolean> {
    if (this.running || this.disposed) return false;
    this.running = true;
    try {
      const render = this.render;
      const {width, height} = this.engine.display.canvas;
      const shot = JSON.stringify([width, height, config.resolutionScale, config.denoiser]);
      if (shot !== this.shot) this.restart(config.denoiser, shot);
      render.resolutionScale = config.resolutionScale;
      render.maxSamples = config.samples;
      render.bounces = config.bounces;
      render.samplingPattern = config.samplingPattern;
      render.clamping = config.clamping;
      render.caustics = config.caustics;
      // Independent sequences let the history average noise across frames.
      await render.converge({samples: config.samples, sampleSequenceOffset: this.frame++ * config.samples});
      if (this.disposed) return false;
      const temporal = this.temporal!;
      await temporal.push(render);
      let shown = false;
      for await (const frame of temporal.drain()) {
        if (this.disposed) break;
        shown = !!this.engine.display.present(frame) || shown;
      }
      return shown;
    } finally {
      this.running = false;
      if (this.disposed) this.reset();
    }
  }

  /** Discards the history; the next step starts a new one. */
  reset() {
    this.detach?.(); this.detach = undefined;
    this.temporal?.dispose(); this.temporal = undefined;
    this.shot = '';
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    // A running step releases the history when it settles.
    if (!this.running) this.reset();
    this.render.dispose();
  }

  private restart(denoiser: TemporalSpatialDenoiser, shot: string) {
    this.reset();
    this.temporal = new TemporalDenoiser(this.engine, {mode: 'interactive', denoiser});
    this.detach = this.temporal.attach(this.render);
    this.shot = shot;
  }
}
