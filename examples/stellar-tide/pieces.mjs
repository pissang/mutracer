import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { thickness, radius, poseRate } from './track.mjs';
import { lacquer, tint } from './enamel.mjs';
export const mat = (color, metalness = 0, roughness = 0.33) =>
  new T.MeshStandardMaterial({ color, roughness, metalness });
export const gold = mat(0xffb54a, 0.82, 0.24),
  ebony = mat(0x081525, 0.27, 0.29);
function pips(die) {
  const list = [];
  for (const side of [-1, 1]) {
    list.push(new T.BoxGeometry(0.002, 0.011, 0.389).translate(side * 0.0755, 0, 0));
    for (const h of [-1, 1]) {
      const n = h === 1 ? die : 7 - die;
      const mark = (r, c) => {
        list.push(
          new T.CylinderGeometry(0.032, 0.032, 0.002, 16)
            .rotateZ(Math.PI / 2)
            .translate(side * 0.0755, 0.237 * h + 0.118 * r, 0.118 * c)
        );
      };
      if (n % 2) mark(0, 0);
      if (n >= 2) {
        mark(1, 1);
        mark(-1, -1);
      }
      if (n >= 4) {
        mark(-1, 1);
        mark(1, -1);
      }
      if (n === 6) {
        mark(0, 1);
        mark(0, -1);
      }
    }
  }
  return mergeGeometries(list);
}
export function pieces(scene, tiles, data) {
  const lists = [];
  const batch = (indices, geo, material, tintAt) => {
    if (!indices.length) return;
    const mesh = new T.InstancedMesh(geo, material, indices.length);
    if (tintAt) indices.forEach((i, j) => mesh.setColorAt(j, new T.Color(tintAt(tiles[i], i))));
    scene.add(mesh);
    lists.push({ indices, mesh });
  };
  const ids = tiles.map((d, i) => i);
  const plain = ids.filter((i) => tiles[i].part !== 'mural'),
    picture = ids.slice(plain.length);
  const ceramic = mat(0xffffff, 0.085, 0.255);
  batch(
    plain.filter((i) => tiles[i].w === 0.5),
    new RoundedBoxGeometry(thickness, 1, 0.5, 2, 0.028),
    ceramic,
    tint
  );
  batch(
    plain.filter((i) => tiles[i].w !== 0.5),
    new RoundedBoxGeometry(thickness, 1, 0.79, 2, 0.028),
    gold
  );
  const dice = Array.from({ length: 6 }, (_, i) => pips(i + 1));
  const pearl = mat(0xffefce, 0.32, 0.28);
  for (const [die, g] of dice.entries())
    for (const dark of [false, true]) {
      batch(
        plain.filter((i) => i % 6 === die && new T.Color(tint(tiles[i], i)).g > 0.37 === dark),
        g,
        dark ? ebony : pearl
      );
    }
  batch(picture, new RoundedBoxGeometry(thickness, 1, 0.5, 1, 0.017), mat(0x12365a, 0.22, 0.32));
  batch(
    picture,
    new RoundedBoxGeometry(0.012, 0.984, 0.488, 1, 0.006).translate(-0.072, 0, 0),
    mat(0xffffff, 0.01, 0.59),
    (d) => lacquer(d.col, d.row)
  );
  const ball = new T.Group();
  const orb = new T.Mesh(new T.SphereGeometry(radius, 80, 48), mat(0xffb245, 0.88, 0.145));
  ball.add(orb);
  for (const z of [-0.185, -0.152, 0.152, 0.185]) {
    const band = new T.Mesh(
      new T.TorusGeometry(Math.sqrt(radius * radius - z * z), 0.0065, 10, 80),
      ebony
    );
    band.position.z = z;
    ball.add(band);
  }
  scene.add(ball);
  const p = new T.Vector3(),
    q = new T.Quaternion(),
    m = new T.Matrix4(),
    one = new T.Vector3(1, 1, 1);
  const stride = 7 * (tiles.length + 1);
  return (seconds) => {
    const offset = Math.min(Math.round(seconds * poseRate), data.length / stride - 1) * stride;
    for (const { mesh, indices } of lists) {
      for (let j = 0; j < indices.length; j++) {
        const start = offset + indices[j] * 7;
        m.compose(p.fromArray(data, start), q.fromArray(data, start + 3), one);
        mesh.setMatrixAt(j, m);
      }
      mesh.instanceMatrix.needsUpdate = true;
    }
    ball.position.fromArray(data, offset + tiles.length * 7);
    ball.quaternion.fromArray(data, offset + tiles.length * 7 + 3);
  };
}
