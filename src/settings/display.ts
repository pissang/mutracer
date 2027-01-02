import type Display from '../Display.js';
import type { DisplayFields } from '../Display.js';
import type { RenderTarget } from '../renderer/renderPipeline.js';
import type { ToneMappingParams } from '../renderer/RenderingPipeline.js';

type Descriptor<K extends keyof DisplayFields> = {
  key: K; default: Display[K]; kind: 'display'; backends: readonly 'webgpu'[];
  group: 'toneMapping' | 'bloom' | 'hdr' | 'channel' | 'catcher' | 'aov'; parameter: string;
};
const webgpu = ['webgpu'] as const;
export const displaySchema = {
  toneMapping: {key: 'toneMapping', default: 'agx', kind: 'display', backends: webgpu, group: 'toneMapping', parameter: 'toneMapping'},
  agxContrast: {key: 'agxContrast', default: 1, kind: 'display', backends: webgpu, group: 'toneMapping', parameter: 'agxContrast'},
  toneMappingExposure: {key: 'toneMappingExposure', default: 1, kind: 'display', backends: webgpu, group: 'toneMapping', parameter: 'exposure'},
  contrast: {key: 'contrast', default: 1, kind: 'display', backends: webgpu, group: 'toneMapping', parameter: 'contrast'},
  saturation: {key: 'saturation', default: 1, kind: 'display', backends: webgpu, group: 'toneMapping', parameter: 'saturation'},
  temperature: {key: 'temperature', default: 0, kind: 'display', backends: webgpu, group: 'toneMapping', parameter: 'temperature'},
  tint: {key: 'tint', default: 0, kind: 'display', backends: webgpu, group: 'toneMapping', parameter: 'tint'},
  vignette: {key: 'vignette', default: 0, kind: 'display', backends: webgpu, group: 'toneMapping', parameter: 'vignette'},
  bloomIntensity: {key: 'bloomIntensity', default: 0, kind: 'display', backends: webgpu, group: 'bloom', parameter: 'intensity'},
  bloomThreshold: {key: 'bloomThreshold', default: 1, kind: 'display', backends: webgpu, group: 'bloom', parameter: 'threshold'},
  bloomRadius: {key: 'bloomRadius', default: .6, kind: 'display', backends: webgpu, group: 'bloom', parameter: 'radius'},
  hdrOutputEnabled: {key: 'hdrOutputEnabled', default: false, kind: 'display', backends: ['webgpu'], group: 'hdr', parameter: 'enabled'},
  aovDepthRange: {key:'aovDepthRange',default:[0,10],kind:'display',backends:webgpu,group:'aov',parameter:'depthRange'},
  aovPositionScale: {key:'aovPositionScale',default:1,kind:'display',backends:webgpu,group:'aov',parameter:'positionScale'},
  aovMotionScale: {key:'aovMotionScale',default:16,kind:'display',backends:webgpu,group:'aov',parameter:'motionScale'},
  aovIdComponent: {key:'aovIdComponent',default:'object',kind:'display',backends:webgpu,group:'aov',parameter:'idComponent'},
  channel: {key: 'channel', default: 'final', kind: 'display', backends: webgpu, group: 'channel', parameter: 'channel'},
  shadowCatcherColor: {key: 'shadowCatcherColor', default: [0, 0, 0], kind: 'display', backends: webgpu, group: 'catcher', parameter: 'color'},
  shadowCatcherAlpha: {key: 'shadowCatcherAlpha', default: 1, kind: 'display', backends: webgpu, group: 'catcher', parameter: 'alpha'},
} satisfies {[K in keyof DisplayFields]-?: Descriptor<K>};
const fields = Object.values(displaySchema);
export function displaySettingsKey(display: Display) { return JSON.stringify([display.autoExposure,display.actualExposure,...fields.map(field => display[field.key])]); }
const filterFields = fields.filter(field => field.group !== 'channel' && field.group !== 'aov');
export function displayFilterSettingsKey(display: Display) { return JSON.stringify(filterFields.map(field => display[field.key])); }
export function applyDisplaySettings(display: Display, target: RenderTarget) {
  const groups = new Map<string, Record<string, unknown>>();
  for (const field of fields) {
    let values = groups.get(field.group);
    if (!values) groups.set(field.group, values = {});
    values[field.parameter] = field.key === 'toneMappingExposure' ? display.actualExposure : display[field.key];
  }
  target.setToneMappingParams(groups.get('toneMapping') as unknown as ToneMappingParams);
  target.setBloomParams(groups.get('bloom') as {intensity: number; threshold: number; radius: number});
  target.setHDROutputEnabled?.(groups.get('hdr')!.enabled as boolean);
  target.setOutput(groups.get('channel')!.channel as Display['channel']);
  target.setAovDisplayOptions?.(groups.get('aov') as unknown as import('../renderer/aovDisplay.js').AovDisplayOptions);
  target.setShadowCatcherParams(groups.get('catcher')!.color as Display['shadowCatcherColor'], groups.get('catcher')!.alpha as number);
}
