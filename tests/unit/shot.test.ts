import { expect, it } from 'vitest';
import * as THREE from 'three';
import { fromTHREECamera } from '../../src/three';
import { OpenPBRMaterial } from '../../src/main';
import { applyLens, createMaterialXBinding } from '../../src/util/shot';

it('measures focus along the optical axis and rejects ambiguous names', () => {
  const camera = new THREE.PerspectiveCamera(), scene = new THREE.Scene();
  const subject = new THREE.Mesh(new THREE.BoxGeometry());
  subject.position.set(3, 0, -4);
  subject.name = 'screen';
  scene.add(subject);
  camera.userData.mutracerLens = { focusDistance: 'screen', fStop: 4 };
  const lens = () => applyLens(THREE, fromTHREECamera(camera), camera, scene);
  expect(lens()).toMatchObject({ focusDistance: 4, fStop: 4, sensorHeight: 24 });
  scene.add(subject.clone());
  expect(lens).toThrow(/one visible object/);
});

it('reuses a MaterialX variant without overwriting its shared base', () => {
  const bind = createMaterialXBinding(), source = new THREE.MeshStandardMaterial();
  const base = new OpenPBRMaterial(), mesh = { materials: [base] };
  source.userData.mutracerMaterialX = { values: { baseWeight: 0.23 } };
  const variant = bind(mesh, source);
  expect(mesh.materials[0]).toBe(variant);
  expect(variant?.baseWeight).toBe(0.23);
  expect(base.baseWeight).not.toBe(0.23);
  expect(bind({ materials: [base] }, source)).toBe(variant);
});
