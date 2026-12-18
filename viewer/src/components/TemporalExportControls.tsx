import type { TemporalExportSettings } from '../engine/temporalExport';
import { Scrub } from './ui/controls';

export function TemporalExportControls({settings, disabled, onChange}: {
  settings: TemporalExportSettings;
  disabled: boolean;
  onChange(settings: TemporalExportSettings): void;
}) {
  return <Scrub label="Strength" value={settings.strength} min={0} max={1} step={0.05} disabled={disabled}
    title="Higher values flicker less on still surfaces, with more latency, memory and possible trails on moving content."
    onChange={strength => onChange({...settings, strength})} />;
}
