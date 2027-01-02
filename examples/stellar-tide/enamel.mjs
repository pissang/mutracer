// Each tessera is the back of a domino. Coordinates are in columns and rows.
const sky = [
  0x10234d, 0x13316d, 0x164887, 0x166698, 0x28879e, 0x4cacae, 0xaac8b7, 0xffc078, 0xff9250, 0xff6a32,
];
const ocean = [0x16acbb, 0x127b99, 0x1f5591, 0x093766, 0x112c51, 0x091c3b];
const sun = [0xfff9c0, 0xffef91, 0xffd854, 0xffb12c, 0xff8e16, 0xff6b0a, 0xff4a12, 0xf53114, 0xe42218];
const cream = 0xffedac,
  ink = 0x071735,
  foam = 0x70e8dd;
const stars = [
  [5, 4],
  [12, 2],
  [18, 6],
  [9, 9],
  [22, 3],
  [41, 4],
  [54, 6],
  [48, 2],
  [57, 2],
  [33, 1],
  [45, 8],
];
export function lacquer(x, y) {
  const cx = x - 30,
    cy = (y - 16) * 1.135;
  if (y < 18) {
    const r = Math.hypot(cx, cy);
    let color = sky[Math.floor(y / 2)];
    if (Math.abs(r - 14) < 0.48 || Math.abs(r - 11.5) < 0.42) color = 0xffc860;
    if (r <= 10.3) color = sun[Math.max(0, Math.floor((y - 7) * 0.8))];
    for (const [a, b] of stars)
      if ((x === a && y === b) || ([12, 41, 54].includes(a) && Math.abs(x - a) + Math.abs(y - b) <= 1))
        color = cream;
    for (const [l, h, v] of [
      [0, 7, 8],
      [3, 14, 10],
      [10, 21, 11],
      [38, 46, 12],
      [43, 55, 11],
      [51, 59, 9],
      [15, 25, 14],
    ])
      if (y === v && x >= l && x <= h) color = 0xffdc91;
    const mountain = Math.min(
      18,
      10 + Math.abs(x - 2) * 0.71,
      13 + Math.abs(x - 11) * 0.5,
      12 + Math.abs(x - 51) * 0.64,
      10 + Math.abs(x - 60) * 0.5
    );
    if (y >= mountain) color = 0x26537a;
    if (y >= Math.min(13 + x * 0.45, 16 + Math.abs(x - 15) * 0.4, 14 + Math.abs(x - 56) * 0.36))
      color = ink;
    return color;
  }
  const a = Math.sin(x * 0.23 + y * 0.7),
    b = Math.sin(x * 0.49 + y * 0.6);
  let color = ocean[Math.min(5, Math.floor((y - 18 + 1.6 + a + 1.2 * b) / 2.7))];
  if (y === 18) color = 0xffba47;
  if (y < 29 && Math.abs(cx - 2 * a) < (10 - (y - 18) * 0.61) * (y % 2 === 0 ? 1 : 0.61))
    color = y % 3 === 0 ? 0xffeb8a : 0xff7825;
  for (const [v, c] of [
    [21, foam],
    [25, 0x25bccc],
    [29, 0x1680a9],
  ]) {
    const line = Math.round(v + 1.42 * Math.sin(0.196 * x + v) + 0.58 * Math.sin(0.47 * x + v));
    if (y === line && (Math.abs(cx) > 10 || v > 24)) color = c;
    if (y === line + 1 && v > 21) color = ink;
  }
  return color;
}
export function tint(d, i) {
  if (d.w > 0.6) return 0xffb43c;
  if (d.part === 'gate' || d.part === 'union')
    return [0xff4519, 0xff6524, 0xff8530, 0xffcd6e, 0xfff2cd][Math.floor(i / 3) % 5];
  if (d.part.startsWith('fork')) {
    const l = Number(d.part.at(-1));
    const seq =
      d.z < 0
        ? [0x116999, 0x12adba, 0x6de6d5, 0xfff1ca, 0xffcd66]
        : [0xe93321, 0xfd6236, 0xff9940, 0xffda8a, 0xfff0c1];
    return seq[l];
  }
  const bands =
    d.z < 0
      ? [0x195da5, 0x0a9dcc, 0x24c5be, 0x7fe6d0, 0xffefcd, 0x7fe6d0, 0x21bab3, 0x0581c5]
      : [0xcc1720, 0xf5311a, 0xff6924, 0xffb33b, 0xffefcd, 0xffc54d, 0xff7429, 0xff4025];
  return bands[Math.floor(((i - 13) % 87) / 5) % 8];
}
