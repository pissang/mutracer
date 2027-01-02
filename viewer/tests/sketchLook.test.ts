import * as THREE from 'three';
import { expect, it } from 'vitest';
import { SketchLook } from '../src/engine/sketchLook';

it('restores the environment the sketch set while the viewer lighting replaced it', () => {
  const scene = new THREE.Scene(), own = new THREE.Texture(), viewer = new THREE.Texture(), later = new THREE.Texture();
  scene.environment = own;
  scene.environmentIntensity = 0.7;
  const look = new SketchLook(scene);
  scene.environment = viewer;
  scene.environmentIntensity = 2;
  look.wrote();
  // A control dims the sketch's environment; a progressive load replaces it.
  scene.environmentIntensity = 0.3;
  scene.environment = later;
  look.absorb();
  scene.environment = viewer;
  scene.environmentIntensity = 2;
  look.wrote();
  look.absorb();
  look.restore();
  expect(scene.environment).toBe(later);
  expect(scene.environmentIntensity).toBe(0.3);
});
