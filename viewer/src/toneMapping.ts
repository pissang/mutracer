import type { ToneMapping } from '@meimu/mutracer';
export { AGX_CONTRAST_RANGE } from '../../src/renderer/toneMapping';

export const supportsAgXContrast = import.meta.env.MODE !== 'native';
export const toneMappingOptions: { value: ToneMapping; label: string }[] = [
  { value: 'agx', label: 'AgX' },
  { value: 'aces', label: 'ACES' },
  { value: 'cineon', label: 'Cineon' },
  { value: 'reinhard', label: 'Reinhard' },
  { value: 'linear', label: 'Linear' }
];
export const toneMappingValues = toneMappingOptions.map(option => option.value);
