const easing = {
  linear: (x: number) => x,
  step: (x: number) => Number(x >= 1),
  inOutSine: (x: number) => (1 - Math.cos(Math.PI * x)) / 2,
  inOutQuad: (x: number) => x < .5 ? 2*x*x : 1 - 2*(1-x)**2,
  inOutCubic: (x: number) => x < .5 ? 4*x**3 : 1 - 4*(1-x)**3
};
type Transition = { duration: number; ease?: keyof typeof easing };
type Control = { label: string } & (
  | { type: 'toggle'; default: boolean; transition?: Transition }
  | { type: 'number'; default: number; min: number; max: number; step?: number; transition?: Transition }
  | { type: 'choice'; default: string; options: string[]; camera?: boolean }
);
export type Controls = Record<string, Control>;
type Values = Record<string, number>;
type Tween = { from: number; elapsed: number; duration: number; ease: keyof typeof easing };

export class ShotControls {
  readonly state: Values = Object.create(null);
  targets: Values = {};
  camera?: string;
  cameras = ['Shot'];
  private tweens = new Map<string, Tween>();
  private changed = true;
  notify?: (camera?: number) => void;

  constructor(readonly fields: Controls = {}) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Expected named controls');
    for (const [name, c] of Object.entries(fields)) {
      const invalid = () => { throw new Error(`Invalid shot control: ${name}`); };
      if (!/^[a-z][A-Za-z0-9]*$/.test(name) || typeof c.label !== 'string' || !c.label.trim()) invalid();
      if (c.type === 'choice') {
        if (c.camera !== undefined && typeof c.camera !== 'boolean') invalid();
        if (!Array.isArray(c.options) || !c.options.every(x => typeof x === 'string' && x.trim()) ||
            !c.options.includes(c.default) || new Set(c.options).size !== c.options.length) invalid();
        if (c.camera) {
          if (this.camera) invalid();
          this.camera = name;
          this.cameras = c.options;
        }
        this.state[name] = c.options.indexOf(c.default);
      } else {
        if ('camera' in c) invalid();
        if (c.type === 'toggle') {
          if (typeof c.default !== 'boolean') invalid();
        } else if (
          c.type !== 'number' || ![c.min, c.max, c.default].every(Number.isFinite) || c.min >= c.max ||
          c.default < c.min || c.default > c.max || c.step !== undefined && !(Number.isFinite(c.step) && c.step > 0)) invalid();
        const t = c.transition;
        if (t && (!Number.isFinite(t.duration) || t.duration < 0 || !Object.hasOwn(easing, t.ease ?? 'linear'))) invalid();
        this.state[name] = Number(c.default);
      }
    }
    this.targets = { ...this.state };
  }

  get view() { return this.camera ? this.state[this.camera] : 0; }

  set = (name: string, value: number | boolean) => {
    const c = this.fields[name], to = Number(value), from = this.state[name];
    if (from === undefined || !Number.isFinite(to) || (c.type === 'choice' ? !Object.hasOwn(c.options, to) :
        c.type === 'toggle' ? to !== 0 && to !== 1 : to < c.min || to > c.max)) throw new Error(`Invalid value for ${name}`);
    const transition = c.type !== 'choice' && c.transition;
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
