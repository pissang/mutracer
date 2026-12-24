import type { CSSProperties } from 'react';
import { Pause, Play, Repeat } from 'lucide-react';
import { getEngine } from '../engine/ViewerEngine';
import { setSettings, useViewer } from '../store';
import { accentStyle, ViewStepper } from './SketchControls';

/**
 * Authored cameras and the timeline, in the sketch bar's glass style; wraps
 * onto two rows when narrow. A sketch
 * whose controls include a camera choice steps through views in its own overlay.
 */
export function PlaybackBar() {
  const anim = useViewer(s => s.animation);
  const cameras = useViewer(s => s.cameras);
  const cameraIndex = useViewer(s => s.settings.cameraIndex);
  const navigation = useViewer(s => s.navigationMode);
  const sketch = anim?.kind === 'sketch';
  const showCameras = cameras.length > 0 && !anim?.controls?.camera;
  const timeline = anim && !(sketch && !anim.duration) ? anim : null;
  if (!showCameras && !timeline) return null;
  const engine = getEngine();
  // Dark glass unless the sketch declared its own look.
  const { theme, accent } = anim?.ui ?? { theme: 'dark' };
  const style = accentStyle(accent);
  const pickCamera = (i: number) => i === 0 && (sketch || navigation !== 'orbit')
    ? engine?.beginOrbit()
    : setSettings({ cameraIndex: i - 1 });
  return <div className="sketch-controls playback" data-layout="bar" data-theme={theme} style={style}>
    {showCameras && <ViewStepper label="Camera" views={[navigation === 'orbit' ? 'Orbit' : navigation === 'walk' ? 'Walk' : 'Fly', ...cameras]} value={cameraIndex + 1} onChange={pickCamera} />}
    {timeline && <div className="sk-track">
      <button className="sk-play" aria-label={timeline.playing ? 'Pause animation' : 'Play animation'} title="Play / pause (Space)"
        onClick={() => engine?.setAnimation({ playing: !timeline.playing })}>
        {timeline.playing ? <Pause size={14} fill="currentColor" strokeWidth={0} /> : <Play size={14} fill="currentColor" strokeWidth={0} />}
      </button>
      <input className="sk-timeline" type="range" aria-label="Animation time" min={0} max={timeline.duration} step={0.001}
        value={timeline.time} style={{ '--sk-fill': `${timeline.time / timeline.duration * 100}%` } as CSSProperties}
        onChange={e => engine?.setAnimation({ time: Number(e.currentTarget.value), playing: false })} />
      <span className="sk-time">{timeline.time.toFixed(1)} / {timeline.duration.toFixed(1)}s</span>
      {timeline.clips.length > 1 && <select className="sk-select" aria-label="Animation clip" value={timeline.clip}
        onChange={e => engine?.selectClip(Number(e.target.value))}>
        {timeline.clips.map((name, i) => <option key={i} value={i}>{name}</option>)}
      </select>}
      <select className="sk-speed" aria-label="Playback speed" value={timeline.speed}
        onChange={e => engine?.setAnimation({ speed: Number(e.target.value) })}>
        {[0.25, 0.5, 1, 2].map(v => <option key={v} value={v}>{v}×</option>)}
      </select>
      <button className="sk-loop" aria-label="Loop" title="Loop" aria-pressed={timeline.loop}
        onClick={() => engine?.setAnimation({ loop: !timeline.loop })}><Repeat size={14} /></button>
    </div>}
  </div>;
}
