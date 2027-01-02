import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Mesh, PerspectiveCamera} from 'three';
import {applySurfaceFrame, bakeRigid, simulationStudio} from '../skills/mutracer-render/assets/simulation.mjs';

for (const mode of ['cloth', 'water', 'soft', 'smoke']) {
  test(`${mode} supports repeated and out-of-order poses`, async () => {
    const {model, poseAt} = await simulationStudio(mode, 1, 24);
    const camera = new PerspectiveCamera();
    const pose = t => {
      poseAt(t, camera);
      return model.children.map(mesh => [
        mesh.position.toArray(), mesh.scale.toArray(), structuredClone(mesh.material.userData),
        mesh.geometry.attributes.position.array.slice(), mesh.geometry.attributes.normal.array.slice(),
      ]);
    };
    const start = pose(0), mid = pose(0.537);
    assert.notDeepEqual(start, mid);
    pose(1);
    assert.deepEqual(pose(0.537), mid);
    assert.deepEqual(pose(0), start);
  });
}

test('rigid replay interpolates without advancing the world', () => {
  let steps = 0;
  const root = new Mesh();
  const world = {timestep: 0, step() { steps++; }};
  const body = {
    translation: () => ({x: steps * world.timestep, y: 0, z: 0}),
    rotation: () => ({x: 0, y: 0, z: 0, w: 1}),
  };
  const seek = bakeRigid(world, [{root, body}], 1, 24);
  const count = steps;
  for (const t of [1, 0.537, 0, 0.537]) {
    seek(t);
    assert.ok(Math.abs(root.position.x - t) < 1e-6);
    assert.equal(steps, count);
  }
});

test('surface replay handles empty frames and equal-size connectivity changes', () => {
  const mesh = new Mesh();
  const bytes = Buffer.alloc(57).subarray(1);
  bytes.writeUInt32LE(3);
  bytes.writeUInt32LE(1, 4);
  bytes.writeFloatLE(1, 20);
  bytes.writeFloatLE(1, 36);
  bytes.writeUInt32LE(1, 48);
  bytes.writeUInt32LE(2, 52);
  applySurfaceFrame(mesh, bytes);
  const first = mesh.geometry;
  assert.equal(first.attributes.normal.getZ(0), 1);
  bytes.writeFloatLE(2, 20);
  applySurfaceFrame(mesh, bytes);
  assert.equal(mesh.geometry, first);
  assert.equal(first.boundingBox.max.x, 2);
  applySurfaceFrame(mesh, Buffer.alloc(8));
  assert.equal(mesh.visible, false);
  bytes.writeUInt32LE(2, 48);
  bytes.writeUInt32LE(1, 52);
  applySurfaceFrame(mesh, bytes);
  assert.equal(mesh.visible, true);
  assert.notEqual(mesh.geometry, first);
  assert.equal(mesh.geometry.attributes.normal.getZ(0), -1);
  assert.throws(() => applySurfaceFrame(mesh, bytes.subarray(1)), /size/);
  bytes.writeUInt32LE(3, 52);
  assert.throws(() => applySurfaceFrame(mesh, bytes), /index/);
  bytes.writeFloatLE(NaN, 20);
  assert.throws(() => applySurfaceFrame(mesh, bytes), /position/);
});

test('cached shots seek by absolute time and clamp to the last export', async () => {
  for (const mode of ['cloth', 'water', 'soft']) {
    const reads = [];
    const shot = await simulationStudio(mode, 2, 24, i => {
      reads.push(i);
      return Buffer.alloc(8);
    });
    for (const time of [2, 0, 0.5, 0]) shot.poseAt(time, new PerspectiveCamera());
    assert.deepEqual(reads, [48, 1, 13, 1]);
  }
  await assert.rejects(simulationStudio('smoke', 2, 24, () => Buffer.alloc(8)), /--cache/);
});
