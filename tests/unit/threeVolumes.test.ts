import {afterEach, expect, it, vi} from 'vitest';
import * as THREE from 'three';
import {VolumeNodeMaterial} from 'three/webgpu';
import {float} from 'three/tsl';
import {SceneChangeDetector} from '../../src/renderer/sceneChangeDetector';
import {Engine, type SceneVolume} from '../../src/main';
import {THREESync, fromTHREEScene, type THREEVolumeOverride} from '../../src/three';

afterEach(() => { vi.restoreAllMocks(); });

function captureWarnings() {
  return vi.spyOn(console, 'warn').mockImplementation(() => {});
}

const bounds: SceneVolume['bounds'] = {min: [-1,-1,-1], max: [1,1,1]};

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
  const warn = captureWarnings();
  expect(update()).toBeUndefined();
  expect(update()).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^MuTracer: .*material\.userData\.mutracerVolume/), box);
  material.userData.mutracerVolume = {density:.4, anisotropy:.2};
  expect(update()).toEqual([{bounds, density:.4, anisotropy:.2}]);
  material.userData.mutracerVolume = null;
  expect(update).toThrow(/mutracerVolume/);
  delete material.userData.mutracerVolume;
  expect(update()).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  material.userData.mutracerVolume = {density:.2};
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

it('switches a basic material between a preview surface and a volume', () => {
  const material = new THREE.MeshBasicMaterial({transparent:true, opacity:.1, color:0xff0000});
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(2,2,2), material);
  const scene = new THREE.Scene().add(mesh);
  const engine = new Engine({canvas: {width:1, height:1} as HTMLCanvasElement});
  const sync = new THREESync(engine, {scene});
  const warn = captureWarnings();
  sync.update();
  expect(engine.scene!.meshes).toHaveLength(1);
  material.userData.mutracerVolume = {density:.2};
  sync.update();
  expect(engine.scene!.meshes).toHaveLength(0);
  expect(engine.scene!.volumes).toEqual([{bounds, density:.2}]);
  const detector = new SceneChangeDetector();
  detector.detect(engine.scene!);
  detector.commit();
  material.userData.mutracerVolume.density = -1;
  sync.update();
  expect(() => detector.detect(engine.scene!)).toThrow(/density/);
  material.userData.mutracerVolume.density = .3;
  sync.update();
  expect(detector.detect(engine.scene!).volumes).toBeTruthy();
  expect(engine.scene!.volumes).toEqual([{bounds, density:.3}]);
  delete material.userData.mutracerVolume;
  sync.update();
  expect(engine.scene!.volumes).toBeUndefined();
  expect(engine.scene!.meshes).toHaveLength(1);
  expect(warn).not.toHaveBeenCalled();
  sync.dispose();
});

it('rejects misplaced and conflicting volume settings', () => {
  const material = new THREE.MeshBasicMaterial();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
  const scene = new THREE.Scene().add(mesh);
  mesh.userData.mutracerVolume = {density:.2};
  expect(() => fromTHREEScene(scene)).toThrow(/mesh\.userData\.mutracerVolume.*material\.userData\.mutracerVolume/);
  delete mesh.userData.mutracerVolume;
  material.userData.mutracerVolume = {density:.2};
  material.userData.mutracerShadowCatcher = true;
  expect(() => fromTHREEScene(scene)).toThrow(/mutracerVolume.*mutracerShadowCatcher/);
});

it.each(['scatteringNode', 'scatteringEmissiveNode'])('keeps other meshes, lights and media when skipping %s', key => {
  const {scene, material, box} = volumeBox();
  const callback = vi.fn(() => float(1));
  Object.assign(material, {[key]:callback});
  const other = new THREE.MeshBasicMaterial();
  other.userData.mutracerVolume = {density:.01};
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()),
    new THREE.PointLight(), new THREE.Mesh(new THREE.BoxGeometry(2,2,2), other));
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
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^MuTracer: .*mutracerVolume/), box);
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
  const material = new THREE.MeshBasicMaterial();
  material.userData.mutracerVolume = {density:.1};
  const geometry = new THREE.BoxGeometry();
  const clipped = new THREE.SphereGeometry();
  clipped.setDrawRange(0, 6);
  const warn = captureWarnings();
  for (const mesh of [
    new THREE.Mesh(geometry, [material, new THREE.MeshStandardMaterial(), material]),
    new THREE.Mesh(geometry, [material, new VolumeNodeMaterial()]),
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
  material.userData.mutracerVolume = {density:.01};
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

it('combines scene volumes with fog and meshes on each sync without modifying the source list', () => {
  const {scene, material} = volumeBox();
  material.userData.mutracerVolume = {density:.4};
  scene.fog = new THREE.FogExp2(0, .25);
  scene.userData.mutracerFogBounds = bounds;
  const authored = Object.freeze([{bounds, density:.1}]);
  scene.userData.mutracerVolumes = authored;
  const expected = [authored[0], {bounds, density:.4}, {bounds, density:.25, color:[0,0,0]}];
  expect(fromTHREEScene(scene).volumes).toEqual(expect.arrayContaining(expected));
  const engine = new Engine({canvas: {width:1, height:1} as HTMLCanvasElement});
  const sync = new THREESync(engine, {scene});
  for (let i = 0; i < 2; i++) {
    sync.update();
    expect(engine.scene!.volumes).toHaveLength(3);
    expect(engine.scene!.volumes).toEqual(expect.arrayContaining(expected));
  }
  scene.userData.mutracerVolumes = [{bounds, density:.9}];
  sync.update();
  expect(engine.scene!.volumes).toContainEqual({bounds, density:.9});
  delete scene.userData.mutracerVolumes;
  sync.update();
  expect(engine.scene!.volumes).toHaveLength(2);
});
