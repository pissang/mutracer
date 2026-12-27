import * as THREE from 'three';
import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js';
import {mergeVertices} from 'three/addons/utils/BufferGeometryUtils.js';

import {addSupport, bake, bakePhysics, createPhysics, minimumStepsPerSecond, physicsStudio, rapier} from './physics.mjs';

const V = THREE.Vector3;

export function bakeRigid(world, pairs, duration, fps) {
  return bakePhysics(world, pairs, [], duration, fps);
}

// One untextured mesh with exclusive ownership of its geometry. The cache
// stores world-space metres, Y up, with little-endian counts and arrays.
export function applySurfaceFrame(mesh, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8) throw Error('Missing surface header');
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vertices = data.getUint32(0, true), triangles = data.getUint32(4, true);
  if (bytes.byteLength !== 8 + 12 * (vertices + triangles) || ((vertices === 0) !== (triangles === 0))) {
    throw Error('Invalid surface size');
  }
  if (!vertices) {
    mesh.visible = false;
    return;
  }
  const xyz = new Float32Array(3 * vertices);
  const indices = new Uint32Array(3 * triangles);
  for (let i = 0; i < xyz.length; i++) {
    xyz[i] = data.getFloat32(8 + 4 * i, true);
    if (!Number.isFinite(xyz[i])) throw Error('Non-finite surface position');
  }
  for (let i = 0; i < indices.length; i++) {
    indices[i] = data.getUint32(8 + xyz.byteLength + 4 * i, true);
    if (indices[i] >= vertices) throw Error('Surface index out of range');
  }
  const old = mesh.geometry;
  const position = old.getAttribute('position');
  if (position?.count === vertices && old.index?.count === indices.length &&
      indices.every((value, i) => value === old.index.array[i])) {
    position.array.set(xyz);
    position.needsUpdate = true;
  } else {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(xyz, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    mesh.geometry = geometry;
    old.dispose();
  }
  mesh.geometry.computeVertexNormals();
  mesh.geometry.computeBoundingBox();
  mesh.geometry.computeBoundingSphere();
  mesh.visible = true;
}

function surface(geometry, duration, fps, step) {
  const position = geometry.getAttribute('position');
  const xyz = position.array;
  return bake(duration, fps, step, () => xyz.slice(), (a, b, u) => {
    for (let i = 0; i < xyz.length; i++) xyz[i] = a[i] + (b[i] - a[i]) * u;
    position.needsUpdate = true;
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
  });
}

async function rigid(add, duration, fps, options) {
  const R = await rapier();
  const playback = createPhysics(R, duration, fps, world => {
    world.createCollider(R.ColliderDesc.cuboid(5, 0.1, 4).setTranslation(0, -0.1, 0));
    /** @type {[number, number, number]} */
    const half = [0.06, 0.45, 0.21];
    const block = new RoundedBoxGeometry(...half.map(x => x * 2), 3, 0.025);
    const pairs = Array.from({length: 12}, (_, i) => {
      const root = add(block, [0x175659, 0x278988, 0xffe4bb, 0xff612f][i % 4]);
      const body = world.createRigidBody(R.RigidBodyDesc.dynamic()
        .setTranslation((i - 5.5) * 0.32, half[1], 0));
      world.createCollider(R.ColliderDesc.cuboid(...half).setFriction(0.65), body);
      if (i === 0) body.setAngvel({x: 0, y: 0, z: -3.5}, true);
      return {body, root};
    });
    return {rigid: pairs};
  }, options);
  return {...playback, eye: [2.6, 2.1, 5.5], target: [0.48, 0.4, 0]};
}

function water(add, duration, fps) {
  const cells = 96, width = 3, stride = cells + 1;
  const grid = new THREE.PlaneGeometry(width, width, cells, cells).rotateX(-Math.PI / 2);
  const level = 0.18;
  grid.translate(0, level, 0);
  const gridSurface = add(grid, 0x13838e, {roughness: 0.09, metalness: 0.54});
  add(new RoundedBoxGeometry(3.2, 0.06, 3.2, 4, 0.025), 0x155160).position.y = 0.03;
  for (const sign of [-1, 1]) {
    const rail = new RoundedBoxGeometry(3.2, 0.2, 0.11, 3, 0.02);
    add(rail, 0x155160).position.set(0, 0.11, sign * 1.545);
    const end = new RoundedBoxGeometry(0.11, 0.2, 2.98, 3, 0.02);
    add(end, 0x155160).position.set(sign * 1.545, 0.11, 0);
  }
  const h = new Float32Array(stride ** 2), v = h.slice();
  const speed = 1.75;
  const rate = speed * cells / width;
  if (rate / minimumStepsPerSecond >= Math.SQRT1_2) {
    throw Error('Increase the simulation rate or use a coarser water grid.');
  }
  const drops = [[0.1, 36, 40], [0.8, 66, 51], [1.45, 39, 69], [2.35, 50, 33], [3.1, 60, 58]];
  let nextDrop = 0;
  for (const x of [-0.7, 0.65]) {
    const light = new THREE.RectAreaLight(0xeaffff, 11, 0.18, 3.5);
    light.position.set(x, 2.4, -2.55);
    light.lookAt(x, 0, 0);
    gridSurface.add(light);
  }
  const seek = surface(grid, duration, fps, (dt, t) => {
    // Damped wave equation with fixed edges.
    const decay = Math.exp(-1.6 * dt);
    while (nextDrop < drops.length && drops[nextDrop][0] <= t) {
      const [, cx, cy] = drops[nextDrop++];
      for (let y = -7; y <= 7; y++) for (let x = -7; x <= 7; x++) {
        v[(cy + y) * stride + cx + x] -= 3.2 * Math.exp(-(x*x + y*y) / 7);
      }
    }
    for (let y = 1; y < cells; y++) for (let x = 1; x < cells; x++) {
      const i = y * stride + x;
      const laplace = h[i-1] + h[i+1] + h[i-stride] + h[i+stride] - 4*h[i];
      v[i] = (v[i] + dt * rate * rate * laplace) * decay;
    }
    for (let i = 0; i < h.length; i++) {
      h[i] += v[i] * dt;
      grid.attributes.position.setY(i, level + h[i]);
    }
  });
  return {seek, eye: [1.1, 5.0, 5.5], target: [0, 0.14, 0]};
}

// Verlet integration and distance constraints. Pins have zero inverse mass.
function particles(geometry) {
  const position = geometry.attributes.position;
  const p = Array.from({length: position.count}, (_, i) => new V().fromBufferAttribute(position, i));
  const previous = p.map(point => point.clone());
  const pins = new Set(), links = [];
  function link(i, j, stiffness) {
    links.push({i, j, rest: p[i].distanceTo(p[j]), stiffness});
  }
  const delta = new V();
  function advance(dt, t, force, project) {
    for (const [i, point] of p.entries()) {
      if (pins.has(i)) continue;
      delta.subVectors(point, previous[i]).multiplyScalar(Math.exp(-0.55 * dt));
      previous[i].copy(point);
      point.add(delta);
      point.y -= 9.81 * dt * dt;
      force?.(point, t, dt);
    }
    for (let pass = 0; pass < 5; pass++) {
      for (const {i, j, rest, stiffness} of links) {
        const a = pins.has(i) ? 0 : 1, b = pins.has(j) ? 0 : 1;
        if (!(a + b)) continue;
        delta.subVectors(p[i], p[j]);
        const length = delta.length();
        if (!length) continue;
        delta.multiplyScalar(stiffness * (1 - rest / length) / (a + b));
        p[i].addScaledVector(delta, -a);
        p[j].addScaledVector(delta, b);
      }
      project?.();
      for (const point of p) point.y = Math.max(0, point.y);
    }
    for (let i = 0; i < position.count; i++) p[i].toArray(position.array, 3*i);
  }
  return {p, pins, link, advance};
}

function cloth(add, duration, fps) {
  const cols = 33, rows = 25;
  const grid = new THREE.PlaneGeometry(2.5, 1.6, cols-1, rows-1).translate(0, 1.1, 0);
  const fabric = add(grid, 0xca3e22, {side: THREE.DoubleSide, roughness: 0.68});
  const rod = add(new THREE.CylinderGeometry(0.032, 0.032, 2.92, 32), 0xb89056, {metalness: 0.86});
  rod.rotation.z = Math.PI / 2;
  rod.position.y = 1.9;
  const {pins, link, advance} = particles(fabric.geometry);
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    const i = y * cols + x;
    if (!y && x % 4 === 0) pins.add(i);
    if (x) link(i, i-1, 1);
    if (y) link(i, i-cols, 1);
    if (x && y) {
      link(i, i-cols-1, 0.55);
      link(i-1, i-cols, 0.55);
    }
    if (x > 1) link(i, i-2, 0.15);
    if (y > 1) link(i, i-2*cols, 0.15);
  }
  function wind(point, t, dt) {
    const phase = 6*t - 4*point.x + 2*point.y;
    point.z += (4 + 9*Math.sin(phase) + 4*Math.sin(9*t + 5*point.y)) * dt*dt;
  }
  const seek = surface(grid, duration, fps, (dt, t) => advance(dt, t, wind));
  return {seek, eye: [1.65, 2.58, 4.85], target: [0, 1.04, 0.25]};
}

function soft(add, duration, fps) {
  // Weld the seams before linking each edge.
  const shell = new THREE.IcosahedronGeometry(0.62, 5);
  shell.deleteAttribute('normal');
  shell.deleteAttribute('uv');
  const grid = mergeVertices(shell).translate(0, 1.68, 0);
  add(grid, 0xff602e, {roughness: 0.24});
  const {p, link, advance} = particles(grid);
  const indices = grid.index.array;
  for (let k = 0; k < indices.length; k += 3) for (let e = 0; e < 3; e++) {
    const i = indices[k+e], j = indices[k+(e+1)%3];
    if (i < j) link(i, j, 0.18);
  }
  // Restore the shape around the current centre of mass for a vertical drop.
  const centre = new V();
  function recenter() {
    centre.set(0, 0, 0);
    for (const point of p) centre.add(point);
    return centre.multiplyScalar(1 / p.length);
  }
  recenter();
  const rest = p.map(point => point.clone().sub(centre));
  const goal = new V();
  function restore() {
    recenter();
    for (let i = 0; i < p.length; i++) p[i].lerp(goal.addVectors(centre, rest[i]), 0.018);
  }
  const seek = surface(grid, duration, fps, (dt, t) => advance(dt, t, null, restore));
  return {seek, eye: [1.2, 2.9, 5.32], target: [0, 1.16, 0]};
}

// Approximate a continuous plume with rising, expanding parcels of noisy medium.
function smoke(add) {
  add(new THREE.CylinderGeometry(0.39, 0.32, 0.26, 64), 0x124348).position.y = 0.13;
  add(new THREE.CylinderGeometry(0.36, 0.36, 0.01, 64), 0x23181a).position.y = 0.263;
  const rim = add(new THREE.TorusGeometry(0.38, 0.014, 10, 64), 0xd59244, {metalness: 0.85});
  rim.rotation.x = Math.PI / 2;
  rim.position.y = 0.26;
  const count = 8, lifetime = 3.2;
  const sphere = new THREE.SphereGeometry(1, 16, 8);
  const parcels = Array.from({length: count}, () => {
    const mesh = add(sphere, 0xffffff);
    mesh.material.userData.mutracerVolume = {
      density: 0, edgeFade: 0.95, color: [0.87, 0.91, 0.99],
      noise: {size: [0.42, 0.56, 0.42], octaves: 4, warp: 0.85, coverage: 0.58, softness: 0.29},
    };
    return mesh;
  });
  function seek(t) {
    parcels.forEach((mesh, i) => {
      const age = (t / lifetime + i / count) % 1;
      const rise = 1.68 * age;
      const radius = 0.12 + 0.4 * age;
      const drift = age * (0.34 * Math.sin(8 * age - 2 * t) + 0.3 * age);
      mesh.position.set(drift, 0.27 + rise, 0.14 * age * Math.sin(10 * age - t));
      mesh.scale.set(radius, 0.26 + 0.36 * age, radius);
      const medium = mesh.material.userData.mutracerVolume;
      medium.density = 8 * Math.min(1, 14 * age) * (1 - age) ** 1.6;
      medium.noise.offset = [-drift, -1.68 * t / lifetime, 0];
    });
  }
  return {seek, floorColor: 0x142134, eye: [0.75, 2.4, 4.6], target: [0.08, 1.04, 0]};
}

function cachedSurface(mode, read, duration, fps) {
  if (!['water', 'cloth', 'soft'].includes(mode)) throw Error('Use --cache with water, cloth or soft');
  const water = mode === 'water', cloth = mode === 'cloth';
  const material = water
    ? new THREE.MeshPhysicalMaterial({color: 0xa9eeff, transmission: 1, ior: 1.333, roughness: 0.035})
    : new THREE.MeshStandardMaterial({color: cloth ? 0x147a80 : 0xe44a24,
      roughness: cloth ? 0.57 : 0.23, side: THREE.DoubleSide});
  const surface = new THREE.Mesh(new THREE.BufferGeometry(), material);
  const model = new THREE.Group();
  model.add(surface);
  if (cloth) addSupport(model);
  const span = water ? 3 : cloth ? 1.4 : 0.92;
  const centre = new V(0, water ? 0.78 : 0.36, 0);
  return {
    model, centre, span, ground: 0, floorColor: water ? 0x226278 : 0xbba899,
    poseAt(t, camera) {
      const frame = THREE.MathUtils.clamp(Math.round(t * fps), 0, Math.ceil(duration * fps) - 1);
      applySurfaceFrame(surface, read(frame + 1));
      camera.position.set(0, 0.72, 2.1).multiplyScalar(span).add(centre);
    },
  };
}

export async function simulationStudio(mode, duration, fps, read = undefined, options = {bake: false}) {
  if (!read && ['drape', 'jelly', 'impact'].includes(mode)) return physicsStudio(mode, duration, fps, options);
  if (options.bake && mode !== 'rigid') throw Error('Use --bake only with Rapier shots');
  const modes = {rigid, water, cloth, soft, smoke};
  const create = Object.hasOwn(modes, mode) && modes[mode];
  if (!create) throw Error('Choose --simulation from drape, jelly, impact, ' + Object.keys(modes).join(', '));
  if (!(duration > 0 && Number.isFinite(duration) && Number.isInteger(fps) && fps > 0)) {
    throw Error('Use a positive duration and integer frame rate');
  }
  if (read) return cachedSurface(mode, read, duration, fps);
  const model = new THREE.Group();
  function add(geometry, color, options) {
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({color, roughness: 0.32, ...options}));
    model.add(mesh);
    return mesh;
  }
  const {seek, eye, target, floorColor, dispose} = await create(add, duration, fps, options);
  return {
    model, floorColor, dispose, centre: new V(...target), ground: 0, span: 3,
    poseAt(t, camera) {
      seek(t);
      camera.position.set(...eye);
    },
  };
}
