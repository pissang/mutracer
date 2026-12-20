import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import { viewerArchiveName } from '../native/scripts/platform.mjs';
import { sdkVersion } from '../native/scripts/sdk-cmake.mjs';

const repoRoot = path.resolve(__dirname, '..');
const nativeVersion = sdkVersion(readFileSync(path.join(repoRoot, 'native/host/Cargo.toml'), 'utf8'));
const nativeRelease = `https://github.com/pissang/mutracer/releases/download/native-v${nativeVersion}`;

/** The home page. `npm run build:site` builds it together with the viewer and the examples. */
export default defineConfig({
  root: __dirname,
  base: './',
  define: {
    __NATIVE_VIEWER_DOWNLOADS__: JSON.stringify({
      macos: `${nativeRelease}/${viewerArchiveName(nativeVersion, 'macos-arm64')}`,
      linux: `${nativeRelease}/${viewerArchiveName(nativeVersion, 'linux-x64')}`,
      windows: `${nativeRelease}/${viewerArchiveName(nativeVersion, 'windows-x64')}`
    })
  },
  server: {
    host: true,
    port: 3013,
    fs: { allow: [repoRoot] }
  },
  build: {
    outDir: path.join(repoRoot, 'dist-site'),
    emptyOutDir: true,
    target: 'es2022'
  }
});
