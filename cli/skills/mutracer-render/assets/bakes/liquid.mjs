// A small falling water column. Lengths in particle spacings during the solve.
// Position-based incompressibility, free surface and box collision projection.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [, , output, resolution = '88'] = process.argv;
const grid = Number(resolution);
if (!output || ![40, 88].includes(grid)) throw Error('Use node liquid.mjs NEW_DIRECTORY [40|88]');
mkdirSync(output);
const nx = 12,
  ny = 15,
  nz = 10,
  N = nx * ny * nz,
  spacing = 0.064,
  H = 1.9,
  dt = 1 / 144;
const vec = () => new Float64Array(3 * N);
const x = vec(),
  old = vec(),
  v = vec(),
  dp = vec(),
  lambda = new Float64Array(N);
const high = [14, 29, 11],
  low = [-14, 0.48, -11];
for (let i = 0; i < N; i++) {
  x[i * 3] = (i % nx) - 8.5;
  x[i * 3 + 1] = (Math.floor(i / nx) % ny) + 6 + 0.045 * Math.sin(i * 27);
  x[i * 3 + 2] = Math.floor(i / nx / ny) - 4.5;
  v[i * 3] = 6;
}
const cell = (p) =>
  Math.floor((x[p] + 32) / H) + 32 * Math.floor((x[p + 1] + 8) / H) + 1024 * Math.floor((x[p + 2] + 32) / H);
const heads = new Int32Array(32768),
  next = new Int32Array(N);
const offsets = [];
for (let i = -1; i <= 1; i++)
  for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) offsets.push(i + 32 * j + 1024 * k);
const weight = (r2) => Math.max(0, 1 - r2 / (H * H)) ** 3;
let rho = 0;
for (let i = -2; i <= 2; i++)
  for (let j = -2; j <= 2; j++) for (let k = -2; k <= 2; k++) rho += weight(i * i + j * j + k * k);
const edges = new Int32Array(2 * N * 64),
  grad = new Float64Array(N * 64),
  weights = grad.slice(),
  gradSum = vec(),
  density = lambda.slice();
const clamp = (t, i) => Math.max(low[i % 3], Math.min(high[i % 3], t));
function step() {
  old.set(x);
  for (let i = 0; i < x.length; i++) {
    if (i % 3 === 1) v[i] -= (dt * 9.81) / spacing;
    x[i] = clamp(x[i] + v[i] * dt, i);
  }
  let pairs = 0;
  for (let iter = 0; iter < 4; iter++) {
    heads.fill(-1);
    gradSum.fill(0);
    density.fill(1 / rho);
    lambda.fill(0.012);
    pairs = 0;
    for (let i = 0; i < N; i++) {
      const p = i * 3,
        c = cell(p);
      for (const offset of offsets)
        for (let j = heads[c + offset]; j >= 0; j = next[j]) {
          const q = j * 3,
            dx = x[p] - x[q],
            dy = x[p + 1] - x[q + 1],
            dz = x[p + 2] - x[q + 2];
          const r2 = dx * dx + dy * dy + dz * dz;
          if (r2 >= H * H) continue;
          const w = weight(r2) / rho,
            g = (-6 / (H * H * rho)) * (1 - r2 / (H * H)) ** 2;
          density[i] += w;
          density[j] += w;
          lambda[i] += g * g * r2;
          lambda[j] += g * g * r2;
          for (let a = 0; a < 3; a++) {
            const d = (x[p + a] - x[q + a]) * g;
            gradSum[p + a] += d;
            gradSum[q + a] -= d;
          }
          edges[2 * pairs] = i;
          edges[2 * pairs + 1] = j;
          grad[pairs] = g;
          weights[pairs++] = w;
        }
      next[i] = heads[c];
      heads[c] = i;
    }
    if (pairs > grad.length) throw Error('overflow');
    for (let i = 0; i < N; i++) {
      const p = 3 * i;
      lambda[i] =
        -Math.max(0, density[i] - 1) /
        (lambda[i] + gradSum[p] ** 2 + gradSum[p + 1] ** 2 + gradSum[p + 2] ** 2);
    }
    dp.fill(0);
    for (let e = 0; e < pairs; e++) {
      const i = edges[2 * e],
        j = edges[2 * e + 1],
        p = 3 * i,
        q = 3 * j;
      const scale = 0.45 * (lambda[i] + lambda[j] - 0.006 * (weights[e] * rho) ** 4) * grad[e];
      for (let a = 0; a < 3; a++) {
        const d = (x[p + a] - x[q + a]) * scale;
        dp[p + a] += d;
        dp[q + a] -= d;
      }
    }
    for (let i = 0; i < x.length; i++) x[i] = clamp(x[i] + dp[i], i);
  }
  for (let i = 0; i < x.length; i++) v[i] = (x[i] - old[i]) / dt;
  dp.fill(0);
  for (let e = 0; e < pairs; e++)
    for (let a = 0; a < 3; a++) {
      const p = 3 * edges[2 * e] + a,
        q = 3 * edges[2 * e + 1] + a;
      const f = weights[e] * (0.11 * (v[q] - v[p]) + 0.45 * (x[q] - x[p]));
      dp[p] += f;
      dp[q] -= f;
    }
  for (let i = 0; i < x.length; i++) v[i] = 0.998 * (v[i] + dp[i]);
}
// Average edge crossings inside each intersected cell. Connect adjacent cells on sign-changing edges.
function surface(n) {
  const field = new Float32Array(n ** 3),
    ids = new Int32Array(n ** 3).fill(-1),
    unit = 36 / n;
  const R = 2.05,
    axes = [1, n, n * n],
    verts = [],
    faces = [];
  for (let p = 0; p < x.length; p += 3) {
    const a = x[p] + 18,
      b = x[p + 1] + 3.5,
      c = x[p + 2] + 18;
    for (let k = Math.ceil((c - R) / unit); k <= (c + R) / unit; k++)
      for (let j = Math.ceil((b - R) / unit); j <= (b + R) / unit; j++)
        for (let i = Math.ceil((a - R) / unit); i <= (a + R) / unit; i++) {
          const w = 1 - ((i * unit - a) ** 2 + (j * unit - b) ** 2 + (k * unit - c) ** 2) / (R * R);
          if (w > 0) field[i + n * (j + n * k)] += w * w * w;
        }
  }
  const corners = [0, 1, n, n + 1, n * n, n * n + 1, n * n + n, n * n + n + 1],
    iso = 1.9;
  for (let k = 1; k < n - 1; k++)
    for (let j = 1; j < n - 1; j++)
      for (let i = 1; i < n - 1; i++) {
        const o = i + n * (j + n * k);
        let mask = 0;
        for (let c = 0; c < 8; c++) if (field[o + corners[c]] > iso) mask |= 1 << c;
        if (mask === 0 || mask === 255) continue;
        const point = [0, 0, 0];
        let total = 0;
        for (let a = 0; a < 3; a++)
          for (let c = 0; c < 8; c++) {
            if (c & (1 << a)) continue;
            const index = o + corners[c],
              u = field[index],
              v = field[index + axes[a]];
            if (u > iso === v > iso) continue;
            total++;
            for (let d = 0; d < 3; d++) point[d] += (c >> d) & 1;
            point[a] += (iso - u) / (v - u);
          }
        const m = (ids[o] = verts.length / 3);
        verts.push(
          (unit * (i + point[0] / total) - 18) * spacing,
          Math.max(0.001, (unit * (j + point[1] / total) - 3.5) * spacing),
          (unit * (k + point[2] / total) - 18) * spacing
        );
        for (let a = 0; a < 3; a++) {
          if (field[o] > iso === field[o + axes[a]] > iso) continue;
          const s = axes[(a + 1) % 3],
            t = axes[(a + 2) % 3],
            b = ids[o - s],
            c = ids[o - s - t],
            d = ids[o - t];
          if (Math.min(b, c, d) < 0) throw Error('open boundary');
          if (field[o] > iso) faces.push(m, b, c, m, c, d);
          else faces.push(m, d, c, m, c, b);
        }
      }
  const data = new ArrayBuffer(8 + 4 * (verts.length + faces.length));
  new Uint32Array(data, 0, 2).set([verts.length / 3, faces.length / 3]);
  new Float32Array(data, 8, verts.length).set(verts);
  new Uint32Array(data, 8 + 4 * verts.length).set(faces);
  return new Uint8Array(data);
}
let sim = 0,
  mesh = 0;
for (let frame = 0; frame < 48; frame++) {
  const start = performance.now();
  if (frame) for (let i = 0; i < 6; i++) step();
  sim += performance.now() - start;
  const t = performance.now(),
    data = surface(grid);
  mesh += performance.now() - t;
  writeFileSync(join(output, frame + 1 + '.bin'), data, { flag: 'wx' });
}
console.log({ particles: N, frames: 48, fps: 24, grid, solverMs: sim, meshMs: mesh });
