/**
 * Viewer-side handoff from the temporal preview to the final render. The library leaves this to
 * its users; move it into `RenderLoop` once a second user needs the same handoff.
 */
/** Longest wait before a complete multi-sample final image may replace the temporal preview. */
export const HANDOFF_DEADLINE_MS = 350;
/** Raw samples that replace the temporal preview when nothing waits for denoising. */
export const HANDOFF_RAW_SAMPLES = 4;
/** Duration of the fade from the held temporal image into the final image. */
export const HANDOFF_FADE_MS = 160;

/** What the final render offers for the handoff decision. */
export interface HandoffFrame {
  /** The render has a complete, presentable image. */
  complete: boolean;
  samples: number;
  maxSamples: number;
  denoisedSamples: number;
  /** The render reached its terminal state. */
  finished: boolean;
}

/** A running fade of the held image; cancel() stops it and removes the image. */
export interface HandoffFade {
  readonly finished: Promise<unknown>;
  cancel(): void;
}

export interface TemporalHandoffOptions<R, S> {
  /** The final render; only it can take over from the temporal preview. */
  final: R;
  now(): number;
  inspect(render: R): HandoffFrame;
  denoise(): {enabled: boolean; whileConverging: boolean};
  /** Presents a render and returns the one shown, if any. */
  present(render: R): R | undefined;
  /** Installs or removes the presenter that decides each progressive tick's presentation. */
  setPresenter(presenter?: (render: R) => R | undefined): void;
  /** Whether the display allows a fade: SDR, opaque background and motion allowed. */
  canFade(): boolean;
  /** Reads the presented image into a snapshot; undefined when it cannot be read. */
  capture(): Promise<S | null> | undefined;
  /** Shows a snapshot over the canvas and fades it out. */
  fade(snapshot: S, durationMs: number): HandoffFade;
}

type HandoffState<S> =
  | {kind: 'idle'}
  | {kind: 'onCanvas'}
  /** The final render is selected; the temporal image stays until it is ready. */
  | {kind: 'waiting'; deadline: number; capturing: boolean; snapshot: S | null}
  | {kind: 'fading'; fade: HandoffFade};

const IDLE = {kind: 'idle'} as const;

/** Whether the final image may replace the temporal preview. */
function handoffReady(frame: HandoffFrame, waitForDenoise: boolean, expired: boolean) {
  if (!frame.complete) return false;
  const ready = waitForDenoise ? frame.denoisedSamples > 0
    : frame.samples >= Math.min(HANDOFF_RAW_SAMPLES, frame.maxSamples);
  // Keep a pending single sample off the canvas. If filtering fails, a
  // finished single-sample render still has a terminal image to show.
  return ready || (expired && (frame.samples >= 2 || frame.finished));
}

/**
 * Handoff from the temporal preview to the final render. The last temporal
 * image stays on the canvas once motion stops, until the final render is
 * ready; SDR views then fade the held image into the final one.
 */
export class TemporalHandoff<R, S> {
  private state: HandoffState<S> = IDLE;

  constructor(private readonly options: TemporalHandoffOptions<R, S>) {}

  /** Whether the final render must be selected while the temporal image is held. */
  get waiting() { return this.state.kind === 'waiting'; }

  /** A temporal frame reached the canvas; it replaces any handoff in progress. */
  temporalPresented() {
    if (this.state.kind === 'waiting' || this.state.kind === 'fading') this.cancel();
    this.state = {kind: 'onCanvas'};
  }

  /** Motion stopped: hold the temporal image and let the final render take over when ready. */
  motionStopped() {
    if (this.state.kind !== 'onCanvas') return;
    const waiting: HandoffState<S> & {kind: 'waiting'} = {
      kind: 'waiting', deadline: this.options.now() + HANDOFF_DEADLINE_MS, capturing: false, snapshot: null,
    };
    this.state = waiting;
    this.capture(waiting);
    this.options.setPresenter(this.present);
  }

  /** Display settings changed: a held or fading image no longer matches the canvas. */
  settingsChanged() {
    if (this.state.kind === 'waiting' || this.state.kind === 'fading') this.cancel();
  }

  /** The final render failed: show its state instead of holding the temporal image. */
  finalFailed() {
    if (this.state.kind === 'waiting') this.cancel();
  }

  /** Ends any handoff and restores ordinary presentation. */
  cancel() {
    const state = this.state;
    this.state = IDLE;
    if (state.kind === 'waiting') this.options.setPresenter();
    if (state.kind === 'fading') state.fade.cancel();
  }

  private capture(waiting: HandoffState<S> & {kind: 'waiting'}) {
    // Read the completed display image before another target can replace it.
    const pending = this.options.canFade() ? this.options.capture() : undefined;
    if (!pending) return;
    waiting.capturing = true;
    const done = (snapshot: S | null) => {
      if (this.state !== waiting) return;
      waiting.capturing = false;
      waiting.snapshot = snapshot;
    };
    void pending.then(done, () => done(null));
  }

  private present = (render: R): R | undefined => {
    const state = this.state, {options} = this;
    if (state.kind !== 'waiting' || render !== options.final) return;
    const expired = options.now() >= state.deadline;
    const {enabled, whileConverging} = options.denoise();
    const frame = options.inspect(render);
    if (!handoffReady(frame, enabled && (whileConverging || frame.maxSamples === 1), expired)) return;
    if (state.capturing && !expired) return;

    const shown = options.present(render);
    if (shown === render) {
      this.cancel();
      if (state.snapshot) this.fade(state.snapshot);
    }
    return shown;
  };

  private fade(snapshot: S) {
    const fade = this.options.fade(snapshot, HANDOFF_FADE_MS);
    this.state = {kind: 'fading', fade};
    void fade.finished.then(() => {
      if (this.state.kind === 'fading' && this.state.fade === fade) this.cancel();
    }, () => {});
  }
}
