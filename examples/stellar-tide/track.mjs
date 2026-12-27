export const radius = 0.386,
  poseRate = 60;
export const thickness = 0.15,
  width = 0.5,
  step = 0.475,
  pitch = 0.596,
  height = 1.65;
export const columns = 60,
  lanes = 32,
  start = -26;
export function route() {
  const tiles = [],
    tracks = [];
  const add = (x, z, y, angle, part, w = width, extra = {}) => {
    const d = { x, z, y, angle, part, w, ...extra };
    tiles.push(d);
    return d;
  };
  for (let i = -12; i <= 0; i++) add(start + i * step, 0, height, 0, 'gate', i === 0 ? 0.79 : 0.5);
  let join;
  for (const side of [-1, 1]) {
    const strip = [];
    let x = start + step,
      z = 0.302,
      theta = 0;
    const place = () => {
      strip.push(add(x, z * side, height, theta * side, side < 0 ? 'north' : 'south'));
    };
    place();
    function arc(radius, turn) {
      const n = Math.round((Math.abs(turn) * radius) / step);
      for (let i = 0; i < n; i++) {
        const a = theta + turn / n;
        x += Math.sign(turn) * radius * (Math.sin(a) - Math.sin(theta));
        z -= Math.sign(turn) * radius * (Math.cos(a) - Math.cos(theta));
        theta = a;
        place();
      }
    }
    function straight(n) {
      for (let i = 0; i < n; i++) {
        x += step * Math.cos(theta);
        z += step * Math.sin(theta);
        place();
      }
    }
    straight(2);
    arc(2, Math.PI / 2);
    straight(5);
    arc(3, -Math.PI);
    straight(3);
    arc(1.75, Math.PI);
    straight(3);
    arc(3, -Math.PI);
    straight(5);
    arc(2, Math.PI / 2);
    straight(2);
    for (let i = 0; i < strip.length; i++)
      strip[i].y = height * Math.min(1, (strip.length - 1 - i) / 44);
    tracks.push(strip);
    join = x + step;
  }
  for (let i = 0; i <= 5; i++)
    add(join + i * step, 0, 0, 0, 'union', i === 0 || i === 5 ? 0.79 : width);
  let x = join + 5 * step,
    centers = [0];
  const levels = [];
  // A wide tile starts two lanes. Keep the tangent parallel to X at every fork.
  for (let level = 0; level < 5; level++) {
    const offset = (pitch * 8) / 2 ** level;
    const spread = offset - pitch / 2;
    const n = [18, 10, 6, 3, 2][level];
    const dx = [0.4, 0.42, 0.44, 0.46, 0.47][level];
    const next = [];
    for (const c of centers)
      for (const side of [-1, 1]) {
        const dst = c + side * offset;
        next.push(dst);
        for (let j = 0; j <= n; j++) {
          const u = j / n;
          const ease = u - Math.sin(2 * Math.PI * u) / (2 * Math.PI);
          const lean = Math.atan2(side * spread * (1 - Math.cos(2 * Math.PI * u)), n * dx);
          add(
            x + step + j * dx,
            c + side * (pitch / 2 + spread * ease),
            0,
            lean,
            'fork' + level,
            width,
            { lane: dst }
          );
        }
        if (level < 4) add(x + 2 * step + n * dx, dst, 0, 0, 'fork' + level, 0.79, { lane: dst });
      }
    x += (level === 4 ? 1 : 2) * step + n * dx;
    centers = next;
    levels.push(x);
  }
  const mural = x + step;
  for (let row = 0; row < lanes; row++)
    for (let col = 0; col < columns; col++)
      add(mural + step * col, centers[row], 0, 0, 'mural', width, { row, col });
  return { tiles, tracks, join, mural, levels };
}
