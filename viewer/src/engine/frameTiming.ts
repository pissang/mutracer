import type { Display, Render } from '@meimu/mutracer';
import { FrameGpuTimer, type GpuFrameStage, type GpuFrameTiming } from './frameGpuTimer';

export type FrameSource = 'preview' | 'final' | 'temporal' | 'native';

export interface ViewerFrame {
  source: FrameSource;
  intervalMs?: number;
}

export interface ViewerFrameTiming {
  source?: FrameSource;
  gpu?: GpuFrameTiming;
  traceSampleMs?: number;
}

interface Presentation {
  source: Exclude<FrameSource, 'native'>;
  time: number;
  render?: Render;
}

export class FrameTiming {
  readonly listeners = new Set<(frame: ViewerFrame) => void>();
  private previous?: Presentation;
  private shown?: Presentation;
  private pending?: Presentation;
  private mode?: 'progressive' | 'temporal';
  private temporalRender?: Render;
  private progressiveGpu = true;
  temporalGpu?: Promise<GpuFrameTiming | undefined>;
  temporalIntervalMs?: number;
  private device?: GPUDevice;
  private timer?: FrameGpuTimer;
  private gpu?: GpuFrameTiming;
  private generation = 0;
  private nextFrameId = 0;
  private readFrameId = 0;

  constructor(private readonly display: Display, private readonly preview: Render, private readonly final: Render) {
    display._onPresent = this.present;
  }

  setDevice(device: GPUDevice | undefined) {
    if (device === this.device) return;
    this.device = device;
    this.timer?.dispose();
    this.timer = device?.features.has('timestamp-query') ? new FrameGpuTimer(device) : undefined;
    this.clearGpu();
  }

  beginProgressive(gpu = true) {
    this.begin('progressive');
    this.progressiveGpu = gpu;
    if (gpu) this.timer?.start();
    else this.timer?.discard();
  }

  endProgressive(idle: boolean) {
    if (this.pending) {
      this.publish(this.pending);
      this.pending = undefined;
      if (this.progressiveGpu && !idle) this.timer?.start();
    }
    if (idle) this.suspend();
  }

  beginTemporal(render?: Render) {
    this.begin('temporal');
    this.temporalRender = render;
    this.temporalGpu = undefined;
    this.temporalIntervalMs = undefined;
    // A cut can discard a job before presentation.
    this.timer?.discard();
    this.timer?.start();
    return this.timer ? this.stage : undefined;
  }

  suspend() {
    this.mode = undefined;
    this.temporalRender = undefined;
    this.previous = this.pending = undefined;
    this.timer?.discard();
  }

  get timing(): ViewerFrameTiming {
    return {source: this.shown?.source, gpu: this.gpu, traceSampleMs: this.shown?.render?._output?.getRealtimeSampleTime?.()};
  }

  dispose() {
    if (this.display._onPresent === this.present) this.display._onPresent = undefined;
    this.setDevice(undefined);
    this.listeners.clear();
  }

  private begin(mode: 'progressive' | 'temporal') {
    if (mode === this.mode) return;
    this.suspend();
    this.mode = mode;
  }

  private stage = (stage: GpuFrameStage) => { this.timer?.stage(stage); };

  private present: NonNullable<Display['_onPresent']> = render => {
    if (this.mode === 'temporal' && ('_temporalFrame' in render || render === this.temporalRender)) {
      this.publish({source: 'temporal', time: performance.now()});
    } else if (this.mode === 'progressive' && (render === this.preview || render === this.final)) {
      // The progressive loop can present twice in a single tick. Use its last
      // successful submission, which supplies the canvas image for that tick.
      this.pending = {source: render === this.preview ? 'preview' : 'final', time: performance.now(), render};
    }
  };

  private publish(presentation: Presentation) {
    const {source, time} = presentation;
    const intervalMs = this.previous?.source === source ? time - this.previous.time : undefined;
    this.previous = presentation;
    if (this.shown?.source !== source) this.clearGpu();
    this.shown = presentation;
    const result = this.timer?.finish();
    if (source === 'temporal') {
      this.temporalGpu = result;
      this.temporalIntervalMs = intervalMs;
    }
    if (result) {
      const id = ++this.nextFrameId, generation = this.generation;
      void result.then(timing => {
        if (generation !== this.generation || id <= this.readFrameId) return;
        this.readFrameId = id;
        this.gpu = timing;
      });
    }
    for (const listener of this.listeners) listener({source, intervalMs});
  }

  private clearGpu() {
    this.generation++;
    this.gpu = undefined;
  }
}
