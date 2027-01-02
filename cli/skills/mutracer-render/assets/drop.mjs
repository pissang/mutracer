import * as THREE from 'three';
import {createPhysics, rapier} from './physics.mjs';

// Freeze the full parent transform, including shear from scaled, rotated ancestors.
// The returned group belongs under an identity parent. The source stays editable.
export function bindPart(R, world, part, friction, restitution) {
  part.updateWorldMatrix(true, true);
  const box = new THREE.Box3().setFromObject(part, true);
  if (box.isEmpty()) throw Error('Expected a solid part');
  const centre = box.getCenter(new THREE.Vector3());
  const offset = new THREE.Matrix4().makeTranslation(centre.clone().negate());
  const shapes = [];
  part.traverse(mesh => {
    if (!mesh.isMesh) return;
    if (mesh.isSkinnedMesh || mesh.isInstancedMesh || mesh.isBatchedMesh || mesh.morphTargetInfluences)
      throw Error('Convert animated or instanced geometry to ordinary meshes first');
    const transform = offset.clone().multiply(mesh.matrixWorld);
    const position = mesh.geometry.getAttribute('position');
    const points = new Float32Array(3 * position.count);
    const v = new THREE.Vector3();
    for (let i = 0; i < position.count; i++)
      v.fromBufferAttribute(position, i).applyMatrix4(transform).toArray(points, i * 3);
    const shape = R.ColliderDesc.convexHull(points);
    if (!shape) throw Error('Cannot fit a convex solid to ' + mesh.name);
    shapes.push(shape.setFriction(friction).setRestitution(restitution));
  });
  if (!shapes.length) throw Error('Expected a mesh');
  const body = world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(...centre.toArray()).setCcdEnabled(true));
  for (const shape of shapes) world.createCollider(shape, body);

  const root = new THREE.Group();
  root.position.copy(centre);
  const visual = part.clone();
  visual.matrixAutoUpdate = false;
  visual.matrix.multiplyMatrices(offset, part.matrixWorld);
  root.add(visual);
  return {body, root};
}

export async function dropStudio({model, centre, span, ground}, duration, fps, options = {}) {
  const R = await rapier();
  const lift = span * 0.72;
  const {seek, dispose, root} = createPhysics(R, duration, fps, world => {
    world.lengthUnit = span;
    const friction = 0.52, restitution = 0.55;
    const pair = bindPart(R, world, model, friction, restitution);
    pair.body.setTranslation({...centre, y: centre.y + lift}, true);
    pair.body.setAngvel({x: 0, y: 1, z: -0.95}, true);
    world.createCollider(R.ColliderDesc.cuboid(5 * span, span, 5 * span)
      .setTranslation(centre.x, ground - span, centre.z)
      .setFriction(friction).setRestitution(restitution));
    return {rigid: [pair], root: pair.root};
  }, options);
  const target = centre.clone();
  target.y += lift * 0.45;
  return {
    model: root, centre: target, span, ground, dispose,
    poseAt(t, camera) {
      seek(t);
      const yaw = 0.42 - 0.65 * t / duration;
      camera.position.set(3 * Math.sin(yaw), 1, 3 * Math.cos(yaw)).multiplyScalar(span).add(target);
    },
  };
}
