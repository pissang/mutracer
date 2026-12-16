import {afterEach, expect, it, vi} from 'vitest';
import * as THREE from 'three';
import {VolumeNodeMaterial} from 'three/webgpu';
import {color, float, Fn, int, uniform, vec3} from 'three/tsl';
import {Engine, type SceneVolume} from '../../src/main';
import {THREESync, fromTHREEScene, constantScattering, type THREEVolumeOverride} from '../../src/three';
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

it('accepts only the callable float literal or an unset scattering node', () => {
  const {scene, material} = volumeBox();
  const literal = float(2);
  const callback = constantScattering(literal);
  const result: typeof literal = callback();
  expect(result).toBe(literal);
  material.scatteringNode = callback;
  expect(fromTHREEScene(scene).volumes).toEqual([{bounds, density:.02}]);
  Object.assign(material, {scatteringNode: undefined});
  expect(fromTHREEScene(scene).volumes).toEqual([{bounds, density:.01}]);
  Reflect.deleteProperty(material, 'scatteringNode');
  expect(fromTHREEScene(scene).volumes).toEqual([{bounds, density:.01}]);
  const getter = vi.fn(() => callback);
  Object.defineProperty(material, 'scatteringNode', {get:getter});
  const warn = captureWarnings();
  expect(fromTHREEScene(scene).volumes).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  expect(getter).not.toHaveBeenCalled();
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

it('skips unsupported scattering and emission without executing shader callbacks', () => {
  const {scene, material, box} = volumeBox();
  const warn = captureWarnings();
  const callback = vi.fn(() => float(1));
  const convert = () => fromTHREEScene(scene);
  for (const input of [callback, Fn(callback), float(1), vec3(1), color(1,1,1), uniform(1), float(2).mul(3),
      // @ts-expect-error Integer literals also wrap a number but are not floats.
      constantScattering(int(1)),
      // @ts-expect-error A vector is not a scalar float.
      constantScattering(vec3(1)),
      // @ts-expect-error A neutral color is still a color node.
      constantScattering(color(1,1,1)),
      // @ts-expect-error A float-valued graph is not a literal.
      constantScattering(float(2).mul(3)),
      // @ts-expect-error A uniform is not a literal.
      constantScattering(uniform(1))]) {
    warn.mockClear();
    Object.assign(material, {scatteringNode: input});
    expect(convert().volumes).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^MuTracer: .*constantScattering.*THREEVolumeOverride/), box);
  }
  warn.mockClear();
  material.scatteringNode = constantScattering(float(1));
  Object.assign(material, {scatteringEmissiveNode: callback});
  expect(convert().volumes).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^MuTracer: .*emission/), box);
  warn.mockClear();
  material.scatteringNode = callback;
  material.userData.mutracerVolume = {density:.3};
  expect(convert().volumes).toEqual([{bounds, density:.3}]);
  expect(warn).not.toHaveBeenCalled();
  expect(callback).not.toHaveBeenCalled();
});

it('rejects invalid MuTracer scattering coefficients', () => {
  const {scene, material} = volumeBox();
  for (const k of [-1, NaN, Infinity, 1e41]) {
    material.scatteringNode = constantScattering(float(k));
    expect(() => fromTHREEScene(scene)).toThrow(/Mist.*constantScattering.*float32/);
  }
});

it('keeps other meshes, lights and media when skipping a volume', () => {
  const {scene, material, box} = volumeBox();
  material.scatteringNode = () => float(1);
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()),
    new THREE.PointLight(), new THREE.Mesh(new THREE.BoxGeometry(2,2,2), new VolumeNodeMaterial()));
  const warn = captureWarnings();
  const result = fromTHREEScene(scene);
  expect(result.meshes).toHaveLength(1);
  expect(result.lights).toHaveLength(1);
  expect(result.volumes).toEqual([{bounds, density:.01}]);
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^MuTracer: /), box);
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
