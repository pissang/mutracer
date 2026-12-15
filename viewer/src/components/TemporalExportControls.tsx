import { useState } from 'react';
import { TEMPORAL_PRESETS, temporalPreset, type TemporalExportSettings } from '../engine/temporalExport';
import { Scrub, Section, Select, Switch } from './ui/controls';

export function TemporalExportControls({settings, disabled, onChange}: {
  settings: TemporalExportSettings;
  disabled: boolean;
  onChange(settings: TemporalExportSettings): void;
}) {
  const [advanced, setAdvanced] = useState(false);
  const preset = temporalPreset(settings);
  const {historyRadius: {min, max}, postRadius} = settings;
  const patch = (values: Partial<TemporalExportSettings>) => onChange({...settings, ...values});
  const toggle = (label: string, key: 'stabilizeSparkle' | 'accumulateGuides' | 'reflectionMotion', inactive = false) =>
    <Switch label={label} checked={!inactive && settings[key]} disabled={disabled || inactive}
      onChange={value => patch({[key]: value})}><span className="field-label">{label}</span></Switch>;
  return <>
    <Select label="Denoising preset" prefix="Preset" value={preset?.value ?? 'custom'} disabled={disabled}
      options={preset ? TEMPORAL_PRESETS : [...TEMPORAL_PRESETS, {value: 'custom', label: 'Custom', disabled: true}]}
      onChange={value => {
        const selected = TEMPORAL_PRESETS.find(option => option.value === value);
        if (selected) patch(selected.settings);
      }} />
    <Section title="Advanced denoising" open={advanced} onOpenChange={setAdvanced}>
      <Scrub label="Min history" value={min} min={0} max={32} step={1} disabled={disabled}
        onChange={value => patch({historyRadius: {min: value, max: Math.max(max, value)}})} />
      <Scrub label="Max history" value={max} min={0} max={32} step={1} disabled={disabled}
        onChange={value => patch({historyRadius: {min: Math.min(min, value), max: value}})} />
      <Scrub label="Post radius" value={postRadius} min={0} max={3} step={1} disabled={disabled}
        onChange={value => patch(value ? {postRadius: value} : {postRadius: 0, stabilizationRadius: 0, stabilizeSparkle: false})} />
      <Scrub label="Stationary radius" value={settings.stabilizationRadius} min={0} max={32} step={1}
        disabled={disabled || !postRadius} onChange={stabilizationRadius => patch({stabilizationRadius})} />
      {toggle('Suppress sparkle', 'stabilizeSparkle', !postRadius)}
      {toggle('Accumulate guides', 'accumulateGuides', !max)}
      {toggle('Track reflections', 'reflectionMotion')}
      <Scrub label="History budget" unit="GiB" value={(settings.memoryBudget ?? 0) / 2 ** 30} min={0} max={64}
        step={1} disabled={disabled} onChange={value => patch({memoryBudget: value ? value * 2 ** 30 : undefined})} />
      <p className="hint">The budget can shorten the window. Set 0 for the full window without a memory cap.</p>
    </Section>
  </>;
}
