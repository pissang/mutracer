// Crema by Yi Shen, CC0 1.0 · millimetres, Y up
// Adapted from https://github.com/pissang/mutracer-assets/tree/42297c0c75ecee1f3bbe3f3f9c93f6c633b75f49/sources/crema
export const output = {
  duration: 2, fps: 24, size: [960, 540], spp: 32,
  render: { bounces: 8 },
  display: { toneMapping: 'agx', toneMappingExposure: 1 },
}

const pi = Math.PI, tau = 2 * pi

export function frame({ scene, camera, t }) {
  const u = Math.min(1, Math.max(0, t / output.duration))
  const stroke = u * u * (3 - 2 * u)
  const angle = -0.065 - 0.1 * stroke
  scene.getObjectByName('Lever').rotation.z = angle
  scene.getObjectByName('Piston').position.y = 257 + 49 * Math.tan(angle)
  // The dial spans 0–16 bar over three quarters of a turn.
  const pressure = 9 + 1.6 * Math.sin(pi * stroke) - 1.3 * stroke + 0.08 * Math.sin(3 * tau * t)
  scene.getObjectByName('Needle').rotation.z = (0.75 - 1.5 * pressure / 16) * pi
  const flow = 1.4 + 0.12 * (pressure - 9) + 0.09 * Math.sin(4 * tau * t)
  scene.getObjectByName('Pour').scale.set(flow, 1, flow)

  const yaw = -0.5 + 0.21 * stroke
  camera.position.set(26 + 1210 * Math.sin(yaw), 294 + 30 * stroke, -10 + 1210 * Math.cos(yaw))
  camera.lookAt(26, 146, -10)
}

export function setup({ THREE: T, rng, size = output.size }) {
  const scene = new T.Scene()
  const aspect = size[0] / size[1]
  const camera = new T.PerspectiveCamera(17.4, aspect, 0.1, 8000)
  camera.zoom = Math.min(1, aspect / 1.4)
  camera.updateProjectionMatrix()
  const v = (...a) => new T.Vector3(...a)
  function add(parent, node, x = 0, y = 0, z = 0, name = '') {
    node.position.set(x, y, z)
    node.name = name
    parent.add(node)
    return node
  }
  const group = (...a) => add(a[0], new T.Group(), ...a.slice(1))
  const mesh = (parent, g, m, ...a) => add(parent, new T.Mesh(g, m), ...a)
  const mat = (color, roughness = 0.25, metalness = 0, opt = {}) =>
    new T.MeshPhysicalMaterial({ color, roughness, metalness, ...opt })
  const chrome = mat(0xf1eeea, 0.065, 1),
    steel = mat(0xbbbbb7, 0.23, 1),
    rubber = mat(0x171311, 0.43),
    gold = mat(0xe9b875, 0.23, 1)
  const paint = mat(0x002815, 0.18, 0.42, { clearcoat: 1, clearcoatRoughness: 0.055 }),
    china = mat(0xffefd8, 0.19, 0, { clearcoat: 0.55 })
  function turn(parent, m, x, y, z, profile, name = '', n = 96) {
    return mesh(
      parent,
      new T.LatheGeometry(
        profile.map(([r, h]) => new T.Vector2(r, h)),
        n
      ),
      m,
      x,
      y,
      z,
      name
    )
  }
  function drum(parent, m, x, y, z, r, h, b = 0.5, n = 96) {
    const d = h / 2,
      c = Math.min(d * 0.9, b, r * 0.8)
    return turn(
      parent,
      m,
      x,
      y,
      z,
      [
        [0, -d],
        [r - c, -d],
        [r - 0.29 * c, -d + 0.29 * c],
        [r, -d + c],
        [r, d - c],
        [r - 0.29 * c, d - 0.29 * c],
        [r - c, d],
        [0, d],
      ],
      '',
      n
    )
  }
  function box(parent, m, x, y, z, w, h, d, b = 0, name = '') {
    const n = b ? 9 : 1,
      g = new T.BoxGeometry(w, h, d, n, n, n)
    if (b) {
      const p = g.attributes.position,
        a = g.attributes.normal
      for (let i = 0; i < p.count; i++) {
        const u = v().fromBufferAttribute(p, i)
        const q = v(
          ...u.toArray().map((t, j) => {
            const l = [w, h, d][j] / 2
            return Math.sign(t) * (l - b + b * Math.tan(Math.max(0, Math.abs(t) / l - 0.11) * 0.88))
          })
        )
        const c = q.clone().clamp(v(b - w / 2, b - h / 2, b - d / 2), v(w / 2 - b, h / 2 - b, d / 2 - b))
        const normal = q.sub(c).normalize()
        c.addScaledVector(normal, b)
        p.setXYZ(i, ...c.toArray())
        a.setXYZ(i, ...normal.toArray())
      }
    }
    return mesh(parent, g, m, x, y, z, name)
  }
  const ring = (parent, m, x, y, z, r, t) => mesh(parent, new T.TorusGeometry(r, t, 12, 96), m, x, y, z)
  function pipe(parent, m, pts, r) {
    return mesh(parent, new T.TubeGeometry(new T.CatmullRomCurve3(pts.map((a) => v(...a))), 40, r, 20), m)
  }
  function texture(size, draw) {
    const data = new Uint8ClampedArray(size * size * 4)
    for (let j = 0; j < size; j++) {
      for (let i = 0; i < size; i++)
        data.set([...draw(i / size, j / size), 255], 4 * (j * size + i))
    }
    const t = new T.DataTexture(new Uint8Array(data.buffer), size, size)
    t.colorSpace = T.SRGBColorSpace
    t.wrapS = t.wrapT = T.RepeatWrapping
    t.magFilter = T.LinearFilter
    t.needsUpdate = true
    return t
  }
  const grain = texture(384, (u, t) => {
    const a = u * tau,
      b = t * 5
    const f =
      24 * Math.sin(a + 0.14 * Math.sin(b)) +
      5 * Math.cos(3 * a + b) +
      2 * Math.sin(7 * a + 2 * b) +
      1.6 * Math.sin(10 * a + 3 * b + 0.7 * Math.cos(9 * b + a)) +
      0.26 * Math.sin(52 * a + 6 * b + 2 * Math.sin(3 * b + 6 * a))
    const l =
      1 +
      0.19 * Math.sin(f) +
      0.1 * Math.cos(f * 2.5) +
      0.12 * Math.sin(f * 5) +
      0.09 * Math.sin(f * 12) +
      0.24 * (rng() - 0.5)
    return [101 * l, 45 * l * l, 18 * l * l]
  })
  const wood = mat(0xffffff, 0.36, 0, { map: grain, clearcoat: 0.4, clearcoatRoughness: 0.21 })
  const machine = group(scene, 0, 0, 0, 'Machine')
  for (const x of [-78, 78])
    for (const z of [-139, 48]) {
      drum(machine, rubber, x, 2, z, 18, 4)
      drum(machine, chrome, x, 8, z, 18, 10, 1)
    }
  box(machine, paint, 0, 30, -50, 210, 38, 246, 15, 'Base')
  box(machine, paint, -15, 149, -132, 166, 254, 82, 35)
  box(machine, paint, -15, 152, -109, 152, 238, 47, 22)
  box(machine, paint, 11, 209, -66, 66, 97, 113, 19)
  box(machine, paint, 9, 242, -61, 61, 77, 109, 15)
  for (const [r, h, y] of [
    [23, 4, 277],
    [19, 10, 283],
    [24, 12, 293],
    [20, 2, 300],
    [4, 2, 302],
  ])
    drum(machine, chrome, -44, y, -127, r, h)
  for (let i = 0; i < 84; i++) {
    const a = (i * tau) / 84
    drum(machine, steel, -44 + 24 * Math.sin(a), 293, -127 + 24 * Math.cos(a), 0.75, 11, 0.25, 7).rotation.z =
      0.18 * Math.cos(a)
  }
  // Recessed stainless grate
  drum(machine, rubber, 0, 49, -4, 71, 3).scale.x = 1.29
  const tray = new T.Shape()
  tray.absellipse(0, 0, 90, 69, 0, tau, false)
  for (let j = -5; j <= 5; j++)
    for (const sign of [-1, 1]) {
      const y = j * 11,
        x = 82 * Math.sqrt(1 - (y / 65) ** 2),
        lo = sign < 0 ? -x : 5,
        hi = sign < 0 ? -5 : x
      const h = new T.Path()
      h.absarc(lo, y, 2.3, pi / 2, 1.5 * pi, false)
      h.absarc(hi, y, 2.3, -pi / 2, pi / 2, false)
      h.closePath()
      tray.holes.push(h)
    }
  mesh(
    machine,
    new T.ExtrudeGeometry(tray, { depth: 1, bevelSize: 0.52, bevelThickness: 0.52, bevelSegments: 3, curveSegments: 28 }),
    steel,
    0,
    51,
    -4
  ).rotation.x = -pi / 2
  const rim = ring(machine, chrome, 0, 51, -4, 70, 1.4)
  rim.rotation.x = pi / 2
  rim.scale.x = 1.29
  // Group and sliding ram
  for (const [r, y, h] of [
    [42, 169, 19],
    [34, 196, 35],
    [33, 238, 47],
    [35, 214, 2],
    [29, 262, 4],
  ])
    drum(machine, chrome, 0, y, 0, r, h, 1)
  for (const side of [-1, 1]) {
    pipe(
      machine,
      paint,
      [
        [side * 26, 54, -85],
        [side * 26, 123, -82],
        [side * 26, 149, -74],
        [side * 26, 165, -53],
        [side * 26, 170, -18],
      ],
      8
    )
  }
  const ram = group(machine, 0, 257, 0, 'Piston')
  for (const [r, y, h] of [
    [14, 6, 42],
    [12, 29, 5],
    [16, 36, 10],
    [11, 41, 2],
  ])
    drum(ram, chrome, 0, y, 0, r, h, 1)
  for (const z of [-24, 24]) {
    box(machine, chrome, -10, 241, z, 49, 52, 9, 4)
    for (const y of [231, 252]) drum(machine, steel, -25, y, z * 1.23, 6, 5, 0.5, 6).rotation.x = pi / 2
  }
  const lever = group(machine, -16, 257, 0, 'Lever')
  drum(lever, chrome, 0, 0, 0, 10, 68, 1).rotation.x = pi / 2
  drum(lever, steel, 0, 0, 35, 7, 3).rotation.x = pi / 2
  drum(lever, chrome, 85, 0, 0, 6.7, 153).rotation.z = -pi / 2
  function grip(parent, x, length) {
    const g = group(parent, x, 0, 0)
    g.rotation.z = -pi / 2
    drum(g, chrome, 0, -4, 0, 8, 10)
    turn(g, wood, 0, 0, 0, [
      [0, 0],
      [10, 0],
      [12, 1],
      [13, 4],
      [12, 19],
      [12, 29],
      [15, length * 0.6],
      [16, length - 20],
      [16, length - 16],
      [15, length - 15],
      [15, length - 14],
      [16, length - 13],
      [16, length - 10],
      [15, length - 7],
      [12, length - 3],
      [8, length - 1],
      [3, length],
      [0, length],
    ])
    drum(g, gold, 0, length, 0, 2, 1)
  }
  grip(lever, 161, 130)
  const basket = group(machine, 0, 159, 0, 'Basket')
  turn(basket, chrome, 0, 0, 0, [
    [0, -20],
    [18, -20],
    [26, -18],
    [29, -15],
    [30, -12],
    [30, -1],
    [32, 0],
    [32, 3],
    [28, 3],
    [28, -10],
    [0, -10],
  ])
  drum(basket, chrome, 39, -10, 0, 7, 24).rotation.z = -pi / 2
  grip(group(basket, 0, -10, 0), 52, 118)
  drum(basket, chrome, 0, -23, 0, 10, 8)
  pipe(
    basket,
    chrome,
    [
      [0, -24, 0],
      [0, -26, 8],
      [0, -32, 14],
      [0, -41, 15],
    ],
    4.6
  )
  drum(basket, rubber, 0, -41, 15, 3.7, 0.3)
  turn(
    machine,
    mat(0x883b07, 0.16),
    0,
    90,
    15,
    [
      [0.94, 0],
      [0.58, 2],
      [0.44, 11],
      [0.6, 23],
      [0.84, 26],
      [1.6, 27.5],
      [2.4, 28],
    ],
    'Pour',
    24
  )
  // Dial
  const dial = group(machine, -64, 224, -77)
  for (const [m, r, z, h] of [
    [chrome, 31, 0, 20],
    [rubber, 28, 10, 1],
    [china, 26.8, 10.5, 1],
  ]) {
    drum(dial, m, 0, 0, z, r, h, 1).rotation.x = pi / 2
  }
  ring(dial, chrome, 0, 0, 11, 28.3, 1.6)
  ring(dial, gold, 0, 0, 11, 25.8, 0.38)
  const red = mat(0xac3117)
  for (let i = 0; i <= 80; i++) {
    const a = (0.75 - (i * 1.5) / 80) * pi,
      l = i % 10 === 0 ? 4 : i % 5 === 0 ? 2.7 : 1.5
    box(
      dial,
      i > 65 ? red : rubber,
      -Math.sin(a) * (25 - l / 2),
      Math.cos(a) * (25 - l / 2),
      11.15,
      i % 5 ? 0.24 : 0.46,
      l,
      0.2
    ).rotation.z = a
    if (i % 10 === 0) {
      const str = String(i / 5)
      for (let k = 0; k < str.length; k++) {
        const x = -18.4 * Math.sin(a) + (k - (str.length - 1) / 2) * 3.1,
          y = 18.4 * Math.cos(a)
        const shapes = {
          0: [0, 2, -0.91, 1.4, -1, 0, -0.91, -1.4, 0, -2, 0.91, -1.4, 1, 0, 0.91, 1.4, 0, 2],
          1: [-0.85, 1.2, 0.15, 2, 0.15, 1.4, 0.15, -2],
          2: [-1, 1.1, -0.55, 1.89, 0.58, 1.87, 1, 0.97, 0.56, 0.05, -1, -1.94, -0.51, -2, 1, -2],
          4: [0.5, -2, 0.5, 1.65, 0.44, 2, -1.1, -0.4, -0.92, -0.56, 1.1, -0.56],
          6: [
            0.87, 1.86, 0, 1.94, -0.96, 0.66, -1, -0.98, -0.42, -1.91, 0.61, -1.8, 1, -0.88, 0.61, 0, -0.37, 0.08, -1, -0.53,
          ],
          8: [0, 0, -0.95, 1, 0, 2, 0.95, 1, 0, 0, -1, -1, 0, -2, 1, -1, 0, 0],
        }
        stroke(x, y, shapes[str[k]], 0.255)
      }
    }
  }
  function stroke(x, y, path, r = 0.21) {
    const points = []
    for (let i = 0; i < path.length; i += 2) points.push(v(x + path[i], y + path[i + 1], 11.1))
    mesh(dial, new T.TubeGeometry(new T.CatmullRomCurve3(points), 32, r, 8), rubber)
  }
  for (const x of [-3, 0]) {
    stroke(x, -15, [0, 1.2, -1, 0, 0, -1.2, 1, 0, 0, 1.2])
    stroke(x, -15, x === 0 ? [1, -1.3, 1, 1.3] : [-1, -1.3, -1, 2.9])
  }
  stroke(3, -15, [-1, -1.3, -1, 1.2])
  stroke(3, -15, [-1, 0.3, 0, 1.17, 0.75, 1.17])
  for (const a of [-1, 1]) {
    const screw = group(dial, a * 28.4, 0, 12.6)
    drum(screw, steel, 0, 0, 0, 1.47, 1, 0.2, 24).rotation.x = pi / 2
    box(screw, rubber, 0, 0, 0.51, 2.3, 0.28, 0.1).rotation.z = a * 0.7
  }
  const needle = group(dial, 0, 0, 12, 'Needle')
  mesh(needle, new T.CylinderGeometry(0.18, 1.15, 30, 12), rubber, 0, 7)
  drum(needle, rubber, 0, 0, 0, 3, 2).rotation.x = pi / 2
  drum(needle, gold, 0, 0, 1, 1.3, 1).rotation.x = pi / 2
  // Fluted porcelain
  const cup = group(machine, 0, 52.52, 0)
  const bowl = turn(
    cup,
    china,
    0,
    0,
    0,
    [
      [0, 0],
      [13, 0],
      [15, 0.6],
      [16, 2],
      [16, 3],
      [19, 6],
      [23, 13],
      [26, 22],
      [27.6, 30],
      [28, 36],
      [28, 41],
      [27.6, 42],
      [26.6, 42.5],
      [25.4, 42],
      [25, 41],
      [24, 29],
      [21, 17],
      [15, 7],
      [0, 6],
    ],
    '',
    256
  )
  const pos = bowl.geometry.attributes.position
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i),
      x = pos.getX(i),
      z = pos.getZ(i)
    const k = 1 + 0.029 * Math.cos(28 * Math.atan2(x, z)) * Math.min(1, y / 9, Math.max(0, (37 - y) / 7))
    if (i % 19 < 10) pos.setXYZ(i, x * k, y, z * k)
  }
  bowl.geometry.computeVertexNormals()
  pipe(
    cup,
    china,
    [
      [25, 32, 0],
      [34, 36, 0],
      [42, 33, 0],
      [43, 25, 0],
      [38, 18, 0],
      [21, 11, 0],
    ],
    3
  )
  const foam = texture(256, (u, t) => {
    const l =
      0.97 -
      0.28 * Math.exp(-t * 14) +
      0.056 * Math.sin(15 * t + 4 * Math.sin(tau * u) + 3 * Math.cos(4 * tau * u + 9 * t)) * (1 - t) +
      0.14 * rng() +
      (rng() < 0.04 ? -0.42 : 0)
    return [192 * l, 102 * l * l, 23 * l]
  })
  turn(
    cup,
    mat(0xffffff, 0.24, 0, { map: foam }),
    0,
    0,
    0,
    Array.from({ length: 36 }, (_, i) => [25.1 * (1 - i / 35), 38 + Math.exp(-i)])
  )
  const bubble = mat(0x8e470e, 0.14)
  for (let i = 0; i < 145; i++) {
    const a = rng() * tau,
      r = 23 - rng() ** 3 * 6
    mesh(cup, new T.SphereGeometry(0.08 + rng() ** 4 * 0.47, 8, 6), bubble, r * Math.sin(a), 38.22, r * Math.cos(a))
  }
  // Countertop still life
  const moka = group(scene, 418, 15, -164)
  const alloy = mat(0xd6cfc4, 0.32, 1)
  function octagon(profile) {
    const obj = turn(moka, alloy, 0, 0, 0, profile, '', 8)
    obj.geometry = obj.geometry.toNonIndexed()
    obj.geometry.computeVertexNormals()
  }
  octagon([
    [0, 0],
    [45, 0],
    [46, 2],
    [38, 47],
    [34, 50],
    [0, 50],
  ])
  drum(moka, steel, 0, 56, 0, 34, 14, 1)
  octagon([
    [0, 62],
    [36, 62],
    [38, 64],
    [48, 119],
    [0, 119],
  ])
  octagon([
    [0, 120],
    [50, 120],
    [49, 122],
    [9, 132],
    [0, 132],
  ])
  turn(
    moka,
    rubber,
    0,
    131,
    0,
    [
      [0, 0],
      [7, 0],
      [11, 16],
      [0, 19],
    ],
    '',
    8
  )
  pipe(
    moka,
    rubber,
    [
      [41, 113, 0],
      [62, 113, 0],
      [74, 99, 0],
      [68, 76, 0],
      [57, 58, 0],
      [51, 59, 0],
    ],
    6
  )
  const lip = new T.Shape()
  lip.moveTo(-37, 80)
  lip.lineTo(-63, 117)
  lip.lineTo(-39, 119)
  lip.closePath()
  mesh(moka, new T.ExtrudeGeometry(lip, { depth: 14, bevelSize: 1, bevelThickness: 1 }), alloy, 0, 0, -7)
  const linen = mat(0xd5bd98, 0.81),
    stripe = mat(0x365b4c, 0.73)
  const cloth = group(scene, 419, 0, -165)
  cloth.rotation.y = 0.28
  for (const y of [3.75, 11.25]) {
    box(cloth, linen, 0, y, 0, 195, 7.5, 147, 3.7)
    for (const z of [38, 43, 52, 57]) box(cloth, stripe, 0, y, z, 195.3, 7.67, 3.5, 1.7)
  }
  const pot = group(scene, -212, 0, -205)
  turn(pot, mat(0xeac299, 0.58), 0, 0, 0, [
    [0, 0],
    [39, 0],
    [42, 4],
    [51, 91],
    [55, 92],
    [55, 103],
    [48, 103],
    [46, 93],
    [0, 90],
  ])
  drum(pot, rubber, 0, 94, 0, 46, 4)
  // Branching veins run from the midrib toward the tip.
  function veins(t, b) {
    const d = Math.abs(b)
    return 6.7 * t - d * (1.3 + 0.68 * d) * Math.sin(pi * t) + 0.09 * b + 0.08 * Math.sin(17 * t)
  }
  const leafMap = texture(256, (t, u) => {
    const b = 2 * u - 1,
      d = Math.abs(b),
      phase = veins(t, b)
    const rib = Math.exp((-d * 43) / (1.1 - 0.8 * t))
    const lateral = Math.exp(-Math.abs(Math.sin(pi * phase)) * 13) * (1 - d)
    const grain = Math.sin(173 * t + 5 * Math.sin(27 * b)) * Math.sin(119 * b + 2 * Math.sin(39 * t))
    const tone = 0.81 + 0.07 * Math.sin(16 * t + 3 * b) + 0.045 * Math.sin(37 * b + 13 * t) + 0.05 * grain + 0.15 * d ** 6
    const lift = 0.78 * rib + 0.47 * lateral
    return [192 * tone + 180 * lift, 225 * tone + 103 * lift, 146 * tone + 190 * lift]
  })
  const herbs = [0x528316, 0x72a023, 0x3d7012].map((c) => {
    const m = mat(c, 0.31, 0, { map: leafMap, specularIntensity: 0.49, side: T.DoubleSide })
    m.userData.mutracerOpenPBR = { thinWalled: true, subsurfaceWeight: 0.23, subsurfaceColor: [0.14, 0.29, 0.012] }
    return m
  })
  const stem = mat(0x50731c, 0.52)
  for (let i = 0; i < 17; i++) {
    const branch = group(pot, 0, 93, 0)
    branch.rotation.y = i * 2.4
    const x = 15 + rng() * 40,
      h = 72 + rng() * 75
    pipe(
      branch,
      stem,
      [
        [0, 0, 0],
        [x * 0.5, h * 0.5, 0],
        [x, h, 0],
      ],
      1.1
    )
    for (let k = 0; k < 5; k++) {
      const leaf = new T.PlaneGeometry(1, 1, 36, 16),
        p = leaf.attributes.position
      const seed = i * 4.19 + k * 2.51
      for (let j = 0; j < p.count; j++) {
        const t = p.getX(j) + 0.5,
          b = p.getY(j) * 2,
          d = Math.abs(b)
        const edge = Math.sin(t * 27 + seed + 3 * b)
        const w = Math.sin(t * pi) ** 0.8 * (1.12 - 0.28 * t) * (1 + 0.045 * d * edge)
        const fold = 0.28 * Math.sin(pi * veins(t, b)) ** 2 * (1 - d) + 0.7 * edge * d ** 3
        const arch = (12 + 4 * Math.sin(seed)) * Math.sin(t * pi) - t * (17 + 13 * Math.cos(seed))
        const y = arch + w * (fold - 7 * b * b + 3.3 * d + 3 * b * t * Math.cos(seed))
        p.setXYZ(j, t * (46 + 8 * Math.cos(seed)), y, w * (b * (14 + 2 * Math.sin(seed)) + 3 * Math.sin(seed + t * 4)))
      }
      leaf.computeVertexNormals()
      const along = [1, 1, 0.87, 0.78, 0.53][k]
      const obj = mesh(branch, leaf, herbs[(i + k) % 3], x * along, h * along, 0)
      obj.rotation.y = [0, pi, 1.55, -1.55, 0.4][k] + 0.58 * Math.sin(seed)
      obj.rotation.x = rng() - 0.5
    }
  }
  const roast = mat(0x301004, 0.32),
    beanG = new T.SphereGeometry(1, 24, 16)
  const bp = beanG.attributes.position
  for (let i = 0; i < bp.count; i++) {
    const x = bp.getX(i),
      y = bp.getY(i),
      z = bp.getZ(i)
    if (y > 0) bp.setY(i, y * (1 - 0.55 * Math.exp(-90 * (z - 0.13 * Math.sin(4 * x)) ** 2)))
  }
  beanG.computeVertexNormals()
  function bean(x, y, z) {
    const b = mesh(scene, beanG, roast, x, y, z)
    b.rotation.y = rng() * tau
    b.rotation.x = rng() * 0.6
    b.scale.set(6.4, 3, 4.2)
  }
  for (const [x, z] of [
    [-146, -11],
    [-171, 15],
    [-184, 11],
    [-162, 29],
    [-144, 19],
  ])
    bean(x, 3, z - 27)
  turn(scene, china, -247, 0, -64, [
    [0, 0],
    [27, 0],
    [28, 5],
    [40, 11],
    [50, 24],
    [55, 45],
    [54, 47],
    [51, 47],
    [46, 30],
    [0, 25],
  ])
  drum(scene, roast, -247, 36, -64, 48, 8)
  for (let i = 0; i < 165; i++) {
    const a = i * 2.4,
      r = Math.sqrt(i) * 3.65
    bean(-247 + r * Math.sin(a), 50 - r * 0.16 + rng() * 3, -64 + r * Math.cos(a))
  }

  // Kitchen
  const tiles = [0xa3b983, 0xabc18e, 0xa7c38b].map((c) => mat(c, 0.22, 0, { clearcoat: 0.63, clearcoatRoughness: 0.14 }))
  // Cover the taller vertical field of view in portrait shots.
  const rows = 8
  box(scene, china, 0, 67 * rows, -354, 2300, 134 * rows, 10)
  for (let i = -8; i <= 8; i++)
    for (let j = 0; j < rows; j++) box(scene, tiles[Math.floor(rng() * 3)], 134 * i, 67 + 134 * j, -346, 133, 133, 9, 4)
  box(scene, steel, 0, 21, -336, 2200, 42, 8, 2)
  const chips = Array.from({ length: 4096 }, () => [
    rng(),
    rng(),
    0.08 + 0.42 * rng() ** 2,
    [0x35271c, 0x956340, 0xddd0ac, 0x243926, 0xfef6ea][Math.floor(rng() * 5)],
    rng() * 6,
  ])
  const stone = texture(768, (u, t) => {
    const x = u * 64,
      y = t * 64,
      [a, b, r, c, phase] = chips[Math.floor(x) + 64 * Math.floor(y)]
    const dx = (x % 1) - a,
      dy = (y % 1) - b
    const d = Math.hypot(dx, dy * 1.24)
    const col = d < r * (0.88 + 0.13 * Math.cos(5 * Math.atan2(dx, dy) + phase)) ? c : 0xdcc4ac
    const noise = 28 * (rng() - 0.5)
    return [col >> 16, (col >> 8) & 255, col & 255].map((c) => c + noise)
  })
  stone.repeat.set(5, 5)
  mesh(
    scene,
    new T.PlaneGeometry(2800, 2800),
    mat(0xffffff, 0.3, 0, { map: stone, clearcoat: 0.28 })
  ).rotation.x = -pi / 2
  const light = add(scene, new T.RectAreaLight(0xffe2b6, 120250, 60, 70), -4700, 2680, -590, 'Window')
  light.lookAt(0, 120, 0)
  // Window mullions and leaves between the sun and counter.
  for (const [y, h] of [
    [962, 91],
    [1170, 29],
    [1420, 16],
    [1550, 75],
  ])
    box(scene, rubber, -2100, y, 0, 12, h, 2400)
  for (let i = 0; i < 115; i++) {
    const leaf = mesh(scene, new T.SphereGeometry(1, 10, 7), rubber, -2100, 1030 + rng() * 490, -750 + rng() * 930)
    leaf.scale.set(2, 10 + rng() * 25, 5 + rng() * 7)
    leaf.rotation.x = rng() * pi
  }
  const width = 256, height = 128
  const data = new Float32Array(width * height * 4)
  for (let j = 0; j < height; j++)
    for (let i = 0; i < width; i++) {
      const a = (i / width - 0.5) * tau,
        b = (j / height - 0.5) * pi
      const x = Math.cos(a) * Math.cos(b),
        y = Math.sin(b),
        z = Math.sin(a) * Math.cos(b)
      let l = 0.016
      if (x < 0 && Math.abs(z) < 0.72 && y > -0.26 && y < 0.8 && Math.abs(z % 0.31) > 0.024 && Math.abs(y - 0.24) > 0.02)
        l = 8.2
      if (x > 0 && y > -0.35 && y < 0.76 && (Math.abs(z - 0.2) < 0.21 || Math.abs(z - 0.67) < 0.04)) l = 5.8
      if (z > 0 && y > -0.3 && y < 0.9 && (Math.abs(x - 0.16) < 0.11 || Math.abs(x + 0.38) < 0.04)) l = 2.8
      if (y > 0.86) l = 1.3
      data.set([l, l * 0.985, l * 0.97, 1], 4 * (width * j + i))
    }
  const env = new T.DataTexture(data, width, height, T.RGBAFormat, T.FloatType)
  env.mapping = T.EquirectangularReflectionMapping
  env.needsUpdate = true
  scene.environment = scene.background = env
  scene.environmentIntensity = 0.255
  return { scene, camera }
}
