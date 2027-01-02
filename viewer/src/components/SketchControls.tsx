import type { CSSProperties } from 'react';
import {
  Car, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clock, DoorOpen, Droplet, Fan, Flame, Lamp, Laptop, Lightbulb,
  Monitor, Moon, Music, Play, Power, Sparkles, Sun, Wind, type LucideIcon
} from 'lucide-react';
import { parseSketchColor } from '../../../src/util/sketchControls';
import { setUi, useViewer } from '../store';
import { sketchUi } from '../engine/sketchModule';

/** Icons a sketch control may name; unknown names show the label alone. */
const ICONS: Record<string, LucideIcon> = {
  car: Car, clock: Clock, door: DoorOpen, droplet: Droplet, fan: Fan, flame: Flame, lamp: Lamp, laptop: Laptop,
  lightbulb: Lightbulb, monitor: Monitor, moon: Moon, music: Music, play: Play, power: Power, sparkles: Sparkles,
  sun: Sun, wind: Wind
};

/** A sketch's own accent; without one the overlay keeps the editor's. */
export const accentStyle = (accent?: string) =>
  (accent ? { '--sk-accent': accent, '--sk-on-accent': onAccent(accent) } : undefined) as CSSProperties | undefined;

/** Dark text on light accents, white on dark ones. */
function onAccent(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.55 ? '#1c1a17' : '#ffffff';
}

export function SketchControls() {
  const anim = useViewer(s => s.animation);
  const name = useViewer(s => s.model?.name);
  const freeView = useViewer(s => s.settings.cameraIndex < 0 && s.navigationMode !== 'orbit' ? s.navigationMode : null);
  const collapsed = useViewer(s => s.ui.sketchCollapsed);
  // Controls replace `targets` on each change; selecting it re-renders.
  const targets = useViewer(s => s.animation?.controls?.targets);
  const controls = anim?.controls, ui = anim?.ui ?? sketchUi();
  if (!controls || !targets) return null;
  const entries = Object.entries(controls.fields).filter(([key]) => key !== controls.camera);
  if (!entries.length && !controls.camera) return null;
  const bar = ui.layout === 'bar';
  const style = accentStyle(ui.accent);
  const toggle = <button className="sk-collapse" aria-label={collapsed ? 'Show sketch controls' : 'Hide sketch controls'}
    aria-expanded={!collapsed} onClick={() => setUi({ sketchCollapsed: !collapsed })}>
    {collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
  </button>;
  return <div className="sketch-controls" data-layout={ui.layout} data-theme={ui.theme} data-collapsed={collapsed || undefined} style={style}>
    {!bar && <div className="sk-head"><span>{name}</span>{toggle}</div>}
    {!collapsed && <>
      {controls.camera && <ViewStepper views={controls.cameras} value={targets[controls.camera]}
        onChange={v => controls.set(controls.camera!, v)} freeView={freeView === 'walk' ? 'Walk' : freeView === 'fly' ? 'Fly' : undefined} />}
      {bar && controls.camera && entries.length > 0 && <span className="sk-sep" />}
      {entries.map(([key, c]) => {
        const value = targets[key], set = (v: number) => controls.set(key, v);
        const Icon = c.icon ? ICONS[c.icon] : undefined;
        if (c.type === 'toggle') return bar && Icon
          ? <button key={key} className="sk-round" role="switch" aria-checked={!!value} aria-label={c.label} title={c.label}
            onClick={() => set(Number(!value))}><Icon size={17} /></button>
          : <button key={key} className="sk-toggle" role="switch" aria-checked={!!value} onClick={() => set(Number(!value))}>
            {Icon && <Icon size={16} />}<span>{c.label}</span><i /></button>;
        if (c.type === 'color') {
          const color = '#' + value.toString(16).padStart(6, '0');
          return <label key={key} className="sk-color" title={c.label}>
            <i><span style={{ backgroundColor: color }} /></i>
            {!bar && c.label}
            <input type="color" aria-label={c.label} value={color}
              onChange={e => set(parseSketchColor(e.currentTarget.value))} />
          </label>;
        }
        if (c.type === 'number') return <label key={key} className="sk-number">
          <span>{Icon && <Icon size={16} />}{c.label}{!bar && <output>{formatNumber(value)}</output>}</span>
          <input type="range" min={c.min} max={c.max} step={c.step ?? 'any'} value={value}
            style={{ '--sk-fill': `${(value - c.min) / (c.max - c.min) * 100}%` } as CSSProperties}
            onChange={e => set(e.currentTarget.valueAsNumber)} />
        </label>;
        return <div key={key} className="sk-choice" role="group" aria-label={c.label}>
          {!bar && <span>{c.label}</span>}
          {c.swatches
            ? <div className="sk-swatches">{c.swatches.map((color, i) =>
              <button key={c.options[i]} aria-label={c.options[i]} title={c.options[i]} aria-pressed={i === value}
                onClick={() => set(i)}><span style={{ backgroundColor: color }} /></button>)}</div>
            : c.options.length <= 4
            ? <div className="sk-segments">{c.options.map((x, i) =>
              <button key={x} aria-pressed={i === value} onClick={() => set(i)}>{x}</button>)}</div>
            : <select aria-label={c.label} value={value} onChange={e => set(Number(e.target.value))}>
              {c.options.map((x, i) => <option key={x} value={i}>{x}</option>)}</select>}
        </div>;
      })}
    </>}
    {bar && collapsed && <span className="sk-name">{name}</span>}
    {bar && toggle}
  </div>;
}

/** Previous and next buttons around a menu of views; `value` indexes `views`. */
export function ViewStepper({ views, value, onChange, label = 'View', freeView }:
  { views: string[]; value: number; onChange(index: number): void; label?: string; freeView?: string }) {
  const step = (d: number) => onChange((value + d + views.length) % views.length);
  return <div className="sk-view" role="group" aria-label={label}>
    <button aria-label="Previous view" onClick={() => step(-1)}><ChevronLeft size={16} /></button>
    <label>
      <select aria-label={label} value={freeView ? -1 : value} onChange={e => onChange(Number(e.target.value))}>
        {freeView && <option value={-1} disabled>{freeView}</option>}
        {views.map((x, i) => <option key={x} value={i}>{x}</option>)}
      </select>
      {!freeView && <span aria-hidden="true">{value + 1}/{views.length}</span>}
    </label>
    <button aria-label="Next view" onClick={() => step(1)}><ChevronRight size={16} /></button>
  </div>;
}

const formatNumber = (x: number) => Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(2);
