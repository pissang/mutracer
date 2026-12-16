import {expect, it, vi} from 'vitest';
import * as THREE from 'three';
import {VolumeNodeMaterial} from 'three/webgpu';
import {color, float, Fn, uniform, vec3} from 'three/tsl';
import {Engine, type SceneVolume} from '../../src/main';
import {THREESync, fromTHREEScene, constantScattering} from '../../src/three';
import {SceneChangeDetector} from '../../src/renderer/sceneChangeDetector';

const bounds: SceneVolume['bounds'] = {min: [-1,-1,-1], max: [1,1,1]};

it('tracks edits, rejected updates and removal of authored volumes', () => {
  const source = new THREE.Scene();
  const medium = {bounds, density: .1};
  source.userData.mutracerVolumes = [medium];
  const engine = new Engine({canvas: {width: 1, height: 1} as HTMLCanvasElement});
  const sync = new THREESync(engine, {scene: source});
  const detector = new SceneChangeDetector();
  const update = () => {
    sync.update();
    const changed = detector.detect(engine.scene!).volumes;
    detector.commit();
    return !!changed;
  };
  expect(update()).toBe(true);
  expect(update()).toBe(false);
  medium.density = -1;
  expect(update).toThrow(/density/);
  medium.density = .2;
  expect(update()).toBe(true);
  delete source.userData.mutracerVolumes;
  expect(update()).toBe(true);
  expect(engine.scene!.volumes).toBeUndefined();
  expect(update()).toBe(false);
  sync.dispose();
});

it('only approximates Three fog with explicit bounds', () => {
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xffffff, 2, 6);
  expect(fromTHREEScene(scene).volumes).toBeUndefined();
  scene.userData.mutracerFogBounds = bounds;
  expect(fromTHREEScene(scene).volumes).toEqual([{bounds, color:[1,1,1], density:Math.LN2/4}]);
  scene.fog = new THREE.FogExp2(0, .25);
  expect(fromTHREEScene(scene).volumes).toEqual([{bounds, color:[0,0,0], density:.25}]);
});

it('converts a visible volume box without a surface and preserves its world transform', () => {
  const source = new THREE.Scene();
  const material = new VolumeNodeMaterial();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(2,2,2), material);
  source.add(mesh);
  expect(fromTHREEScene(source).volumes).toEqual([{bounds, density:.01}]);
  material.userData.mutracerVolume = {density: .2};
  mesh.position.x = 2;
  mesh.scale.x = -2;
  const result = fromTHREEScene(source);
  expect(result.meshes).toHaveLength(0);
  expect(result.volumes).toEqual([{bounds:{min:[0,-1,-1],max:[4,1,1]}, density:.2}]);
  mesh.rotation.y = .5;
  expect(fromTHREEScene(source).volumes?.[0]).toEqual({bounds, density:.2, transform:mesh.matrixWorld.toArray()});
  mesh.visible = false;
  expect(fromTHREEScene(source).volumes).toBeUndefined();
});

function volumeBox() {
  const scene = new THREE.Scene();
  const material = new VolumeNodeMaterial();
  const box = new THREE.Mesh(new THREE.BoxGeometry(2,2,2), material);
  box.name = 'Mist';
  scene.add(box);
  return {scene, material, box};
}

it('reads neutral TSL literals and provides a callable Three.js scattering node', () => {
  const {scene, material} = volumeBox();
  for (const literal of [float(2), vec3(2), color(2,2,2)]) {
    const callback = constantScattering(literal);
    expect(callback()).toBe(literal);
    material.scatteringNode = callback;
    expect(fromTHREEScene(scene).volumes).toEqual([{bounds, density:.02}]);
    // Import-only scenes can carry the literal directly.
    Object.assign(material, {scatteringNode: literal});
    expect(fromTHREEScene(scene).volumes).toEqual([{bounds, density:.02}]);
  }
});

it('syncs literal changes, explicit overrides, visibility and removal without a surface', () => {
  const {scene, material, box} = volumeBox();
  const engine = new Engine({canvas: {width:1, height:1} as HTMLCanvasElement});
  const sync = new THREESync(engine, {scene});
  const update = () => {
    sync.update();
    expect(engine.scene!.meshes).toHaveLength(0);
    return engine.scene!.volumes;
  };
  material.scatteringNode = constantScattering(float(0));
  expect(update()).toEqual([{bounds, density:0}]);
  material.scatteringNode = constantScattering(float(10));
  expect(update()).toEqual([{bounds, density:.1}]);
  material.userData.mutracerVolume = {density:.4, anisotropy:.2};
  expect(update()).toEqual([{bounds, density:.4, anisotropy:.2}]);
  material.userData.mutracerVolume = null;
  expect(update).toThrow(/mutracerVolume/);
  delete material.userData.mutracerVolume;
  expect(update()).toEqual([{bounds, density:.1}]);
  material.visible = false;
  expect(update()).toBeUndefined();
  material.visible = true;
  expect(update()).toHaveLength(1);
  scene.remove(box);
  expect(update()).toBeUndefined();
  sync.dispose();
});

it('refuses opaque callbacks, graphs, emission and invalid coefficients without executing code', () => {
  const {scene, material} = volumeBox();
  const callback = vi.fn(() => float(1));
  const convert = () => fromTHREEScene(scene);
  for (const input of [callback, Fn(callback), uniform(1), float(2).mul(3),
      vec3(1,2,3), color(1,0,0), float(-1), float(NaN), float(Infinity)]) {
    Object.assign(material, {scatteringNode: input});
    expect(convert).toThrow(/Mist.*constantScattering.*mutracerVolume/);
  }
  material.scatteringNode = constantScattering(uniform(1));
  expect(convert).toThrow(/mutracerVolume/);
  material.scatteringNode = constantScattering(float(1));
  Object.assign(material, {scatteringEmissiveNode: callback});
  expect(convert).toThrow(/emission/);
  material.scatteringNode = callback;
  material.userData.mutracerVolume = {density:.3};
  expect(convert().volumes).toEqual([{bounds, density:.3}]);
  expect(callback).not.toHaveBeenCalled();
});
