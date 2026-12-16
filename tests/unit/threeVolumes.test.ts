import {afterEach, expect, it, vi} from 'vitest';
import * as THREE from 'three';
import {VolumeNodeMaterial} from 'three/webgpu';
import {float} from 'three/tsl';
import {Engine, type SceneVolume} from '../../src/main';
import {THREESync, fromTHREEScene, type THREEVolumeOverride} from '../../src/three';
import {SceneChangeDetector} from '../../src/renderer/sceneChangeDetector';

afterEach(() => { vi.restoreAllMocks(); });

function captureWarnings() {
  return vi.spyOn(console, 'warn').mockImplementation(() => {});
}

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

it('uses the default density for null, undefined and absent nodes', () => {
  const {scene, material} = volumeBox();
  const warn = captureWarnings();
  for (const value of [null, undefined]) {
    Object.assign(material, {scatteringNode:value, scatteringEmissiveNode:value});
    expect(fromTHREEScene(scene).volumes).toEqual([{bounds, density:.01}]);
  }
  Reflect.deleteProperty(material, 'scatteringNode');
  Reflect.deleteProperty(material, 'scatteringEmissiveNode');
  expect(fromTHREEScene(scene).volumes).toEqual([{bounds, density:.01}]);
  expect(warn).not.toHaveBeenCalled();
});

it('allows density fields on a volume override but takes all shape data from the mesh', () => {
  const {scene, material, box} = volumeBox();
  const medium: THREEVolumeOverride = {
    density:.2, noise:{size:[1,2,3], offset:[1,0,0]}, edgeFade:.3, heightFalloff:.1, baseHeight:0
  };
  material.userData.mutracerVolume = medium;
  box.position.x = 1;
  expect(fromTHREEScene(scene).volumes).toEqual([{...medium, bounds:{min:[0,-1,-1], max:[2,1,1]}}]);
  for (const invalid of [null, 1, 'mist', []]) {
    material.userData.mutracerVolume = invalid;
    expect(() => fromTHREEScene(scene)).toThrow(/Mist.*THREEVolumeOverride/);
  }
  for (const patch of [{shape:'box'}, {shape:'ellipsoid'}, {bounds}, {transform:box.matrixWorld.toArray()}]) {
    material.userData.mutracerVolume = {...medium, ...patch};
    expect(() => fromTHREEScene(scene)).toThrow(/Mist.*THREEVolumeOverride/);
  }
});

it('syncs explicit overrides, visibility and removal without a surface', () => {
  const {scene, material, box} = volumeBox();
  const engine = new Engine({canvas: {width:1, height:1} as HTMLCanvasElement});
  const sync = new THREESync(engine, {scene});
  const update = () => {
    sync.update();
    expect(engine.scene!.meshes).toHaveLength(0);
    return engine.scene!.volumes;
  };
  expect(update()).toEqual([{bounds, density:.01}]);
  material.userData.mutracerVolume = {density:.4, anisotropy:.2};
  expect(update()).toEqual([{bounds, density:.4, anisotropy:.2}]);
  material.userData.mutracerVolume = null;
  expect(update).toThrow(/mutracerVolume/);
  delete material.userData.mutracerVolume;
  expect(update()).toEqual([{bounds, density:.01}]);
  material.visible = false;
  expect(update()).toBeUndefined();
  material.visible = true;
  expect(update()).toHaveLength(1);
  scene.remove(box);
  expect(update()).toBeUndefined();
  sync.dispose();
});

it('uses the whole shared override without reading either preview node', () => {
  const {scene, material, box} = volumeBox();
  const other = new THREE.Mesh(box.geometry, material);
  other.position.x = 2;
  scene.add(other);
  const warn = captureWarnings();
  const getter = vi.fn(() => float(1));
  for (const key of ['scatteringNode', 'scatteringEmissiveNode'])
    Object.defineProperty(material, key, {get:getter});
  material.userData.mutracerVolume = {density:.3, anisotropy:.2};
  expect(fromTHREEScene(scene).volumes).toEqual([
    {bounds, density:.3, anisotropy:.2},
    {bounds:{min:[1,-1,-1], max:[3,1,1]}, density:.3, anisotropy:.2}
  ]);
  material.userData.mutracerVolume = {density:.2};
  expect(fromTHREEScene(scene).volumes?.[0]).toEqual({bounds, density:.2});
  expect(warn).not.toHaveBeenCalled();
  expect(getter).not.toHaveBeenCalled();
  delete material.userData.mutracerVolume;
  expect(fromTHREEScene(scene).volumes).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  expect(getter).not.toHaveBeenCalled();
});

it('rejects a volume override on a surface material, including in a material array', () => {
  const surface = new THREE.MeshStandardMaterial();
  surface.userData.mutracerVolume = {density:.2};
  for (const material of [surface, [new VolumeNodeMaterial(), surface]]) {
    const scene = new THREE.Scene().add(new THREE.Mesh(new THREE.BoxGeometry(), material));
    expect(() => fromTHREEScene(scene)).toThrow(/mutracerVolume.*VolumeNodeMaterial/);
  }
});

it.each(['scatteringNode', 'scatteringEmissiveNode'])('keeps other meshes, lights and media when skipping %s', key => {
  const {scene, material, box} = volumeBox();
  const callback = vi.fn(() => float(1));
  Object.assign(material, {[key]:callback});
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()),
    new THREE.PointLight(), new THREE.Mesh(new THREE.BoxGeometry(2,2,2), new VolumeNodeMaterial()));
  const warn = captureWarnings();
  const result = fromTHREEScene(scene);
  expect(result.meshes).toHaveLength(1);
  expect(result.lights).toHaveLength(1);
  expect(result.volumes).toEqual([{bounds, density:.01}]);
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^MuTracer: .*mutracerVolume.*THREEVolumeOverride/), box);
  expect(callback).not.toHaveBeenCalled();
});

it('warns once per shared material and scene across updates, and recovers after edits', () => {
  const {scene, material, box} = volumeBox();
  material.scatteringNode = () => float(1);
  scene.add(new THREE.Mesh(box.geometry, material));
  Object.assign(scene, {fogNode: float(1)});
  const engine = new Engine({canvas: {width:1, height:1} as HTMLCanvasElement});
  const sync = new THREESync(engine, {scene});
  const warn = captureWarnings();
  sync.update();
  sync.update();
  expect(engine.scene!.volumes).toBeUndefined();
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^MuTracer: .*fogNode/), scene);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^MuTracer: .*scatteringNode/), box);
  material.userData.mutracerVolume = {density:.1};
  sync.update();
  expect(engine.scene!.volumes).toHaveLength(2);
  delete material.userData.mutracerVolume;
  sync.update();
  expect(engine.scene!.volumes).toBeUndefined();
  expect(warn).toHaveBeenCalledTimes(2);
  sync.dispose();
});

it('warns and omits unsupported volume meshes including partial spheres', () => {
  const material = new VolumeNodeMaterial();
  const geometry = new THREE.BoxGeometry();
  const clipped = new THREE.SphereGeometry();
  clipped.setDrawRange(0, 6);
  const warn = captureWarnings();
  for (const mesh of [
    new THREE.Mesh(geometry, [material, new THREE.MeshStandardMaterial(), material]),
    new THREE.InstancedMesh(geometry, material, 1),
    new THREE.SkinnedMesh(geometry, material),
    new THREE.BatchedMesh(1, 24, 36, material),
    new THREE.Mesh(new THREE.PlaneGeometry(), material),
    new THREE.Mesh(new THREE.SphereGeometry(1, 16, 8, 0, Math.PI), material),
    new THREE.Mesh(new THREE.SphereGeometry(1, 16, 8, 0, Math.PI*2, .2, Math.PI-.2), material),
    new THREE.Mesh(clipped, material)
  ]) {
    warn.mockClear();
    const result = fromTHREEScene(new THREE.Scene().add(mesh));
    expect(result.volumes).toBeUndefined();
    expect(result.meshes).toHaveLength(0);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^MuTracer: /), mesh);
  }
});

it('fits ellipsoids to local sphere bounds and retains the full world transform', () => {
  const scene = new THREE.Scene();
  const material = new VolumeNodeMaterial();
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(), material);
  const parent = new THREE.Group().add(mesh);
  scene.add(parent);
  expect(fromTHREEScene(scene).volumes).toEqual([
    {shape:'ellipsoid', density:.01, bounds, transform:new THREE.Matrix4().toArray()}
  ]);
  mesh.geometry = new THREE.SphereGeometry(2, 9, 7, .3).translate(1,2,3);
  mesh.scale.set(2,3,4);
  mesh.rotation.y = .6;
  parent.position.set(4,5,6);
  material.userData.mutracerVolume = {density:.3};
  const result = fromTHREEScene(scene);
  const local = new THREE.Box3().setFromBufferAttribute(mesh.geometry.getAttribute('position') as THREE.BufferAttribute);
  expect(result.meshes).toHaveLength(0);
  expect(result.volumes).toEqual([{shape:'ellipsoid', density:.3, transform:mesh.matrixWorld.toArray(),
    bounds:{min:local.min.toArray(), max:local.max.toArray()}}]);
});
