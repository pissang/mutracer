import {readFileSync} from 'node:fs';
import {expect, it, vi} from 'vitest';
import {createModeler} from '../sculta/mesh';
import {loaders} from '../src/engine/sketchModule';

const wasm = new WebAssembly.Module(readFileSync(new URL('../sculta/sculta.wasm', import.meta.url)));
const box = {id: 7, script: 'units("mm")\npiece = box(10,20,30)'};

it('reuses the previous buffer space for modeling before growing WASM memory', () => {
  const {input, build, memory} = new WebAssembly.Instance(wasm).exports;
  if (typeof input !== 'function' || typeof build !== 'function' || !(memory instanceof WebAssembly.Memory))
    throw Error('Missing Sculta kernel exports');
  // Reserve space like a large previous result without constructing a huge mesh.
  input(8 * 1024 * 1024);
  const reserved = memory.buffer.byteLength;
  const script = new TextEncoder().encode(box.script + ' | subsurf(4)');
  const ptr = input(script.length);
  new Uint8Array(memory.buffer, ptr, script.length).set(script);
  expect(build()).toBeGreaterThan(0);
  expect(memory.buffer.byteLength).toBe(reserved);
});

it('exports the last part as Y-up millimetres and places positions and normals in Z then X order', () => {
  const model = createModeler(wasm);
  const {parts: [base]} = model(box);
  expect(base.i.length).toBe(36);
  expect(base.u).toBeUndefined();
  expect([0, 1, 2].map(axis => Math.max(...base.p.filter((_, j) => j % 3 === axis)))).toEqual([5, 15, 10]);
  const {parts: [placed]} = model({...box, rz: Math.PI / 2, rx: Math.PI / 2, x: 4, y: 5, z: 6});
  for (const [a, b, shift] of [[base.p, placed.p, [4, 5, 6]], [base.n, placed.n, [0, 0, 0]]] as const) {
    for (let j = 0; j < a.length; j += 3) {
      expect(b[j]).toBeCloseTo(-a[j + 1] + shift[0]);
      expect(b[j + 1]).toBeCloseTo(-a[j + 2] + shift[1]);
      expect(b[j + 2]).toBeCloseTo(a[j] + shift[2]);
    }
  }
});

it('preserves material slots, UVs and local indices in one transferable buffer', () => {
  const model = createModeler(wasm);
  const result = model({...box, script: box.script + ' | mat("body") | mat("lid", faces=top) | unwrap()'});
  expect(result.id).toBe(7);
  expect(result.parts.map(p => [p.group, p.i.length])).toEqual([[0, 30], [1, 6]]);
  const buffer = result.parts[0].p.buffer;
  const parts = structuredClone(result.parts, {transfer: [buffer]});
  expect(buffer.byteLength).toBe(0);
  for (const {p, n, i, u} of parts) {
    expect(p.length).toBe(n.length);
    expect(u?.length).toBe(2 * p.length / 3);
    expect(i.every(index => index < p.length / 3)).toBe(true);
    for (const attr of [p, n, i, u!]) expect(attr.buffer).toBe(parts[0].p.buffer);
  }
});

it('starts each job with a fresh scene, including after an error', () => {
  const model = createModeler(wasm);
  const before = model(box);
  expect(() => model({id: 8, script: 'next = piece | smooth(20)'})).toThrow();
  expect(() => model({id: 9, script: 'broken('})).toThrow(/line 1/);
  expect(model(box)).toEqual(before);
});

it('rejects invalid requests and expired sketches before downloading the kernel', async () => {
  const controller = new AbortController();
  const load = loaders('https://example.test/sketch.mjs', controller.signal);
  const request = vi.spyOn(globalThis, 'fetch');
  try {
    for (const jobs of [[], [box, box], [{...box, x: Infinity}], [{...box, script: 'x'.repeat(65537)}]])
      await expect(load.sculta(jobs, {size: 1})).rejects.toThrow(/Sculta/);
    for (const options of [{size: 5}, {size: 1, timeout: 30001}, {size: 1, interval: -1}])
      await expect(load.sculta([box], options)).rejects.toThrow(/options/);
    await expect(load.sculta([box], {size: 1, signal: AbortSignal.abort()})).rejects.toMatchObject({name: 'AbortError'});
    controller.abort();
    await expect(load.sculta([box])).rejects.toMatchObject({name: 'AbortError'});
    expect(request).not.toHaveBeenCalled();
  } finally { request.mockRestore(); }
});
