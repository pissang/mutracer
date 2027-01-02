import { GiB, type TemporalExportSettings } from '../engine/temporalExport';
import { Scrub } from './ui/controls';

export function TemporalExportControls({settings, disabled, onChange}: {
  settings: TemporalExportSettings;
  disabled: boolean;
  onChange(settings: TemporalExportSettings): void;
}) {
  return <>
    <Scrub label="Strength" value={settings.strength} min={0} max={1} step={0.05} disabled={disabled}
      title="Higher values flicker less on still surfaces, with more latency, memory and possible trails on moving content."
      onChange={strength => onChange({...settings, strength})} />
    <Scrub label="History budget" value={(settings.memoryBudget ?? 0) / GiB} min={0} max={64} step={1}
      unit=" GiB" disabled={disabled} title="GPU memory for temporal denoising. Set to 0 to use only device limits."
      onChange={value => onChange({...settings, memoryBudget: value ? value * GiB : undefined})} />
    {!settings.memoryBudget && <p className="hint hint--warn">No history budget. Large frames may exhaust GPU memory.</p>}
  </>;
}
