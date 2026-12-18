import { useEffect, useRef, useState } from 'react';
import { Dialog, Heading, Modal, ModalOverlay } from 'react-aria-components';
import { Download, Play, X } from 'lucide-react';
import { VIEWER_AOVS, setSettings, setUi, useViewer, showToast } from '../store';
import { getEngine, type ExportOptions, type ExportFormat } from '../engine/ViewerEngine';
import { frameCount, MAX_ARCHIVE_BYTES, MAX_FRAMES, type Motion, type VideoFormat, type VideoResult } from '../engine/animationExport';
import { DEFAULT_TEMPORAL_EXPORT, temporalUnavailable } from '../engine/temporalExport';
import { VideoPreview } from './VideoPreview';
import { TemporalExportProgress } from './TemporalExportProgress';
import { TemporalExportControls } from './TemporalExportControls';
import { Field, Scrub, Segmented, Switch } from './ui/controls';

type SizePreset = 'viewport' | '1080p' | '2k' | '4k' | 'square' | 'custom';

const ANIMATION_SAMPLES = 8;
const validDimension = (value: number, max: number) => Number.isInteger(value) && value >= 1 && value <= max;

export function ExportDialog() {
  const open = useViewer((s) => s.ui.exportOpen);
  const progress = useViewer((s) => s.export);
  const stats = useViewer((s) => s.stats);
  const maxSamples = useViewer((s) => s.settings.maxSamples);
  const output = useViewer((s) => s.settings.output);
  const denoise = useViewer((s) => s.settings.denoise);
  const background = useViewer((s) => s.settings.background);
  const clip = useViewer(s => s.animation?.clips[s.animation.clip]);
  const duration = useViewer(s => s.animation?.kind === 'sketch' ? undefined : s.animation?.duration);
  const [mode, setMode] = useState<'still' | Motion['kind']>('still');
  // Temporally denoised animations start from a few samples per frame.
  const changeMode = (next: typeof mode) => {
    if ((next === 'still') !== (mode === 'still')) setSamples(next === 'still' ? maxSamples : ANIMATION_SAMPLES);
    setMode(next);
  };
  const [fps, setFps] = useState(24);
  const [seconds, setSeconds] = useState(5);
  const motion: Motion | undefined = mode === 'turntable' ? {kind: mode, fps, duration: seconds}
    : mode === 'clip' && duration ? {kind: mode, fps, duration} : undefined;
  const frames = motion ? frameCount(motion) : 1;
  const [stillFormat, setStillFormat] = useState<ExportFormat>('png');
  const canEncode = typeof VideoEncoder !== 'undefined';
  const [animationFormat, setAnimationFormat] = useState<ExportFormat | VideoFormat>(canEncode ? 'mp4' : 'png');
  const [video, setVideo] = useState<VideoResult>();
  const [error, setError] = useState('');
  const selection = motion ? animationFormat : stillFormat;
  const movie = selection === 'mp4' || selection === 'webm' ? selection : undefined;
  const format = selection === 'exr' ? 'exr' : 'png';
  const [size, setSize] = useState<SizePreset>('viewport');
  const [customWidth, setCustomWidth] = useState('1920');
  const [customHeight, setCustomHeight] = useState('1080');
  const [samples, setSamples] = useState(maxSamples);
  const [alpha, setTransparent] = useState(background === 'transparent');
  const transparent = !movie && alpha;
  const [downloading, setDownloading] = useState(false);
  useEffect(() => { setError(''); }, [mode, animationFormat, size, customWidth, customHeight, fps]);
  const preview = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!open) { setVideo(undefined); setError(''); return; }
    setMode('still');
    setSamples(maxSamples);
    setTransparent(background === 'transparent');
    // Snapshot the current frame for the preview.
    let cancelled = false;
    const id = requestAnimationFrame(() => {
      const engine = getEngine();
      const target = preview.current;
      if (!engine || !target) return;
      const source = engine.viewportSize;
      target.width = 480;
      target.height = Math.round((480 * source.height) / Math.max(1, source.width));
      void engine.captureImage().then(createImageBitmap).then(image => {
        if (!cancelled) target.getContext('2d')?.drawImage(image, 0, 0, target.width, target.height);
        image.close();
      }).catch(error => { if (!cancelled) showToast(`Could not capture preview: ${error.message}`, 'error'); });
    });
    return () => { cancelled = true; cancelAnimationFrame(id); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const dims = size === '1080p' ? [1920, 1080] : size === '2k' ? [2560, 1440] : size === '4k' ? [3840, 2160] : size === 'square' ? [2048, 2048] : size === 'custom' ? [Number(customWidth), Number(customHeight)] : [stats.width, stats.height];
  const maxDimension = getEngine()?.maxImageDimension ?? 8192;
  const validSize = size !== 'custom' || dims.every(value => validDimension(value, maxDimension));
  const exr = format === 'exr';
  const backend = useViewer(s => s.backend.name);
  const [temporal, setTemporal] = useState(true);
  const [filter, setFilter] = useState(DEFAULT_TEMPORAL_EXPORT);
  const reason = temporalUnavailable(backend, output, transparent);
  const useFilter = !!motion && !exr && !reason && temporal;
  const tooLarge = motion && (frames > MAX_FRAMES || exr && frames * dims[0] * dims[1] * 16 >= MAX_ARCHIVE_BYTES);
  const formatLabel = exr ? 'EXR' : 'PNG';
  const viewportExrUnavailable = exr && output !== 'final';
  const estimate = (exr || !VIEWER_AOVS.some(kind => kind === output)) && stats.msPerSample > 0 && validSize ? (stats.msPerSample * samples * frames * (dims[0] * dims[1])) / Math.max(1, stats.width * stats.height) / 1000 : 0;
  const busy = progress !== null || downloading;
  const traced = progress ? (progress.frame ?? 1) - 1 + progress.samples / Math.max(1, progress.target) : 0;
  const fraction = (progress?.filtered === undefined ? traced : (traced + progress.filtered) / 2) / (progress?.frames ?? 1);
  const close = () => {
    if (progress) getEngine()?.cancelExport();
    setUi({ exportOpen: false });
  };

  const render = async () => {
    const engine = getEngine();
    if (!engine) return;
    const options: ExportOptions = {width: dims[0], height: dims[1], samples, transparent, format};
    const shot = motion && useFilter ? {...motion, temporal: filter} : motion;
    setError('');
    if (movie && shot) {
      try { setVideo(await engine.renderVideo(options, shot, movie)); }
      catch (e) { if ((e as Error).name !== 'AbortError') setError((e as Error).message); }
      return;
    }
    await engine.exportImage(options, shot);
    setUi({exportOpen: false});
  };

  return (
    <ModalOverlay className="scrim" isOpen={open} onOpenChange={(v) => !v && close()} isDismissable={!busy}>
      <Modal className={video ? "dialog dialog--video" : "dialog"}>
        <Dialog aria-label="Export image">
          <Heading slot="title" className="dialog__title">{video ? "Video preview" : "Export"}
            <button className="icon-btn icon-btn--bare sm" aria-label="Close" onClick={close}><X size={14} /></button>
          </Heading>
          {video && <VideoPreview video={video} back={() => setVideo(undefined)} />}
          <div className="preview" style={video ? {display: 'none'} : undefined} data-checker={transparent || undefined}><canvas ref={preview} /></div>
          {video ? null : progress?.filtered !== undefined ? (
            <TemporalExportProgress progress={progress} fraction={fraction} cancel={close} />
          ) : <>
            <Field label="Render">
              <Segmented label="Render mode" value={mode} disabled={busy} onChange={changeMode} options={[
                {value: 'still', label: 'Still'}, {value: 'turntable', label: 'Turntable'},
                {value: 'clip', label: 'Scene clip', disabled: !duration}
              ]} />
            </Field>
            {motion && <>
              {mode === 'turntable' && <Scrub label="One revolution" value={seconds} min={1} max={60} step={1}
                unit="s" disabled={busy} onChange={setSeconds} />}
              <Scrub label="Frame rate" value={fps} min={1} max={60} step={1} unit="fps" disabled={busy} onChange={setFps} />
              <p className="hint">{mode === 'clip' ? `${clip} · ${duration?.toFixed(2)} s · ` : ''}{frames} frames · {(frames / fps).toFixed(2)} s{movie ? '' : ' · ZIP under 2 GiB'}</p>
            </>}
            <Field label="Format">
              {motion ? <Segmented label="Animation format" value={animationFormat} disabled={busy} onChange={setAnimationFormat} options={[
                {value: 'mp4', label: 'MP4', disabled: !canEncode}, {value: 'webm', label: 'WebM', disabled: !canEncode},
                {value: 'png', label: 'PNG ZIP'}, {value: 'exr', label: 'EXR ZIP'}
              ]} /> : <Segmented label="Image format" value={format} disabled={busy} onChange={setStillFormat} options={[
                { value: 'png', label: 'PNG' }, { value: 'exr', label: 'EXR' }
              ]} />}
            </Field>
            {motion && !canEncode && <p className="hint">Video encoding requires WebCodecs in a secure context.</p>}
            {movie && <p className="hint">{movie === 'mp4' ? 'H.264' : 'VP9 or VP8'} · Opaque video. Preview before saving.
              {dims.some(value => value % 2) ? ' Odd dimensions are padded to even pixels.' : ''}</p>}
            {exr && <p className="hint">EXR saves the 32-bit linear HDR beauty image before denoising, tone mapping and other display effects.</p>}
            {!motion && <>
              <button className="btn btn--wide" disabled={busy || stats.samples === 0 || viewportExrUnavailable} onClick={async () => {
                setDownloading(true);
                try {
                  await getEngine()?.downloadViewportImage(format);
                } finally {
                  setDownloading(false);
                }
              }}>
                <Download size={15} />{downloading ? 'Downloading…' : `Download viewport ${formatLabel}`}
              </button>
              <p className="hint">{viewportExrUnavailable ? 'Select Final output to download the viewport EXR.'
                : `Save the current ${stats.width} × ${stats.height} ${exr ? 'render' : 'image as displayed'} without re-rendering.`}</p>
            </>}
            <Field label="Size">
              <Segmented label="Image size" value={size} disabled={busy} onChange={setSize} options={[
                { value: 'viewport', label: 'Viewport' }, { value: '1080p', label: '1080p' },
                { value: '2k', label: '2K' }, { value: '4k', label: '4K' }, { value: 'square', label: 'Square' }, { value: 'custom', label: 'Custom' }
              ]} />
            </Field>
            {size === 'custom' && <div className="export-size">
              <label><span className="field-label">Width</span>
                <input className="text-input mono" type="number" min={1} max={maxDimension} step={1} value={customWidth} disabled={busy}
                  aria-invalid={!validDimension(dims[0], maxDimension)} onChange={(e) => setCustomWidth(e.currentTarget.value)} />
              </label>
              <label><span className="field-label">Height</span>
                <input className="text-input mono" type="number" min={1} max={maxDimension} step={1} value={customHeight} disabled={busy}
                  aria-invalid={!validDimension(dims[1], maxDimension)} onChange={(e) => setCustomHeight(e.currentTarget.value)} />
              </label>
            </div>}
            {tooLarge && <p className="hint hint--warn">Sequence too large. Reduce the frame rate, size or duration.</p>}
            {!validSize && <p className="hint hint--warn">Use whole numbers from 1 to {maxDimension}.</p>}
            <Scrub label="Samples" value={samples} min={1} max={16384} log disabled={busy} onChange={setSamples} />
            {motion && !exr && <>
              <Switch label="Temporal denoising" checked={useFilter} disabled={busy || !!reason} onChange={setTemporal}>
                <span className="field-label">Temporal denoising</span>
              </Switch>
              {reason && <p className="hint">{reason}</p>}
              {useFilter && <TemporalExportControls settings={filter} disabled={busy} onChange={setFilter} />}
            </>}
            {!exr && !useFilter && <Switch label="Denoise" checked={denoise} disabled={busy} onChange={(v) => setSettings({ denoise: v })}>
              <span className="field-label">Denoise</span>
            </Switch>}
            {!movie && <Switch label="Transparent background" checked={transparent} disabled={busy} onChange={setTransparent}>
              <span className="field-label">Transparent background</span>
            </Switch>}
            {error && <p role="alert" className="hint hint--warn">{error}</p>}
            {progress && (
              <div className="export-progress">
                <div className="progress"><i style={{width: `${fraction * 100}%`}} /></div>
                <span className="mono">{progress.frame && `Frame ${progress.frame}/${progress.frames} · `}
                  {progress.stage === 'encoder' ? 'Preparing encoder…' : progress.stage === 'finishing' ? 'Finishing video…'
                    : progress.stage === 'denoising' ? 'Denoising…' : `${progress.samples} / ${progress.target} spp`}</span>
              </div>
            )}
            <div className="actions">
              <span className="est mono">{validSize && `${dims[0]} × ${dims[1]}`}{estimate > 0 && !busy ? ` · ≈ ${Math.max(1, Math.round(estimate))} s` : ''}</span>
              <button className="btn" onClick={close}>{progress ? 'Cancel render' : 'Cancel'}</button>
              <button className="btn btn--primary" disabled={busy || !validSize || tooLarge} onClick={render}>
                {movie ? <Play size={15} /> : <Download size={15} />}
                {progress ? 'Rendering…' : movie ? 'Render video' : motion ? 'Render ZIP' : `Render ${formatLabel}`}
              </button>
            </div>
          </>}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
