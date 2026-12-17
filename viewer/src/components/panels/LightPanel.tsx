import { Lightbulb, RotateCcw } from 'lucide-react';
import { useViewer } from '../../store';
import { getEngine } from '../../engine/ViewerEngine';
import { ColorField, Scrub, Section } from '../ui/controls';

const TYPES: Record<string, string> = {
  PointLight: 'Point light', SpotLight: 'Spot light', DirectionalLight: 'Directional light',
  RectAreaLight: 'Area light', AmbientLight: 'Ambient light', HemisphereLight: 'Hemisphere light'
};

/** The selected scene light. */
export function LightPanel() {
  const light = useViewer((s) => s.light);
  if (!light) return null;
  const set = (values: { intensity?: number; color?: string }, label: string, mergeKey?: string) =>
    getEngine()?.setLightValues(light.id, values, label, mergeKey);
  return (
    <div className="material-panel">
      <div className="mat-card">
        <i className="mat-ball" style={{ '--c': light.color } as React.CSSProperties} />
        <div>
          <strong>{light.name}</strong>
          <small>{TYPES[light.type] ?? light.type}</small>
        </div>
        <div className="mat-card__actions">
          <button className="icon-btn sm" title="Reset to loaded values" aria-label="Reset light" disabled={!light.edited}
            onClick={() => getEngine()?.resetLight(light.id)}>
            <RotateCcw size={13} />
          </button>
        </div>
      </div>
      <Section title="Light" icon={<Lightbulb size={14} />}>
        <ColorField label="Color" value={light.color} onChange={(color) => set({ color }, 'Light color', `light-color-${light.id}`)} />
        <Scrub label="Intensity" value={light.intensity} min={0} max={light.maxIntensity} step={light.maxIntensity / 1000}
          onChange={(intensity) => set({ intensity }, 'Light intensity', `light-intensity-${light.id}`)} />
      </Section>
    </div>
  );
}
