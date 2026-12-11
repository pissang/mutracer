import type Render from '../Render.js';
import type Camera from '../scene/Camera.js';

/** The presentation render temporal frames compose into, sized like the attached render. */
export class TemporalReplay {
  private render?: Render;

  /** The presentation target; exists once `ensure` has resolved. */
  get target(): Render {
    if (!this.render) throw new Error('The temporal presentation target is not ready.');
    return this.render;
  }

  /**
   * Checks the attached render's size before a capture. Before the shot's first frame a target of another size is
   * released so `ensure` rebuilds it; within a shot a size change is an error.
   */
  checkSize(width: number, height: number, started: boolean) {
    if (!this.render || (this.render.width === width && this.render.height === height)) return;
    if (started) throw new Error('Temporal frame dimensions changed within a shot.');
    this.dispose();
  }

  /** Creates the target if it is missing; one converged sample readies its composition. */
  async ensure(render: Render, camera?: Camera) {
    if (this.render) return;
    const replay = render._createTemporalReplay();
    try { await replay.converge({samples: 1, camera}); this.render = replay; } catch (error) { replay.dispose(); throw error; }
  }

  dispose() { this.render?.dispose(); this.render = undefined; }
}
