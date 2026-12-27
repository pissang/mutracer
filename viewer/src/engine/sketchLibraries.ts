// Sketches can request named dependencies, never supply executable URLs.
const rapier = {
  path: '@dimforge/rapier3d-compat@0.21.0/dist/rapier.mjs',
  integrity: 'sha256-AtxqTi//wBO6sI+7RPpo9QHYMDYV6a/kx9ia1O7doNA='
};
const cdns = ['https://cdn.jsdelivr.net/npm/', 'https://unpkg.com/'];

type RapierModule = { init(): Promise<void> };
export type SketchLibraries = { RAPIER?: RapierModule };

async function download() {
  const failures = [];
  for (const cdn of cdns) {
    try {
      const response = await fetch(cdn + rapier.path, {
        integrity: rapier.integrity, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.arrayBuffer();
    } catch (error) { failures.push(error); }
  }
  throw new AggregateError(failures, 'Unable to download verified Rapier from jsDelivr or UNPKG');
}

export function createSketchLibraries(importBytes: (bytes: ArrayBuffer) => Promise<RapierModule>) {
  let ready: Promise<RapierModule> | undefined;
  async function initialize() {
    const library = await importBytes(await download());
    await library.init();
    return library;
  }
  return async (requires: unknown = [], dependencies?: Map<string, string>): Promise<SketchLibraries> => {
    if (!Array.isArray(requires) || requires.some(name => name !== 'rapier'))
      throw new Error("Expected a sketch requires array containing only 'rapier'");
    if (!requires.length) return {};
    dependencies?.set(rapier.path, rapier.integrity);
    // A cancelled scene must not cancel a download shared with its replacement.
    ready ??= initialize().catch(error => { ready = undefined; throw error; });
    return { RAPIER: await ready };
  };
}
