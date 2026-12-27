import * as T from 'three';
export const fps = 30,
  duration = 18.6;
export const cuts = [1.9, 4.7, 6.6, 8.6, 12.1, 13.9];
export function aim(c, t) {
  let v;
  const blend = (a, b, u) => a.map((n, i) => n + (b[i] - n) * u);
  const a = cuts.findLastIndex((x) => x <= t) + 1;
  const t0 = cuts[a - 1] ?? 0,
    t1 = cuts[a] ?? duration;
  const u = (t - t0) / (t1 - t0);
  // target xyz, vertical field width, azimuth from south, elevation, vertical field angle
  switch (a) {
    case 0:
      v = blend([-33.9, 2.08, 0, 2.31, -30, 22, 32], [-25.05, 2.0, 0, 3.52, -26, 31, 32], u ** 1.23);
      break;
    case 1:
      v = blend([-20.3, 1.1, 0, 19.55, -9, 60, 27], [-14.8, 1.1, 0, 19.7, 1, 69, 27], u);
      break;
    case 2:
      v = blend([-14.3, 1.89, 2.49, 5.36, -27, 30, 35], [-7.23, 1.08, 7.0, 4.95, 26, 28, 35], u);
      v[2] += Math.sin(u * Math.PI) * 1.42;
      break;
    case 3:
      v = blend([-6.96, 0.71, 0, 14.4, -7, 67, 30], [0.3, 0.43, 0, 6.15, -33, 38, 30], u);
      break;
    case 4:
      v = blend([4.52, 0.4, 0, 14.4, 12, 61, 30], [15.95, 0.3, 0.68, 23.6, 16, 62, 30], u);
      break;
    case 5:
      v = blend([21.41, 0.5, 1.1, 5.6, 32, 28, 28], [32.15, 0.48, 1.8, 7.91, 24, 34, 28], u);
      break;
    default:
      v = blend(
        [33.6, 0.3, 0.84, 18.45, 5, 52, 24],
        [34.49, 0.16, 0.45, 21.71, 0, 76, 24],
        1 - (1 - u) ** 2.4
      );
  }
  const [x, y, z, h, az, alt, fov] = v;
  const rad = Math.PI / 180;
  const offset = new T.Vector3().setFromSphericalCoords(
    h / (2 * Math.tan((fov * rad) / 2)),
    (90 - alt) * rad,
    az * rad
  );
  c.fov = fov;
  c.position.set(x, y, z).add(offset);
  c.lookAt(x, y, z);
  c.updateProjectionMatrix();
}
