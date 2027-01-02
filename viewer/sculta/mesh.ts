// Kernel built from https://github.com/wrong-nebula/sculta/tree/v0.6.0 (MIT).
export type Job = {
  id: number;
  script: string;
  x?: number;
  y?: number;
  z?: number;
  rx?: number;
  rz?: number;
};

export type Part = {
  group: number;
  p: Float32Array;
  n: Float32Array;
  u?: Float32Array;
  i: Uint32Array;
};

export const meshBudget = 64 * 1024 * 1024;
const maxGroups = 4096;

type Kernel = {
  memory: WebAssembly.Memory;
  input(size: number): number;
  build(): number;
  result(): number;
};

// Sculta packs Y-up metres. Apply placement in Y-up millimetres, Z rotation first.
function place({p, n}: Part, {x = 0, y = 0, z = 0, rx = 0, rz = 0}: Job) {
  const cx = Math.cos(rx), sx = Math.sin(rx), cz = Math.cos(rz), sz = Math.sin(rz);
  for (let j = 0; j < p.length; j += 3) {
    const px = Math.fround(1000 * p[j]), py = Math.fround(1000 * p[j + 1]), pz = Math.fround(1000 * p[j + 2]);
    const height = Math.fround(sz * px + cz * py);
    p[j] = x + Math.fround(cz * px - sz * py);
    p[j + 1] = y + Math.fround(cx * height - sx * pz);
    p[j + 2] = z + Math.fround(sx * height + cx * pz);

    const a = n[j], b = n[j + 1], c = n[j + 2];
    const scale = 1 / (Math.sqrt(a * a + b * b + c * c) || 1);
    const vertical = sz * a + cz * b;
    n[j] = (cz * a - sz * b) * scale;
    n[j + 1] = (cx * vertical - sx * c) * scale;
    n[j + 2] = (sx * vertical + cx * c) * scale;
  }
}

// All views in a job share one transferable allocation, separate from WASM memory.
function decode(buffer: ArrayBuffer, job: Job) {
  const parts: Part[] = [];
  let offset = 0;
  while (offset < buffer.byteLength) {
    const [group, count, uvs, indices] = new Uint32Array(buffer, offset, 4);
    if (!count || (uvs && uvs !== count) || !indices || indices % 3 || parts.length >= maxGroups)
      throw Error('Invalid Sculta primitive');
    offset += 16;
    const p = new Float32Array(buffer, offset, 3 * count);
    offset += p.byteLength;
    const n = new Float32Array(buffer, offset, 3 * count);
    offset += n.byteLength;
    const u = uvs ? new Float32Array(buffer, offset, 2 * uvs) : undefined;
    offset += u?.byteLength ?? 0;
    const i = new Uint32Array(buffer, offset, indices);
    offset += i.byteLength;
    const part = {group, p, n, u, i};
    place(part, job);
    if (!p.every(Number.isFinite) || !n.every(Number.isFinite) || !i.every(index => index < count) || (u && !u.every(Number.isFinite)))
      throw Error('Invalid Sculta mesh attributes');
    parts.push(part);
  }
  return parts;
}

export function createModeler(module: WebAssembly.Module) {
  const kernel = new WebAssembly.Instance(module).exports as unknown as Kernel;
  const encoder = new TextEncoder();
  return (job: Job) => {
    const script = encoder.encode(job.script);
    const ptr = kernel.input(script.length);
    new Uint8Array(kernel.memory.buffer, ptr, script.length).set(script);
    const size = kernel.build();
    const start = kernel.result();
    const memory = kernel.memory.buffer;
    if (size < 0) throw Error(new TextDecoder().decode(new Uint8Array(memory, start, -size)));
    if (!size || size > meshBudget) throw Error('Invalid Sculta mesh size');
    const buffer = memory.slice(start, start + size);
    return {id: job.id, parts: decode(buffer, job)};
  };
}

export type Mesh = ReturnType<ReturnType<typeof createModeler>>;
