import { Crosshair, Focus, Maximize } from 'lucide-react';
import { setUi, useViewer } from '../store';
import { getEngine } from '../engine/ViewerEngine';
import type { NavigationMode } from '../engine/firstPersonNavigation';

export function ViewControls() {
  const picking = useViewer((s) => s.pickingFocus);
  const autoFocus = useViewer((s) => s.settings.autoFocus);
  const focusFrame = useViewer((s) => s.ui.focusFrame);
  const depthOfField = useViewer((s) => s.settings.fStop > 0 &&
    !(s.settings.cameraIndex < 0 && s.settings.projection === 'orthographic'));
  if (!depthOfField) return null;
  return (
    <>
      <div className="viewport-tools" role="group" aria-label="Focus controls">
        {!autoFocus && <button className="icon-btn icon-btn--bare" title="Pick focus point" aria-label="Pick focus point" data-active={picking || undefined}
          onClick={() => useViewer.setState({ pickingFocus: !picking })}><Crosshair size={16} /></button>}
        {autoFocus && <button className="icon-btn icon-btn--bare" aria-label="Show focus frame" aria-pressed={focusFrame}
          title={focusFrame ? 'Hide focus frame' : 'Show focus frame'} data-active={focusFrame || undefined}
          onClick={() => setUi({ focusFrame: !focusFrame })}><Focus size={16}>{!focusFrame && <path d="m3 3 18 18" />}</Focus></button>}
      </div>
      <span className="sep" />
    </>
  );
}

/** Focus tools and fit: top right on desktop, beside the render dock on mobile. Cameras are in the playback bar. */
export function CameraControls() {
  const sketch = useViewer(s => s.animation?.kind === 'sketch');
  const fit = sketch ? 'Reset view' : 'Fit to model';
  const mode = useViewer(s => s.navigationMode);
  const instructions = mode === 'orbit' ? 'Orbit, first-person fly, or walk' :
    `Click to capture mouse · Esc to release · WASD or arrows to move${mode === 'fly' ? ' · Q/E down/up' : ''} · Shift to move faster`;
  return (
    <div className="float camera-controls" role="group" aria-label="Camera controls">
      {!sketch && <ViewControls />}
      <select className="camera-navigation" aria-label="Camera navigation" title={instructions}
        value={mode} onChange={event => getEngine()?.setNavigationMode(event.currentTarget.value as NavigationMode)}>
        <option value="orbit">Orbit</option>
        <option value="fly">Fly</option>
        <option value="walk">Walk</option>
      </select>
      <button className="icon-btn icon-btn--bare" title={fit + " (F)"} aria-label={fit}
        onClick={() => getEngine()?.fit()}><Maximize size={16} /></button>
    </div>
  );
}
