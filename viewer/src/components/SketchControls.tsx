import { setUi, useViewer } from '../store';

export function SketchControls() {
  const controls = useViewer(s => s.animation?.controls);
  const collapsed = useViewer(s => s.ui.sketchCollapsed);
  const targets = useViewer(s => s.animation?.controls?.targets);
  if (!controls || !targets) return null;
  const entries = Object.entries(controls.fields).filter(([name]) => name !== controls.camera);
  if (!entries.length) return null;
  return <div className="float sketch-controls">
    <button className="btn" aria-label="Sketch controls" aria-expanded={!collapsed} onClick={() => setUi({ sketchCollapsed: !collapsed })}>
      {collapsed ? 'Controls' : '−'}
    </button>
    {!collapsed && entries.map(([name, c]) => {
      const value = targets[name];
      const change = (v: number) => controls.set(name, v);
      if (c.type === 'number') return <label key={name}>{c.label}
        <input type="range" min={c.min} max={c.max} step={c.step ?? 'any'} value={value}
          onChange={e => change(e.currentTarget.valueAsNumber)} />
      </label>;
      if (c.type === 'toggle') return <button key={name} className="btn" role="switch" aria-checked={!!value}
        onClick={() => change(Number(!value))}>{c.label}</button>;
      return <div role="group" aria-label={c.label} key={name}>{c.label}
        {c.options.length <= 4 ? c.options.map((x, i) => <button key={x} className="btn" aria-pressed={i === value}
          onClick={() => change(i)}>{x}</button>) :
          <select aria-label={c.label} value={value} onChange={e => change(Number(e.target.value))}>
            {c.options.map((x, i) => <option key={x} value={i}>{x}</option>)}
          </select>}
      </div>;
    })}
  </div>;
}
