// Worker scripts are loaded from blob: URLs. Resolve the three assets in
// the document so the worker also works under a relative deployment base.
import glue from '../../usd-brep/native.mjs?url';
import wasm from '../../usd-brep/native.wasm?url';
import license from '../../usd-brep/LICENSE.txt?url';

export function usdBrep() {
  const absolute = (url: string) => new URL(url, document.baseURI).href;
  return { glue: absolute(glue), wasm: absolute(wasm), license: absolute(license) };
}
