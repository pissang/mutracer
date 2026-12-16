import {expect, it} from 'vitest';
import * as THREE from 'three';
import {Engine, type SceneVolume} from '../../src/main';
import {THREESync, fromTHREEScene} from '../../src/three';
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
  const material = Object.assign(new THREE.Material(), {isVolumeNodeMaterial:true});
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(2,2,2), material);
  source.add(mesh);
  expect(() => fromTHREEScene(source)).toThrow(/mutracerVolume/);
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
