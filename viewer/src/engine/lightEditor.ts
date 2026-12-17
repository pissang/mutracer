import * as THREE from 'three';
import { pushHistory, type HistoryItem } from '../history';

export interface LightValues {
  intensity: number;
  /** sRGB `#rrggbb`. */
  color: string;
}

export interface SelectedLight extends LightValues {
  id: string;
  name: string;
  /** The Three.js light type, such as `PointLight`. */
  type: string;
  edited: boolean;
  /** Upper end of the intensity slider, from the light's own intensity. */
  maxIntensity: number;
}

type Edit = Partial<LightValues> | undefined;

function read(light: THREE.Light): LightValues {
  return { intensity: light.intensity, color: `#${light.color.getHexString()}` };
}

function write(light: THREE.Light, values: Partial<LightValues>) {
  if (values.intensity !== undefined) light.intensity = values.intensity;
  if (values.color !== undefined) light.color.set(values.color);
}

const same = (a: Edit, b: Edit) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

class LightEdit implements HistoryItem {
  readonly scope = 'material';
  constructor(private readonly replay: (id: string, edit: Edit) => void, readonly id: string, readonly label: string,
    private readonly before: Edit, private after: Edit, readonly mergeKey?: string) {}
  undo() { this.replay(this.id, this.before); }
  redo() { this.replay(this.id, this.after); }
  merge(next: HistoryItem) {
    if (!(next instanceof LightEdit) || next.id !== this.id) return true;
    this.after = next.after;
    return !same(this.before, this.after);
  }
}

/**
 * Edits the lights of the loaded model. Edits stay applied over a sketch that
 * sets its lights again: call {@link reapply} after the sketch evaluates.
 */
export class LightEditor {
  private root: THREE.Object3D | null = null;
  private edits = new Map<string, Partial<LightValues>>();
  /** Values before the first edit of each light, written back when its edits are removed. */
  private authored = new Map<string, LightValues>();

  /** `restored` is true when a light returns to its own values. */
  constructor(private readonly changed: (id: string, restored: boolean) => void) {}

  setModel(root: THREE.Object3D | null) {
    this.root = root;
    this.edits.clear();
    this.authored.clear();
  }

  private light(id: string) {
    const object = this.root?.getObjectByProperty('uuid', id) as THREE.Light | undefined;
    return object?.isLight ? object : undefined;
  }

  describe(id: string): SelectedLight | null {
    const light = this.light(id);
    if (!light) return null;
    const own = this.authored.get(id)?.intensity ?? light.intensity;
    return { id, name: light.name || 'Light', type: light.type, ...read(light), edited: this.edits.has(id), maxIntensity: Math.max(1, own * 10) };
  }

  /** Edits a light as one undo step; calls with the same `mergeKey` in quick succession collapse. */
  set(id: string, values: Partial<LightValues>, label: string, mergeKey?: string) {
    const light = this.light(id);
    if (!light) return;
    const before = this.edits.get(id);
    const after = { ...before, ...values };
    if (same(before, after)) return;
    this.replay(id, after);
    pushHistory(new LightEdit(this.replay, id, label, before, after, mergeKey));
  }

  reset(id: string) {
    const before = this.edits.get(id);
    if (!before) return;
    this.replay(id, undefined);
    pushHistory(new LightEdit(this.replay, id, 'Reset light', before, undefined));
  }

  resetAll() {
    for (const id of [...this.edits.keys()]) this.reset(id);
  }

  /** Writes the edits again, after a sketch set its lights. */
  reapply() {
    for (const [id, edit] of this.edits) {
      const light = this.light(id);
      if (light) write(light, edit);
    }
  }

  private replay = (id: string, edit: Edit) => {
    const light = this.light(id);
    if (!light) return;
    if (edit) {
      if (!this.edits.has(id)) this.authored.set(id, read(light));
      this.edits.set(id, edit);
      // Values that an undo removes from the edit return to the light's own.
      write(light, { ...this.authored.get(id), ...edit });
    } else {
      const authored = this.authored.get(id);
      if (authored) write(light, authored);
      this.edits.delete(id);
      this.authored.delete(id);
    }
    this.changed(id, !edit);
  };
}
