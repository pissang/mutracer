import { easing, sketchControlDefaults, type Controls, type Values } from '../../../src/util/sketchControls';

type Tween = { from: number; elapsed: number; duration: number; ease: keyof typeof easing };

export class SketchControls {
  readonly state: Values;
  targets: Values;
  readonly camera?: string;
  readonly cameras: string[];
  private tweens = new Map<string, Tween>();
  private changed = true;
  notify?: (camera?: number) => void;

  constructor(readonly fields: Controls = {}, defaultView?: string) {
    const { state, camera, cameras } = sketchControlDefaults(fields);
    this.state = state;
    this.camera = camera;
    this.cameras = cameras ?? ['Sketch'];
    this.targets = { ...this.state };
    const view = defaultView === undefined ? -1 : this.cameras.indexOf(defaultView);
    if (camera && view >= 0) this.set(camera, view);
  }

  get view() { return this.camera ? this.state[this.camera] : 0; }

  set = (name: string, value: number | boolean) => {
    const c = this.fields[name], to = Number(value), from = this.state[name];
    if (from === undefined || !Number.isFinite(to) || (c.type === 'choice' ? !Object.hasOwn(c.options, to) :
        c.type === 'color' ? !Number.isInteger(to) || to < 0 || to > 0xffffff :
        c.type === 'toggle' ? to !== 0 && to !== 1 : to < c.min || to > c.max)) throw new Error(`Invalid value for ${name}`);
    const transition = 'transition' in c && c.transition;
    this.tweens.delete(name);
    if (transition && transition.duration && from !== to) {
      const fraction = Math.abs(to - from) / (c.type === 'number' ? c.max - c.min : 1);
      this.tweens.set(name, { from, elapsed: 0, duration: transition.duration * fraction, ease: transition.ease ?? 'linear' });
    } else this.state[name] = to;
    this.changed = true;
    this.targets = { ...this.targets, [name]: to };
    this.notify?.(name === this.camera ? to : undefined);
  };

  update(dt: number) {
    const dirty = this.changed || this.tweens.size > 0;
    this.changed = false;
    for (const [name, tween] of this.tweens) {
      const x = (tween.elapsed += dt) / tween.duration, to = this.targets[name];
      this.state[name] = x >= 1 ? to : tween.from + (to - tween.from) * easing[tween.ease](x);
      if (x >= 1) this.tweens.delete(name);
    }
    return dirty;
  }
}
