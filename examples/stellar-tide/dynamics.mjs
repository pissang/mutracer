import R from '@dimforge/rapier3d-compat';
import { radius, poseRate, thickness, step, height, start, route } from './track.mjs';
// One unit is the height of a tile (9.81 / 48 metres at Earth gravity).
const substeps = 3;
const hz = poseRate * substeps,
  speed = 6,
  G = 48;
const ballX = start - 12 * step - 3.35;
export async function simulate(seconds) {
  await R.init();
  const layout = route(),
    { tiles, tracks } = layout;
  // Only the free sphere starts in motion. No joints, per-tile impulses or scheduled wakes.
  const world = new R.World({ x: 0, y: -G, z: 0 });
  world.timestep = 1 / hz;
  const floor = (x, z, y, l, w, angle = 0) => {
    world.createCollider(
      R.ColliderDesc.cuboid(l / 2, 0.1, w / 2)
        .setTranslation(x, y - 0.1, z)
        .setRotation({ x: 0, y: -Math.sin(angle / 2), z: 0, w: Math.cos(angle / 2) })
        .setFriction(0.85)
    );
  };
  floor(0, 0, 0, 100, 40);
  floor(start - 5, 0, height, 10 + step, 1.4);
  for (const strip of tracks)
    for (const d of strip) if (d.y > 0) floor(d.x, d.z, d.y, step + 0.022, 1.02, d.angle);
  const ball = world.createRigidBody(
    R.RigidBodyDesc.dynamic()
      .setTranslation(ballX, height + radius, 0)
      .setLinvel(speed, 0, 0)
      .setAngvel({ x: 0, y: 0, z: -speed / radius })
  );
  world.createCollider(R.ColliderDesc.ball(radius).setFriction(0.55).setDensity(0.62), ball);
  const bodies = tiles.map((d) => {
    const b = world.createRigidBody(
      R.RigidBodyDesc.dynamic()
        .setTranslation(d.x, d.y + 0.5, d.z)
        .setRotation({ x: 0, y: -Math.sin(d.angle / 2), z: 0, w: Math.cos(d.angle / 2) })
        .setSleeping(true)
    );
    world.createCollider(
      R.ColliderDesc.cuboid(thickness / 2, 0.5, d.w / 2)
        .setFriction(0.63)
        .setRestitution(0.025)
        .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS),
      b
    );
    return b;
  });
  const all = [...bodies, ball],
    frames = [];
  const queue = new R.EventQueue(true);
  const index = new Map(all.map((body, i) => [body.collider(0).handle, i]));
  const hits = [];
  const capture = () => {
    const pose = new Float32Array(all.length * 7);
    for (let i = 0; i < all.length; i++) {
      const p = all[i].translation(),
        q = all[i].rotation();
      pose.set([p.x, p.y, p.z, q.x, q.y, q.z, q.w], i * 7);
    }
    frames.push(pose);
  };
  let total = 0,
    last = 0;
  for (let f = 0; f <= hz * seconds; f++) {
    if (f % substeps === 0) {
      capture();
      for (let i = 0; i < bodies.length; i++) {
        const d = tiles[i],
          b = bodies[i];
        if (d.time || b.isSleeping()) continue;
        const q = b.rotation(),
          tilt = q.x * q.x + q.z * q.z;
        // The upright component is 1 - 2 * tilt. This threshold corresponds to 50 degrees.
        if (tilt > 0.17861) {
          d.time = f / hz;
          total++;
          last = f / hz;
        }
      }
    }
    if (total === tiles.length && f / hz - last > 1.1) break;
    world.step(queue);
    queue.drainCollisionEvents((ha, hb, began) => {
      if (!began || !index.has(ha) || !index.has(hb)) return;
      const a = index.get(ha),
        b = index.get(hb),
        time = (f + 1) / hz;
      hits.push([a, b, time]);
      for (const [id, source] of [
        [a, b],
        [b, a],
      ]) {
        const d = tiles[id];
        if (d && !d.hit) {
          d.hit = time;
          d.source = source;
        }
      }
    });
  }
  for (const [i, b] of bodies.entries()) {
    const q = b.rotation();
    tiles[i].final = 1 - 2 * (q.x * q.x + q.z * q.z);
  }
  queue.free();
  world.free();
  return { layout, frames, total, last, hits };
}
