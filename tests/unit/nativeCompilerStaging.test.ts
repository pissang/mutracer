import {posix, win32} from 'node:path';
import {expect, it} from 'vitest';
import {shouldStageNativeSource} from '../../native/scripts/compiler.mjs';

it.each([
  {platform: 'Windows', join: win32.join, checkout: 'C:\\dev\\.cache\\mutracer'},
  {platform: 'POSIX', join: posix.join, checkout: '/dev/.cache/mutracer'},
])('stages native compiler inputs under a dotted $platform checkout path', ({join, checkout}) => {
  expect(shouldStageNativeSource(join(checkout, 'native'))).toBe(true);
  expect(shouldStageNativeSource(join(checkout, 'native', 'src'))).toBe(true);
  expect(shouldStageNativeSource(join(checkout, 'native', 'src', 'scene-core.ts'))).toBe(true);
  expect(shouldStageNativeSource(join(checkout, 'native', 'src', 'render-core-profile.json'))).toBe(true);
  expect(shouldStageNativeSource(join(checkout, 'native', 'host', 'Cargo.toml'))).toBe(false);
  expect(shouldStageNativeSource(join(checkout, 'native', 'toolchain', 'node_modules', 'package.json'))).toBe(false);
});
