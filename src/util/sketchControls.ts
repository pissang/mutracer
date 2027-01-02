export const easing = {
  linear: (x: number) => x,
  step: (x: number) => Number(x >= 1),
  inOutSine: (x: number) => (1 - Math.cos(Math.PI * x)) / 2,
  inOutQuad: (x: number) => x < .5 ? 2*x*x : 1 - 2*(1-x)**2,
  inOutCubic: (x: number) => x < .5 ? 4*x**3 : 1 - 4*(1-x)**3
};
type Transition = { duration: number; ease?: keyof typeof easing };
type Control = { label: string; icon?: string } & (
  | { type: 'toggle'; default: boolean; transition?: Transition }
  | { type: 'number'; default: number; min: number; max: number; step?: number; transition?: Transition }
  | { type: 'color'; default: string }
  | { type: 'choice'; default: string; options: string[]; camera?: boolean; swatches?: string[] }
);
export type Controls = Record<string, Control>;
export type Values = Record<string, number>;

export function parseSketchColor(text: string) {
  return typeof text === 'string' && /^#[0-9a-f]{6}$/i.test(text) ? Number.parseInt(text.slice(1), 16) : NaN;
}

export function sketchControlDefaults(fields: Controls = {}) {
  const state: Values = Object.create(null);
  let camera: string | undefined, cameras: string[] | undefined;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Expected named controls');
  for (const [name, c] of Object.entries(fields)) {
    const invalid = () => { throw new Error(`Invalid sketch control: ${name}`); };
    if (!/^[a-z][A-Za-z0-9]*$/.test(name) || typeof c.label !== 'string' || !c.label.trim()) invalid();
    if (c.type === 'choice') {
      if (c.camera !== undefined && typeof c.camera !== 'boolean') invalid();
      if (!Array.isArray(c.options) || !c.options.every(x => typeof x === 'string' && x.trim()) ||
          !c.options.includes(c.default) || new Set(c.options).size !== c.options.length) invalid();
      if (c.swatches !== undefined && (c.camera || !Array.isArray(c.swatches) ||
          c.swatches.length !== c.options.length || !c.swatches.every(x => Number.isFinite(parseSketchColor(x))))) invalid();
      if (c.camera) {
        if (camera) invalid();
        camera = name;
        cameras = c.options;
      }
      state[name] = c.options.indexOf(c.default);
    } else {
      if ('camera' in c) invalid();
      if (c.type === 'color') {
        const color = parseSketchColor(c.default);
        if (!Number.isFinite(color) || 'transition' in c) invalid();
        state[name] = color;
        continue;
      }
      if (c.type === 'toggle') {
        if (typeof c.default !== 'boolean') invalid();
      } else if (
        c.type !== 'number' || ![c.min, c.max, c.default].every(Number.isFinite) || c.min >= c.max ||
        c.default < c.min || c.default > c.max || c.step !== undefined && !(Number.isFinite(c.step) && c.step > 0)) invalid();
      const t = c.transition;
      if (t && (!Number.isFinite(t.duration) || t.duration < 0 || !Object.hasOwn(easing, t.ease ?? 'linear'))) invalid();
      state[name] = Number(c.default);
    }
  }
  return { state, camera, cameras };
}

/**
 * Control values with `name=value` assignments applied over the defaults:
 * `true` or `false` for a toggle, a number within range, a #rrggbb color, or a choice's option.
 */
export function sketchControlValues(fields: Controls = {}, assignments: string[] = []) {
  const { state } = sketchControlDefaults(fields);
  for (const assignment of assignments) {
    const at = assignment.indexOf('='), name = assignment.slice(0, at), text = assignment.slice(at + 1);
    const c = at > 0 && Object.hasOwn(fields, name) ? fields[name] : undefined;
    let value = NaN;
    if (c?.type === 'toggle') value = text === 'true' ? 1 : text === 'false' ? 0 : NaN;
    else if (c?.type === 'color') value = parseSketchColor(text);
    else if (c?.type === 'choice') value = c.options.includes(text) ? c.options.indexOf(text) : NaN;
    else if (c?.type === 'number' && text.trim()) value = Number(text);
    if (!Number.isFinite(value) || c?.type === 'number' && (value < c.min || value > c.max))
      throw new Error(`Invalid control assignment: ${assignment}`);
    state[name] = value;
  }
  return state;
}
