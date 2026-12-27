import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BoxGeometry, Group, Mesh, Vector3} from 'three';
import {bindPart} from '../skills/mutracer-render/assets/drop.mjs';

test('compound hulls and the cloned visual preserve scaled, rotated ancestors', () => {
  const parent = new Group(), part = new Group();
  parent.position.set(2, 5, -1);
  parent.scale.set(2, 0.5, 3);
  parent.rotation.y = 0.3;
  parent.add(part);
  part.rotation.z = 0.6;
  for (const x of [-1, 1]) {
    const mesh = new Mesh(new BoxGeometry(0.8, 1, 0.3));
    mesh.position.x = x;
    part.add(mesh);
  }
  const shapes = [];
  const R = {
    ColliderDesc: {convexHull: points => ({
      points,
      setFriction(f) { this.friction = f; return this; },
      setRestitution(r) { this.restitution = r; return this; },
    })},
    RigidBodyDesc: {dynamic: () => ({
      setTranslation(...xyz) { this.position = new Vector3(...xyz); return this; },
      setCcdEnabled() { return this; },
    })},
  };
  const world = {
    createRigidBody: desc => desc,
    createCollider: shape => shapes.push(shape),
  };
  const {root, body} = bindPart(R, world, part, 0.4, 0.7);
  assert.equal(part.parent, parent);
  assert.equal(shapes.length, 2);
  root.updateMatrixWorld();
  shapes.forEach(({points, friction, restitution}, i) => {
    assert.equal(friction, 0.4);
    assert.equal(restitution, 0.7);
    const original = part.children[i], visual = root.children[0].children[i];
    const position = original.geometry.attributes.position;
    for (let j = 0; j < position.count; j++) {
      const local = new Vector3().fromBufferAttribute(position, j);
      const expected = local.clone().applyMatrix4(original.matrixWorld);
      const collider = new Vector3().fromArray(points, 3 * j).add(body.position);
      assert.ok(expected.distanceTo(collider) < 1e-6);
      assert.ok(expected.distanceTo(local.applyMatrix4(visual.matrixWorld)) < 1e-12);
    }
  });
});
