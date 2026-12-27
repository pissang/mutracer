import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mat, gold, ebony } from './pieces.mjs';
import { start, step, height, columns, pitch, lanes } from './track.mjs';
const tau = 2 * Math.PI;
export function buildStage(scene, { tiles, tracks, mural }) {
  const brass = mat(0xe6a553, 0.7, 0.32),
    gilt = mat(0xffda81, 0.55, 0.28),
    gun = mat(0x173246, 0.51, 0.32),
    slate = mat(0x0d2133, 0.12, 0.62),
    sea = mat(0x0a696d, 0.46, 0.26);
  const pale = mat(0xffeaca, 0.22, 0.26),
    rust = mat(0xab3218, 0.42, 0.22);
  const sets = new Map();
  const geo = (g, m, x, y, z) => {
    if (!sets.has(m)) sets.set(m, []);
    g.translate(x, y, z);
    sets.get(m).push(g.index ? g.toNonIndexed() : g);
  };
  const block = (m, x, y, z, l, h, w, angle = 0, r = 0) =>
    geo(
      (r ? new RoundedBoxGeometry(l, h, w, 2, r) : new T.BoxGeometry(l, h, w)).rotateY(-angle),
      m,
      x,
      y,
      z
    );
  const disc = (m, x, y, z, r, h) => geo(new T.CylinderGeometry(r, r, h, 112), m, x, y, z);
  const ring = (m, x, y, z, r, thick) =>
    geo(new T.TorusGeometry(r, thick, 8, 120).rotateX(Math.PI / 2), m, x, y, z);
  const ball = (m, x, y, z, r) => geo(new T.SphereGeometry(r, 36, 24), m, x, y, z);
  const line = (m, x, y, z, X, Z, w) =>
    block(m, (X + x) / 2, y, (Z + z) / 2, Math.hypot(X - x, Z - z), 0.007, w, Math.atan2(Z - z, X - x));
  const dial = (x, z, h, r, mode) => {
    disc(ebony, x, h / 2 - 0.025, z, r + 0.04, h + 0.04);
    disc(brass, x, h - 0.015, z, r, 0.04);
    disc(gun, x, h, z, r - 0.08, 0.06);
    disc(ebony, x, h + 0.03, z, r * 0.71, 0.028);
    ring(gold, x, h + 0.04, z, r * 0.72, 0.029);
    ring(brass, x, h + 0.05, z, r * 0.51, 0.012);
    for (let i = 0; i < 60; i++) {
      const a = (i * tau) / 60,
        l = i % 5 === 0 ? 0.159 : 0.072;
      block(
        i % 5 ? brass : gilt,
        x + (1 - l / 2 - 0.07) * r * Math.cos(a),
        h + 0.045,
        z + (1 - l / 2 - 0.07) * r * Math.sin(a),
        r * l,
        0.024,
        i % 5 ? 0.018 : 0.043,
        a
      );
    }
    for (let i = 0; i < 8; i++) {
      const a = (tau * i) / 8,
        r1 = r * (i % 2 ? 0.39 : 0.625),
        r2 = r * 0.115;
      for (const s of [-1, 1]) {
        const g = new T.BufferGeometry();
        const pts = [0, 0.082, 0, r1, 0, 0, r2, 0.015, s * r2];
        g.setAttribute('position', new T.Float32BufferAttribute(pts, 3));
        g.setAttribute('uv', new T.Float32BufferAttribute([0, 0, 1, 1, 1, 0], 2));
        g.setIndex(s > 0 ? [0, 2, 1] : [0, 1, 2]);
        g.computeVertexNormals();
        geo(g.rotateY(-a), s > 0 ? brass : gilt, x, h + 0.059, z);
      }
    }
    const a = (x + z) * 0.97;
    ball(mode, x, h + 0.095, z, r * 0.21);
    ball(pale, x + Math.cos(a) * r * 0.51, h + 0.132, z + Math.sin(a) * r * 0.51, 0.105);
  };
  block(slate, 6, -0.48, 0, 190, 0.72, 120);
  block(ebony, 6, -0.32, 0, 89, 0.63, 23.5, 0, 0.26);
  block(gun, 6, -0.12, 0, 88.7, 0.234, 23.17, 0, 0.1);
  block(slate, 6, -0.043, 0, 88.25, 0.086, 22.75, 0, 0.04);
  for (const s of [-1, 1]) {
    for (const dz of [10.73, 11.13]) block(brass, 6, 0.001, s * dz, 87.1, 0.006, 0.028);
    for (let i = -37; i <= 49; i++) block(brass, i, 0.005, s * 10.92, 0.026, 0.01, i % 5 ? 0.11 : 0.29);
  }
  block(gun, start - 5, height / 2, 0, 10 + step, height, 1.4, 0, 0.047);
  for (const s of [-1, 1]) {
    for (const h of [height - 0.14, 0.21]) block(gold, start - 5, h, s * 0.7, 10 + step, 0.054, 0.025);
    block(gilt, start - 5, height + 0.001, s * 0.541, 10 + step, 0.006, 0.038);
    for (let i = 0; i < 20; i++)
      block(brass, start - 9.9 + i * 0.5, height + 0.002, s * 0.616, 0.023, 0.007, 0.089);
  }
  for (const [k, strip] of tracks.entries()) {
    const s = k * 2 - 1;
    for (const [j, d] of strip.entries()) {
      const { x, y, z, angle: a } = d;
      const w = j < 3 || j > 83 ? 0.593 : Math.abs(z) < 0.52 ? 0.715 : 1.018;
      const len = (j >= 3 && j < 10) || (j >= 34 && j < 52) || (j >= 77 && j < 84) ? 0.615 : 0.565;
      if (y > 0) {
        block(gun, x, y - 0.096, z, len, 0.19, w, a, 0.014);
        block(brass, x, y - 0.181, z, len + 0.003, 0.053, w + 0.013, a);
        if (y > 0.24 && j % 3 === 0) {
          const h = y - 0.192;
          disc(ebony, x, h / 2, z, 0.216, h);
          disc(brass, x, 0.052, z, 0.318, 0.106);
          disc(gold, x, h - 0.054, z, 0.245, 0.09);
        }
      }
      for (const edge of [-1, 1]) {
        const off = edge * (w / 2 - 0.063);
        block(brass, x - off * Math.sin(a), y + 0.001, z + off * Math.cos(a), len, 0.007, 0.024, a);
      }
    }
    dial(-19.575, 4.53 * s, 1.12, 2.17, s > 0 ? rust : sea);
    dial(-10.075, 4.53 * s, 0.31, 2.17, s > 0 ? rust : sea);
    dial(-27.8, 5.3 * s, 0.17, 3.61, s > 0 ? sea : rust);
    dial(-0.98, 6.8 * s, 0.09, 2.74, s > 0 ? sea : rust);
    for (const r of [3.8, 4.1, 4.7]) ring(brass, -27.8, 0.004, 5.3 * s, r, 0.015);
    ring(brass, -0.98, 0.004, 6.8 * s, 3.2, 0.021);
  }
  for (let l = 0; l < 5; l++) {
    const rows = Object.values(
      Object.groupBy(
        tiles.filter((d) => d.part === 'fork' + l),
        (d) => d.lane
      )
    );
    for (const row of rows) {
      for (let i = 1; i < row.length; i++) {
        const a = row[i - 1],
          b = row[i];
        line(brass, a.x, 0.002, a.z, b.x, b.z, 0.037);
      }
      const d = row.at(-1);
      if (l < 4) ring(gilt, d.x, 0.006, d.z, 0.476, 0.025);
    }
  }
  for (const x of [-3.65, -1.275]) for (const r of [0.57, 0.68]) ring(gilt, x, 0.007, 0, r, 0.02);
  const mid = mural + (step * (columns - 1)) / 2 + 0.25;
  // A transit chart between the opened branches.
  for (const r of [1.62, 1.72, 2.68, 3.42]) {
    ring(brass, 8, 0.004, 0, r, 0.014);
  }
  for (let i = 0; i < 48; i++) {
    const a = (tau * i) / 48;
    block(
      gilt,
      8 + 1.9 * Math.cos(a),
      0.006,
      1.9 * Math.sin(a),
      i % 4 === 0 ? 0.22 : 0.089,
      0.011,
      0.024,
      a
    );
  }
  disc(gun, 8, 0.012, 0, 1.53, 0.021);
  disc(gold, 8, 0.03, 0, 0.91, 0.035);
  disc(ebony, 8.19, 0.053, -0.08, 0.821, 0.027);
  for (const [r, a, m] of [
    [2.68, 0.17, rust],
    [3.42, 2.87, sea],
    [2.68, -1.99, pale],
  ]) {
    ball(m, 8 + r * Math.cos(a), 0.056, r * Math.sin(a), 0.184);
  }
  for (const [x, z, r] of [
    [8.33, -0.04, 0.28],
    [8.68, 0.3, 0.115],
    [8.08, 0.65, 0.079],
    [12.71, 0, 0.27],
    [14.1, 4.82, 0.27],
    [14.1, -4.82, 0.27],
    [4.2, -7.8, 0.29],
    [4.2, 7.8, 0.29],
  ]) {
    for (const ax of [0, Math.PI / 2]) block(gilt, x, 0.078, z, r * 2, 0.016, r * 0.21, ax);
    block(gilt, x, 0.081, z, r * 0.7, 0.02, r * 0.7, Math.PI / 4);
  }
  for (const s of [-1, 1]) {
    for (const f of [0, 0.25]) {
      block(
        gilt,
        mid,
        0.006,
        s * ((pitch * lanes) / 2 + 0.2 + f),
        columns * step + 1.62 + 2 * f,
        0.015,
        0.047
      );
      block(
        gilt,
        mid + s * ((columns * step) / 2 + 0.81 + f),
        0.006,
        0,
        0.047,
        0.015,
        lanes * pitch + 0.4 + 2 * f
      );
    }
    for (const e of [-1, 1])
      block(
        gold,
        mid + e * ((columns * step) / 2 + 0.935),
        0.013,
        s * ((pitch * lanes) / 2 + 0.325),
        0.4,
        0.024,
        0.4,
        Math.PI / 4
      );
  }
  for (const [m, gs] of sets) {
    const mesh = new T.Mesh(mergeGeometries(gs), m);
    scene.add(mesh);
  }
  scene.background = new T.Color(0x253351);
  scene.add(new T.AmbientLight(0xcbe2ff, 0.43));
  for (const [x, y, z, color, power, w, h] of [
    [-22, 12, -9, 0xffdab1, 19, 21, 7],
    [-26, 7, 12, 0xb9e3ff, 10, 18, 6],
    [-37, 5, 3, 0xffeca1, 4, 4, 6],
    [5, 16, 4, 0xffdeb2, 14, 24, 12],
    [7, 8, -14, 0x9feaff, 11, 27, 4],
    [47, 17, -8, 0xffefdb, 18, 22, 12],
    [26, 12, 12, 0xaadaff, 9, 26, 8],
  ]) {
    const light = new T.RectAreaLight(color, power, w, h);
    light.position.set(x, y, z);
    light.lookAt(x + 1, 0, 0);
    scene.add(light);
  }
}
