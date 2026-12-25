import { SketchControls } from './SketchControls';
import { PlaybackBar } from './PlaybackBar';
import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Move, Upload } from 'lucide-react';
import { MATERIALX_IMPORT, getEngine, setEngine } from '../engine/ViewerEngine';
import { createEngine } from '#viewer-engine';
import { HANDOFF_HASH, readDroppedItems, takeStashedFiles } from '../engine/droppedFiles';
import { FOCUS_AREA_SIZE } from '../engine/areaFocus';
import { type LoadingState, type SketchAssets, hashModelPreset, setUi, showToast, useViewer } from '../store';
import { MODEL_PRESETS } from '../engine/presets';
import { DebugOverlay } from './DebugOverlay';
import { StatusBar } from './StatusBar';
import { OIDNLoadingStatus } from './OIDNLoadingStatus';
import { CameraControls } from './ViewControls';
import { useMobile } from '../useMobile';

export function Viewport() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [dragging, setDragging] = useState(false);
  const [dropName, setDropName] = useState<string | null>(null);
  const drag = useRef({ active: false, pending: false, last: 0, revision: 0 });
  const picking = useViewer((s) => s.pickingFocus);
  const navigation = useViewer(s => s.navigationMode);
  const captured = useViewer(s => s.navigationCaptured);
  const hidden = useViewer((s) => s.ui.hidden);
  const mobile = useMobile();
  const inspectorOpen = useViewer((s) => s.ui.right);

  useEffect(() => {
    const engine = createEngine(canvasRef.current!);
    setEngine(engine);
    if (location.hash.slice(1).split('&').includes(HANDOFF_HASH)) {
      // Files dropped on the home page (the hash is rewritten after the first settings change).
      void takeStashedFiles().then((files) => {
        if (getEngine() !== engine) return;
        return files ? engine.loadFiles(files) : engine.loadInitialModel(null);
      });
    } else {
      void engine.loadInitialModel(hashModelPreset());
    }
    // Our own hash writes use replaceState, so this only fires for edits by the user.
    const onHashChange = () => void engine.openURL(hashModelPreset());
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      setEngine(null);
      engine.dispose();
    };
  }, []);

  return (
    <section
      className="panel viewport"
      data-picking={picking || undefined}
      data-navigation={navigation}
      data-pointer-captured={captured || undefined}
      data-dropping={dragging || undefined}
      onDragEnter={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); drag.current.active = true; setDragging(true); } }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        if (drag.current.pending || performance.now() - drag.current.last < 150) return;
        drag.current.pending = true;
        drag.current.last = performance.now();
        const revision = drag.current.revision;
        void getEngine()?.pickMaterialTarget(e.clientX, e.clientY).then((hit) => {
          if (!drag.current.active || revision !== drag.current.revision) return;
          setDropName(hit?.name ?? useViewer.getState().material?.name ?? null);
          if (MATERIALX_IMPORT) useViewer.setState({ dropTarget: hit?.objectId ?? null });
        }).catch(() => {}).finally(() => { drag.current.pending = false; });
      }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) { drag.current.active = false; drag.current.revision++; setDragging(false); setDropName(null); useViewer.setState({ dropTarget: null }); } }}
      onDrop={async (e) => {
        e.preventDefault();
        drag.current.active = false;
        drag.current.revision++;
        setDragging(false);
        setDropName(null);
        useViewer.setState({ dropTarget: null });
        const position = { clientX: e.clientX, clientY: e.clientY };
        try {
          const files = await readDroppedItems(e.dataTransfer.items);
          if (files.length) await getEngine()?.loadFiles(files, position);
        } catch (error) { showToast(`Could not open dropped files: ${(error as Error).message}`, 'error'); }
      }}
    >
      <canvas ref={canvasRef} className="viewport__canvas" tabIndex={0} aria-label={navigation === 'orbit'
        ? 'Path traced view. Drag to orbit, right-drag to pan, scroll to zoom, click to select.'
        : 'Path traced view. Click to capture the mouse, use WASD or arrow keys to move, and press Escape to release.'} />
      {captured && <div className="viewport__capture" role="status"><kbd>Esc</kbd> to release mouse</div>}
      {!hidden && (
        <>
          <SelectionBox />
          <FocusFrame />
          <DebugOverlay />
          <div className="viewport-bottom">
            <OIDNLoadingStatus />
            <Credit />
            <SketchControls />
            <PlaybackBar />
            {mobile && <div className="viewport-footer">
              <StatusBar />
              <CameraControls />
              <button className="btn panel-toggle" aria-label={inspectorOpen ? 'Hide inspector' : 'Show inspector'} aria-expanded={inspectorOpen}
                onClick={() => setUi({ right: !inspectorOpen })}>
                {inspectorOpen ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
                <span className="panel-toggle__label"><b>{inspectorOpen ? 'Hide' : 'Show'}</b><small>Panel</small></span>
              </button>
            </div>}
          </div>
          {!mobile && <CameraControls />}
        </>
      )}
      <LoadingCard />
      {dragging && (
        <div className="drop-layer">
          <div><Upload size={28} />Drop to open<small>.glb · .gltf · .pbrt with its files · folder · .hdr{MATERIALX_IMPORT && ' · MaterialX .mtlx or .zip'}</small>
            {MATERIALX_IMPORT && <small>{dropName ? `MaterialX → ${dropName}` : 'MaterialX: drop on an object or select a material'}</small>}</div>
        </div>
      )}
    </section>
  );
}

/**
 * Autofocus area. Only its center handle intercepts pointer events; the frame
 * and its interior leave the scene available for selection and orbiting.
 */
function FocusFrame() {
  const area = useViewer((s) => s.focusArea);
  const visible = useViewer((s) => (s.animation?.kind !== 'sketch' || s.lens.sketchLens === 'custom') && s.ui.focusFrame && s.settings.fStop > 0 && s.settings.autoFocus &&
    !(s.settings.cameraIndex < 0 && s.settings.projection === 'orthographic'));
  const frameRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; offsetX: number; offsetY: number } | null>(null);
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    if (!visible) {
      drag.current = null;
      setDragging(false);
      setHovered(false);
      return;
    }
    const frame = frameRef.current!;
    const viewport = frame.parentElement!;
    // The frame itself ignores pointer events. Observe the viewport so moving
    // over the canvas can reveal the handle without blocking scene picking.
    const track = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const rect = frame.getBoundingClientRect();
      setHovered(event.clientX >= rect.left && event.clientX <= rect.right &&
        event.clientY >= rect.top && event.clientY <= rect.bottom);
    };
    const leave = () => setHovered(false);
    viewport.addEventListener('pointermove', track, { passive: true });
    viewport.addEventListener('pointerleave', leave);
    return () => {
      viewport.removeEventListener('pointermove', track);
      viewport.removeEventListener('pointerleave', leave);
    };
  }, [visible]);
  if (!visible) return null;
  const place = (x: number, y: number) => {
    const clamp = (v: number) => Math.min(0.98, Math.max(0.02, v));
    useViewer.setState((s) => ({ focusArea: {
      ...s.focusArea, x: clamp(x), y: clamp(y)
    } }));
  };
  const endDrag = () => { drag.current = null; setDragging(false); };
  return (
    <div
      ref={frameRef}
      className="focus-frame"
      data-hovered={hovered || undefined}
      data-dragging={dragging || undefined}
      data-status={area.status}
      style={{ left: `${area.x * 100}%`, top: `${area.y * 100}%`, height: `${FOCUS_AREA_SIZE * 200}%` }}
    >
      {/* Remounts per measurement to replay the focus animation. */}
      <span key={area.attempt} className="focus-frame__marks" data-status={area.status}><i /><i /><i /><i /></span>
      <button
        type="button"
        className="focus-frame__handle"
        aria-label="Move focus area"
        title="Drag to move focus area. Arrow keys move it; Shift moves faster."
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          const rect = frameRef.current!.getBoundingClientRect();
          drag.current = { pointerId: e.pointerId, offsetX: e.clientX - (rect.left + rect.width / 2), offsetY: e.clientY - (rect.top + rect.height / 2) };
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(true);
        }}
        onPointerMove={(e) => {
          const active = drag.current;
          if (!active || e.pointerId !== active.pointerId) return;
          const rect = frameRef.current!.parentElement!.getBoundingClientRect();
          place((e.clientX - active.offsetX - rect.left) / rect.width, (e.clientY - active.offsetY - rect.top) / rect.height);
        }}
        onPointerUp={(e) => { if (e.pointerId === drag.current?.pointerId) endDrag(); }}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 0.05 : 0.01;
          const offsets: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
          const offset = offsets[e.key];
          if (!offset) return;
          e.preventDefault();
          const current = useViewer.getState().focusArea;
          place(current.x + offset[0], current.y + offset[1]);
        }}
      ><Move size={14} aria-hidden="true" /></button>
    </div>
  );
}

function SelectionBox() {
  const rect = useViewer((s) => s.selectionRect);
  if (!rect) return null;
  return (
    <div className="selection" style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}>
      <i /><i /><i /><i /><span>{rect.label}</span>
    </div>
  );
}

function Credit() {
  const model = useViewer((s) => s.model);
  if (!model?.credit) return null;
  const preset = MODEL_PRESETS.find((p) => p.id === model.presetId);
  return (
    <div className="credit">
      {model.sourceUrl ? <a href={model.sourceUrl} target="_blank" rel="noreferrer">{model.credit}</a> : model.credit}
      {preset?.licenseUrl && <> · <a href={preset.licenseUrl} target="_blank" rel="noreferrer">{preset.license}</a></>}
      {preset?.category === 'research' && <> · <a href={preset.sourceUrl} target="_blank" rel="noreferrer">glTF by ErfanMo77</a></>}
      {preset?.attributionUrl && <> · <a href={preset.attributionUrl} target="_blank" rel="noreferrer">Credits &amp; changes</a></>}
    </div>
  );
}


const STAGES = [
  ['download', 'Download'],
  ['parse', 'Parse glTF'],
  ['bvh', 'Build BVH'],
  ['shaders', 'Compile shaders']
] as const;

const sketchLabels = {
  module: 'Loading sketch code',
  libraries: 'Preparing libraries',
  setup: 'Building scene',
  behavior: 'Setting up interactions',
  bvh: 'Preparing geometry',
  shaders: 'Compiling shaders',
  firstFrame: 'Rendering first frame'
};

function SketchLoading({ loading, assets }: { loading: LoadingState; assets: SketchAssets | null }) {
  const [start] = useState(() => performance.now());
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [start]);
  const stage = loading.stage;
  const label = loading.label ?? (stage === 'download' || stage === 'parse' ? sketchLabels.module : sketchLabels[stage]);
  const percent = stage === 'setup' && loading.total ? Math.round(100 * loading.loaded / loading.total) : undefined;
  return (
    <div className="center-card sketch-loading">
      <h3>{loading.name}</h3>
      <div className="sketch-stage">
        <span role="status" title={label}>{label}</span>
        <span className="mono">{percent !== undefined && `${percent}% · `}{seconds}s</span>
      </div>
      <div className="progress" role="progressbar" aria-label={label} aria-valuenow={percent}>
        <i style={percent === undefined ? undefined : { width: `${percent}%` }} />
      </div>
      {assets && <div className="sketch-stage">Assets<span className="mono">{assets.completed} / {assets.total}</span></div>}
    </div>
  );
}

function LoadingCard() {
  const loading = useViewer((s) => s.loading);
  const assets = useViewer(s => s.sketchAssets);
  if (!loading) return assets && assets.completed < assets.total && (
    <div className="sketch-stream" role="status">Loading assets {assets.completed} / {assets.total}</div>
  );
  if (loading.sketch) return <SketchLoading key={loading.name} loading={loading} assets={assets} />;
  const current = STAGES.findIndex(([id]) => id === loading.stage);
  const fraction = loading.stage === 'download' && loading.total ? loading.loaded / loading.total : 0;
  const overall = (current + fraction) / STAGES.length;
  return (
    <div className="center-card" role="status" aria-live="polite">
      <h3>Loading {loading.name}</h3>
      <div className="steps">
        {STAGES.map(([id, label], index) => (
          <div key={id} className="step" data-done={index < current || undefined} data-active={index === current || undefined}>
            <span className="dot">{index < current && <Check size={11} />}</span>
            <b>{label}</b>
            <span className="mono">
              {id === 'download' && loading.loaded > 0 ? `${(loading.loaded / 2 ** 20).toFixed(1)}${loading.total ? ` / ${(loading.total / 2 ** 20).toFixed(1)}` : ''} MB` : ''}
            </span>
          </div>
        ))}
      </div>
      <div className="progress"><i style={{ width: `${Math.max(4, overall * 100)}%` }} /></div>
    </div>
  );
}
