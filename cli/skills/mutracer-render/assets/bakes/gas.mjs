// 2 m cube. Z up, X fastest. Solve velocity and smoke concentration in
// cell units, then export a single little-endian float32 field per frame.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { endianness } from 'node:os';
const [, , output, variant = 'block'] = process.argv;
if (!output || !['clear', 'block'].includes(variant) || endianness() !== 'LE')
  throw Error('Use node gas.mjs NEW_DIRECTORY [clear|block] on a little-endian host');
mkdirSync(output);
const n = 48,
  plane = n * n,
  size = n ** 3,
  strides = [1, n, plane],
  field = () => new Float32Array(size);
const solid = new Uint8Array(size),
  open = [],
  source = [];
const [X, Y, Z] = [field(), field(), field()];
for (let i = 0; i < size; i++) {
  const x = (X[i] = i % n),
    y = (Y[i] = Math.floor(i / n) % n),
    z = (Z[i] = Math.floor(i / plane));
  const dx = x + 0.5 - n / 2,
    dy = y + 0.5 - n / 2,
    dz = z + 0.5 - n / 2;
  if (
    Math.min(x, y, z, n - 1 - x, n - 1 - y, n - 1 - z) === 0 ||
    (variant === 'block' && Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) < 0.115 * n)
  )
    solid[i] = 1;
  else {
    open.push(i);
    if (dx * dx + dy * dy + (z - 5) ** 2 < 8) source.push(i);
  }
}
// Advect along the estimated incoming streamline. Sample the same velocity
// snapshot for all components. A solid cell supplies zero velocity and smoke.
let data = [field(), field(), field(), field()],
  next = data.map(field);
function sample(f, j, u, v, w) {
  const a = (1 - u) * f[j] + u * f[j + 1],
    b = (1 - u) * f[j + n] + u * f[j + n + 1];
  j += plane;
  const c = (1 - u) * f[j] + u * f[j + 1],
    d = (1 - u) * f[j + n] + u * f[j + n + 1];
  return (1 - w) * ((1 - v) * a + v * b) + w * ((1 - v) * c + v * d);
}
const bound = (x) => Math.max(0.5, Math.min(n - 1.5, x));
function advect() {
  for (const i of open) {
    const x = bound(X[i] - data[0][i]),
      y = bound(Y[i] - data[1][i]),
      z = bound(Z[i] - data[2][i]);
    const a = Math.floor(x),
      b = Math.floor(y),
      c = Math.floor(z),
      j = a + b * n + c * plane;
    for (let d = 0; d < 4; d++) next[d][i] = sample(data[d], j, x - a, y - b, z - c) * 0.998;
  }
  [data, next] = [next, data];
}
const div = field(),
  neighbors = new Uint8Array(size);
let p = field(),
  q = field();
for (const i of open) for (const h of strides) neighbors[i] += 2 - solid[i + h] - solid[i - h];
function project() {
  p.fill(0);
  for (const i of open) {
    div[i] =
      0.5 *
      (data[0][i + 1] -
        data[0][i - 1] +
        data[1][i + n] -
        data[1][i - n] +
        data[2][i + plane] -
        data[2][i - plane]);
  }
  for (let pass = 0; pass < 18; pass++) {
    for (const i of open)
      q[i] =
        (p[i + 1] + p[i - 1] + p[i + n] + p[i - n] + p[i + plane] + p[i - plane] - div[i]) / neighbors[i];
    [p, q] = [q, p];
  }
  for (const i of open)
    for (let j = 0; j < 3; j++) {
      const h = strides[j];
      data[j][i] = solid[i + h] || solid[i - h] ? 0 : data[j][i] - 0.5 * (p[i + h] - p[i - h]);
    }
}
const started = performance.now();
for (let frame = 1; frame <= 48; frame++) {
  for (let sub = 0; sub < 4; sub++) {
    advect();
    for (const i of source) {
      data[3][i] = 1;
      data[2][i] = 0.67;
      data[0][i] = 0.13 * Math.sin(0.29 * frame);
    }
    for (const i of open) data[2][i] += 0.043 * data[3][i];
    project();
  }
  writeFileSync(join(output, frame + '.raw'), data[3], { flag: 'wx' });
}
console.log({ variant, grid: n, frames: 48, fps: 24, ms: performance.now() - started });
