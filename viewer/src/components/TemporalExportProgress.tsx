import { useEffect, useState } from 'react';
import type { ViewerState } from '../store';

type Progress = NonNullable<ViewerState['export']>;

export function temporalPlanStatus(plan: NonNullable<Progress['temporalPlan']>) {
  const {historyRadius: {min, max}, postRadius, stabilizationRadius = 0, reflectionMotion} = plan;
  const history = min === max ? min : `${min}–${max}`;
  return `History ${history} · Post ${postRadius} · Stabilization ${stabilizationRadius} · Reflection motion ${reflectionMotion ? 'on' : 'off'}`;
}

export function temporalStatus({frame = 1, frames = 1, filtered = 0, samples, target, firstOutput, stage}: Progress) {
  if (stage === 'finishing' || filtered === frames) return 'Finishing export…';
  if (stage === 'filtering' || samples >= target && firstOutput && frame >= firstOutput) {
    return `Filtering and encoding frame ${filtered + 1} of ${frames}`;
  }
  if (frame === 1 && !samples) return 'Preparing the first frame…';
  if (frame === 1 && samples >= target && !firstOutput) return 'Preparing temporal denoising…';
  if (samples >= target) return 'Building temporal history…';
  return `Rendering frame ${frame} of ${frames} · ${samples}/${target} spp`;
}

export function TemporalExportProgress({progress, fraction, cancel}: {
  progress: Progress;
  fraction: number;
  cancel(): void;
}) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const timer = setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  const {frame = 1, frames, filtered, samples, target, firstOutput} = progress;
  const rendered = samples >= target ? frame : frame - 1;
  return <>
    <div className="step" data-active>
      <i className="dot" aria-hidden />
      <b>{temporalStatus(progress)}</b>
      <span className="mono">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
    </div>
    <div className="export-progress">
      <div className="progress" role="progressbar" aria-label="Animation export" aria-valuenow={Math.floor(fraction * 100)}>
        <i style={{width: `${fraction * 100}%`}} />
      </div>
      <span className="mono">{rendered}/{frames} rendered · {filtered} encoded</span>
    </div>
    {progress.temporalPlan && <p className="hint" role="status">
      {temporalPlanStatus(progress.temporalPlan)}
    </p>}
    {progress.temporalPlan?.reduced && <p className="hint hint--warn" role="alert">
      GPU limits reduced temporal denoising. Try a lower resolution or raise the history budget if memory allows.
    </p>}
    {!filtered && (!firstOutput || rendered < firstOutput) && <p className="hint" role="status">
      {firstOutput
        ? `Temporal denoising uses neighboring frames. Expect the first output after frame ${firstOutput}.`
        : 'The first frame can take longer while the GPU prepares shaders and loads the denoising model.'}
    </p>}
    <div className="actions"><button className="btn" onClick={cancel}>Cancel render</button></div>
  </>;
}
