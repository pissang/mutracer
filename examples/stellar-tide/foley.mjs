// Dry contact foley. Each impact uses the recorded first dynamic contact
// and a few decaying resonances with randomized mode ratios and phases.
import { readFileSync, writeFileSync } from 'node:fs';
import * as T from 'three';
import { aim, duration } from './lens.mjs';
import { columns } from './track.mjs';
const { tiles } = JSON.parse(readFileSync('scratch/route.json'));
const fs = 48000,
  n = Math.round(fs * duration),
  out = new Float32Array(n * 2);
const camera = new T.PerspectiveCamera(30, 16 / 9, 0.025, 1000);
let seed = 11701;
function rand() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
}
const noise = () => rand() * 2 - 1;
function add(i, v, p) {
  out[2 * i] += v * Math.sqrt(1 - p);
  out[2 * i + 1] += v * Math.sqrt(p);
}
function strike(t, p, gain, rate, metal = false) {
  const start = Math.round(t * fs);
  const modes = metal
    ? [
        [422, 0.43, 0.05],
        [1615, 0.32, 0.092],
        [2845, 0.16, 0.093],
        [4512, 0.106, 0.12],
      ]
    : [
        [425, 0.44, 0.009],
        [1140, 0.34, 0.0066],
        [2387, 0.23, 0.0056],
        [3375, 0.15, 0.0041],
        [5180, 0.07, 0.0033],
      ];
  const span = metal ? 0.56 : 0.058;
  for (const [freq, vol, decay] of modes) {
    const w = (2 * Math.PI * freq * rate * (1 + 0.04 * noise())) / fs;
    const fade = Math.exp(-1 / (fs * decay));
    let v = gain * vol,
      phase = rand() * 6.28;
    for (let j = 0; j < fs * span; j++, v *= fade) {
      add(start + j, v * Math.sin(phase + w * j) * Math.min(1, j / 10), p);
    }
  }
  let low = 0;
  for (let j = 0; j < 0.018 * fs; j++) {
    low = 0.48 * low + 0.52 * noise();
    add(start + j, 0.71 * gain * low * Math.exp(-j / (0.00235 * fs)), p);
  }
}
for (const [i, d] of tiles.entries()) {
  const t = d.hit;
  aim(camera, t);
  camera.updateMatrixWorld();
  const ndc = new T.Vector3(d.x, d.y + 0.77, d.z).project(camera);
  const pan = T.MathUtils.clamp(0.5 + 0.33 * ndc.x + d.z * 0.019, 0.07, 0.93);
  const count = tiles.reduce((n, b) => n + (Math.abs(b.hit - t) < 0.044 ? 1 : 0), 0);
  const level = ((0.8 + 0.4 * rand()) * (d.w > 0.6 ? 1.3 : 1) * (t > 12 ? 0.93 : 1)) / Math.sqrt(count);
  const rate = (1 + 0.11 * noise()) * (d.w > 0.6 ? 0.83 : 1);
  strike(t + 0.0007 + rand() * 0.0026, pan, level, rate);
  if (i === 0) strike(t, 0.46, 0.85, 1, true);
  strike(d.time + 0.02 + 0.024 * rand(), pan, level * 0.38, rate * 0.76);
  if (d.col === columns - 1) {
    strike(d.time + 0.058 + rand() * 0.01, pan, level * 0.84, rate * 0.64);
  }
}
let rolling = 0,
  rumble = 0;
for (let i = 0; i < fs * tiles[0].hit; i++) {
  const t = i / fs;
  rolling = 0.78 * rolling + noise() * 0.22;
  rumble = 0.96 * rumble + rolling * 0.04;
  const bump = Math.sin(2 * Math.PI * 41 * t) ** 8;
  add(
    i,
    (rolling * 0.092 + rumble * 0.54) * (1 + 0.42 * bump) * Math.min(t / 0.042, 1),
    0.16 + 0.55 * t
  );
}
// Reflections off the table and walls, then a short stereo room tail.
for (const [delay, feedback] of [
  [0.009, 0.105],
  [0.0229, 0.16],
  [0.0381, 0.127],
  [0.0617, 0.109],
  [0.0843, 0.079],
  [0.113, 0.056],
  [0.157, 0.045],
  [0.219, 0.031],
  [0.327, 0.017],
]) {
  const dt = Math.round(delay * fs);
  let l = 0,
    r = 0;
  for (let i = dt; i < n; i++) {
    const j = 2 * (i - dt);
    l = 0.61 * l + 0.39 * out[j + 1];
    r = 0.61 * r + 0.39 * out[j];
    out[2 * i] += feedback * l;
    out[2 * i + 1] += feedback * r;
  }
}
let peak = 0;
for (let i = 0; i < out.length; i++) {
  out[i] = 0.87 * Math.tanh(1.04 * out[i]);
  peak = Math.max(peak, Math.abs(out[i]));
}
console.log({ samples: n, peak, contacts: tiles.length });
writeFileSync('scratch/foley.f32', Buffer.from(out.buffer));
