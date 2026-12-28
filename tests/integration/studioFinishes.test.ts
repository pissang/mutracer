import { expect, it } from 'vitest';
import * as THREE from 'three';
import { fromTHREEScene } from '../../src/three';

const materials = new URL('../../cli/skills/mutracer-render/assets/studio/materials.mjs', import.meta.url);
const { finish }: { finish(T: typeof THREE, id: string): THREE.MeshPhysicalMaterial } = await import(materials.href);

function convert(source: THREE.MeshPhysicalMaterial) {
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(), source));
  return fromTHREEScene(scene).meshes[0].materials[0];
}

it('preserves Three.js edits to studio finishes through conversion', () => {
  const source = finish(THREE, 'plastic');
  Object.assign(source, {
    opacity: .45, anisotropy: .6, anisotropyRotation: .3, anisotropyMap: new THREE.DataTexture(),
    sheen: .4, specularIntensity: .75, iridescence: .65, dispersion: .1,
  });
  const m = convert(source);
  expect(m.anisotropyMap).toBeDefined();
  expect(m).toMatchObject({
    geometryOpacity: .45, specularAnisotropyModel: 'gltf', specularAnisotropy: .6,
    specularAnisotropyRotation: .3, fuzzWeight: .4, specularWeight: .75,
    thinFilmWeight: .65, transmissionDispersionScale: .1,
  });
});

it('retains the authored brush model, sheen and thin film units', () => {
  expect(convert(finish(THREE, 'brushed'))).toMatchObject({
    specularAnisotropyModel: 'openpbr', specularAnisotropy: .8,
  });
  expect(convert(finish(THREE, 'cotton'))).toMatchObject({ fuzzWeight: 1, fuzzRoughness: .8 });
  expect(convert(finish(THREE, 'pearl'))).toMatchObject({ thinFilmWeight: .6, thinFilmThickness: .4 });
});
