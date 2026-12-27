import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Group, Mesh} from 'three';
import {createPhysics} from '../skills/mutracer-render/assets/physics.mjs';

function fixture() {
  const counts = {steps: 0, captures: 0, restores: 0, frees: 0};
  const root = new Group(), mesh = new Mesh();
  class World {
    ticks = 0;
    free() {
      assert.ok(!this.freed);
      this.freed = true;
      counts.frees++;
    }
    takeSnapshot() { return this.ticks; }
    static restoreSnapshot(snapshot) {
      assert.equal(snapshot, 0);
      counts.restores++;
      return new World();
    }
    step() {
      assert.ok(!this.freed);
      assert.equal(this.timestep, 1 / 120);
      this.ticks++;
      counts.steps++;
    }
    getRigidBody(handle) {
      assert.equal(handle, 3);
      return {
        handle,
        translation: () => ({x: this.ticks, y: 0, z: 0}),
        rotation: () => ({x: 0, y: 0, z: 0, w: 1}),
      };
    }
    getSoftBody(handle) {
      assert.equal(handle, 7);
      return {
        handle, numParticles: () => 3, boundary: () => new Uint32Array([0, 1, 2]),
        particlePositions: () => {
          assert.ok(!this.freed);
          counts.captures++;
          return new Float32Array([0, 0, this.ticks, 1, 0, 0, 0, 1, 0]);
        },
      };
    }
  }
  const setup = world => ({
    rigid: [{root, body: world.getRigidBody(3)}],
    deformable: [{mesh, body: world.getSoftBody(7)}],
  });
  return {World, setup, counts, root, mesh};
}

test('validation replay shares two samples and a long seek skips intermediate readbacks', () => {
  const f = fixture();
  const playback = createPhysics(f, 3600, 24, f.setup);
  assert.equal(f.counts.steps, 0);
  for (const index of [0, 1, 0, 0, 1, 0, 0, 1]) {
    playback.seek(index / 24);
    assert.equal(f.root.position.x, index * 5);
    assert.equal(f.mesh.geometry.attributes.position.getZ(0), index * 5);
  }
  assert.deepEqual(f.counts, {steps: 5, captures: 2, restores: 0, frees: 0});
  playback.seek(10);
  playback.seek(9.99);
  assert.equal(f.counts.steps, 1200);
  assert.equal(f.counts.captures, 4);
  assert.equal(f.counts.restores, 0);
  playback.dispose();
  playback.dispose();
  assert.equal(f.counts.frees, 1);
  assert.throws(() => playback.seek(0), /disposed/);
});

test('retry rebinds both kinds of body and matches baking at subframes and boundaries', () => {
  const live = fixture(), baked = fixture();
  const a = createPhysics(live, 2, 30, live.setup);
  const b = createPhysics(baked, 2, 30, baked.setup, {bake: true});
  assert.equal(baked.counts.frees, 1);
  assert.equal(baked.counts.steps, 240);
  a.seek(31 / 30);
  assert.equal(live.counts.steps, 124);
  for (const t of [0.125, 0.12, 0.5, 3, -1, 1.125, 0.125]) {
    a.seek(t);
    b.seek(t);
    assert.equal(live.root.position.x, Math.max(0, Math.min(2, t)) * 120);
    assert.deepEqual(live.root.position, baked.root.position);
    for (const key of ['position', 'normal']) {
      assert.deepEqual(live.mesh.geometry.attributes[key].array, baked.mesh.geometry.attributes[key].array);
    }
    assert.deepEqual(live.mesh.geometry.boundingBox, baked.mesh.geometry.boundingBox);
  }
  assert.throws(() => a.seek(NaN), /finite/);
  a.dispose();
  b.dispose();
  assert.equal(live.counts.restores, 3);
  assert.equal(live.counts.frees, 4);
  assert.equal(baked.counts.restores, 0);
  assert.equal(baked.counts.frees, 1);
});

test('a failed setup frees the world', () => {
  const f = fixture();
  assert.throws(() => createPhysics(f, 1, 24, () => { throw Error('bad shape'); }), /bad shape/);
  assert.equal(f.counts.frees, 1);
});
