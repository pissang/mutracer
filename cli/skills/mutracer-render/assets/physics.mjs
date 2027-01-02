// Optional WASM solver. Keep scene construction and cached playback usable in Node and the browser.
import * as THREE from 'three';

export async function rapier() {
  const {default: R} = await import('@dimforge/rapier3d-compat').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    throw Error('Run npm install @dimforge/rapier3d-compat@0.21.0 in the shot project', {cause: error});
  });
  await R.init();
  return R;
}

export const minimumStepsPerSecond = 120;

function frameClock(duration, fps, step) {
  if (!(duration > 0 && Number.isFinite(duration) && Number.isInteger(fps) && fps > 0))
    throw Error('Use a positive duration and integer frame rate');
  const steps = Math.ceil(minimumStepsPerSecond / fps);
  const dt = 1 / (steps * fps);
  const last = Math.ceil(duration * fps);
  if (!Number.isSafeInteger(last)) throw Error('Too many simulation frames');
  return {
    last,
    advance(frame) {
      for (let i = 0; i < steps; i++) step(dt, frame / fps + i * dt);
    },
    frameAt(t) {
      if (!Number.isFinite(t)) throw Error('Use a finite time');
      const f = THREE.MathUtils.clamp(t * fps, 0, last);
      // A frame time like 31 / 30 may round just above its integer index.
      const nearest = Math.round(f);
      return Math.abs(f - nearest) <= Number.EPSILON * f ? nearest : f;
    },
  };
}

export function bake(duration, fps, step, capture, apply) {
  const clock = frameClock(duration, fps, step);
  const keys = [capture()];
  for (let i = 0; i < clock.last; i++) {
    clock.advance(i);
    keys.push(capture());
  }
  return t => {
    const f = clock.frameAt(t);
    apply(keys[Math.floor(f)], keys[Math.ceil(f)], f % 1);
  };
}

// Retain adjacent samples for interpolation and MuTracer's A, B, A replay check.
// The solver stays at the later sample, even when displaying the earlier one.
function stream(clock, capture, apply, rewind) {
  let cursor = 0;
  const keys = [capture()];
  return t => {
    const f = clock.frameAt(t);
    const lo = Math.floor(f), hi = Math.ceil(f);
    if (lo < cursor - 1) {
      rewind();
      cursor = 0;
      keys[0] = capture();
      keys.length = 1;
    }
    while (cursor < hi) {
      clock.advance(cursor);
      cursor++;
      if (cursor >= hi - 1) keys[cursor % 2] = capture();
    }
    apply(keys[lo % 2], keys[hi % 2], f % 1);
  };
}

// Each pair uses an identity parent. Fixed topology only, one geometry per soft body.
function physicsFrames(pairs, deformable) {
  const rigid = pairs.map(({root, body}) => ({root, body, handle: body.handle}));
  const surfaces = deformable.map(({body, mesh}) => {
    const position = new THREE.BufferAttribute(new Float32Array(3 * body.numParticles()), 3);
    mesh.geometry.setAttribute('position', position);
    mesh.geometry.setIndex(new THREE.BufferAttribute(body.boundary(), 1));
    return {body, mesh, position, handle: body.handle};
  });
  const capture = () => ({
    poses: rigid.map(({body}) => ({
      p: new THREE.Vector3().copy(body.translation()), q: new THREE.Quaternion().copy(body.rotation()),
    })),
    positions: surfaces.map(({body, position}) => {
      const xyz = body.particlePositions();
      if (xyz.length !== position.array.length || !xyz.every(Number.isFinite))
        throw Error('Invalid or changing particle layout');
      return xyz;
    }),
  });
  function apply(a, b, u) {
    rigid.forEach(({root}, i) => {
      root.position.lerpVectors(a.poses[i].p, b.poses[i].p, u);
      root.quaternion.slerpQuaternions(a.poses[i].q, b.poses[i].q, u);
    });
    surfaces.forEach(({mesh, position}, i) => {
      const x = a.positions[i], y = b.positions[i];
      if (u === 0) position.array.set(x);
      else for (let j = 0; j < x.length; j++) position.array[j] = x[j] + u * (y[j] - x[j]);
      position.needsUpdate = true;
      mesh.geometry.computeVertexNormals();
      mesh.geometry.computeBoundingBox();
      mesh.geometry.computeBoundingSphere();
    });
  }
  function rebind(world) {
    for (const pair of rigid) pair.body = world.getRigidBody(pair.handle);
    for (const surface of surfaces) surface.body = world.getSoftBody(surface.handle);
  }
  return {capture, apply, rebind};
}

function advancePhysics(world, dt) {
  world.timestep = dt;
  world.step();
}

// For callers that already own a world. They remain responsible for freeing it.
export function bakePhysics(world, rigid, deformable, duration, fps) {
  const {capture, apply} = physicsFrames(rigid, deformable);
  return bake(duration, fps, dt => advancePhysics(world, dt), capture, apply);
}

// setup creates the bodies once. Keep the Three.js objects stable across restores.
export function createPhysics(R, duration, fps, setup, {
  bake: preBake = false, gravity = {x: 0, y: -9.81, z: 0},
} = {}) {
  let world = new R.World(gravity);
  let playback;
  function dispose() {
    playback = undefined;
    world?.free();
    world = undefined;
  }
  try {
    const {rigid = [], deformable = [], ...view} = setup(world);
    if (preBake) {
      playback = bakePhysics(world, rigid, deformable, duration, fps);
      world.free();
      world = undefined;
    } else {
      const {capture, apply, rebind} = physicsFrames(rigid, deformable);
      const clock = frameClock(duration, fps, dt => advancePhysics(world, dt));
      const initial = world.takeSnapshot();
      playback = stream(clock, capture, apply, () => {
        const restored = R.World.restoreSnapshot(initial);
        world.free();
        world = restored;
        rebind(world);
      });
    }
    return {
      ...view, dispose,
      seek(t) {
        if (!playback) throw Error('Physics playback disposed');
        playback(t);
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export const support = {radius: 0.235, height: 0.31};

export function addSupport(model) {
  const sphere = new THREE.Mesh(new THREE.SphereGeometry(support.radius, 64, 32),
    new THREE.MeshStandardMaterial({color: 0xe4974c, roughness: 0.24, metalness: 0.58}));
  sphere.position.y = support.height;
  model.add(sphere);
}

export async function physicsStudio(mode, duration, fps, options = {}) {
  const R = await rapier();
  if (!R.SoftBodyDesc) throw Error('Install @dimforge/rapier3d-compat@0.21.0 for soft bodies');
  const cloth = mode === 'drape', mixed = mode === 'impact';
  const model = new THREE.Group();
  const {seek, dispose} = createPhysics(R, duration, fps, world => {
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial({
      color: cloth ? 0x147a80 : 0xe44a24, roughness: cloth ? 0.57 : 0.23, side: THREE.DoubleSide,
    }));
    model.add(mesh);
    world.createCollider(R.ColliderDesc.cuboid(4, 0.1, 4).setTranslation(0, -0.1, 0));
    if (cloth) {
      addSupport(model);
      world.createCollider(R.ColliderDesc.ball(support.radius).setTranslation(0, support.height, 0));
    }
    const desc = cloth
      ? R.SoftBodyDesc.cloth({x: -0.47, y: 0.655, z: -0.47},
        {x: 0.047, y: 0, z: 0}, {x: 0, y: 0, z: 0.047}, 21, 21)
      : R.SoftBodyDesc.sphere({x: 0, y: mixed ? 0.23 : 0.7, z: 0}, 0.22, 2);
    const soft = world.createSoftBody(desc.setMass(0.5).setSoftness(cloth ? 65 : 15, 0.5)
      .setParticleRadius(0.009).setSelfContacts(cloth).setLinearDamping(0.4));
    const rigid = [];
    if (mixed) {
      const root = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.2, 0.32),
        new THREE.MeshStandardMaterial({color: 0x155160, roughness: 0.3}));
      model.add(root);
      const body = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(0.06, 1.05, 0));
      world.createCollider(R.ColliderDesc.cuboid(0.16, 0.1, 0.16).setMass(0.25), body);
      rigid.push({root, body});
    }
    return {rigid, deformable: [{body: soft, mesh}]};
  }, options);
  const centre = new THREE.Vector3(0, mixed ? 0.55 : 0.4, 0);
  const span = mixed ? 1.45 : 1.25;
  return {
    model, centre, span, ground: 0, floorColor: 0xbba899, dispose,
    poseAt(t, camera) {
      seek(t);
      camera.position.set(0, 0.72, 2.1).multiplyScalar(span).add(centre);
    },
  };
}
