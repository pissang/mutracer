import type { ToneMapping, AgXLook } from '@meimu/mutracer';
import { AGX_LOOKS, resolveAgX } from '../../src/renderer/toneMapping';
export { AGX_RANGES } from '../../src/renderer/toneMapping';

const native = import.meta.env.MODE === 'native';
const options: { value: ToneMapping; label: string }[] = [
  { value: 'agx', label: 'AgX' },
  { value: 'agx-blender', label: 'AgX (Blender)' },
  { value: 'aces', label: 'ACES' },
  { value: 'cineon', label: 'Cineon' },
  { value: 'reinhard', label: 'Reinhard' },
  { value: 'linear', label: 'Linear' }
];
export const toneMappingValues: ToneMapping[] = [...options.map(o => o.value), 'agx-high-contrast'];
export const toneMappingOptions = options.filter(option => !native || option.value !== 'agx-blender');

export const agxLookOptions = (Object.keys(AGX_LOOKS) as AgXLook[]).map(value => ({
  value, label: value.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join(' ')
}));

export function viewerToneMapping(mode: ToneMapping, look: AgXLook) {
  const resolved = resolveAgX(mode, look);
  if (native && resolved.toneMapping === 'agx-blender') return resolveAgX('agx');
  return resolved;
}
