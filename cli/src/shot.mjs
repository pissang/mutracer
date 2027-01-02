import {createHash} from 'node:crypto';
import {applyLens, createMaterialXBinding} from '../../src/util/shot.ts';
import * as THREE from 'three';
import * as mutracer from '../../src/main.ts';
import {validateSketchVolumes} from '../../src/util/threeVolumes.ts';
import {THREESync, fromTHREECamera} from '../../src/three.ts';
import {NativeSceneEncoder} from '../../native/src/scene-descriptor.ts';
import {DescriptorReplica,fullPacketParts} from '../../native/src/descriptor-transport.ts';
import {createSketchLibraries} from '../../viewer/src/engine/sketchLibraries.ts';
import {loaders} from './load.mjs';
import {strictConversion} from './strict.mjs';

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state,1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function approximateLegacy(material) {
  if (!material.isMeshLambertMaterial && !material.isMeshPhongMaterial) return;
  if (Object.keys(material).some(key => /map$/i.test(key) && material[key]?.isTexture)) return;
  return new mutracer.OpenPBRMaterial({
    baseColor: material.color.toArray(),
    specularRoughness: material.isMeshPhongMaterial ? Math.sqrt(2 / (Math.max(0, material.shininess) + 2)) : 1,
    specularColor: material.isMeshPhongMaterial ? material.specular.toArray() : [1,1,1],
    specularWeight: material.isMeshLambertMaterial ? 0 : 1,
    geometryOpacity: material.opacity,
    alphaMode: material.transparent ? 'blend' : 'auto',
    emissionColor: material.emissive.toArray(), emissionLuminance: material.emissiveIntensity,
  });
}

const libraries = createSketchLibraries(bytes =>
  import('data:text/javascript;base64,' + Buffer.from(bytes).toString('base64')));

export async function prepare(module, url, worker, settings, defaults, {observeHash, observeCompare, trackAssets = true} = {}) {
  if (typeof module.setup !== 'function' || typeof module.frame !== 'function') {
    throw new Error('Export setup(context) and frame(context) from the shot module.');
  }
  const dependencies = trackAssets ? new Map() : undefined;
  const shared = await libraries(module.requires, dependencies);
  const setup = await module.setup({...shared, THREE, size:[...settings.size], load:loaders(worker,url,dependencies), mutracer, rng:rng(settings.seedValue)});
  const {scene,camera} = setup ?? {};
  const threeScene = scene?.isScene;
  const threeCamera = camera?.isPerspectiveCamera || camera?.isOrthographicCamera;
  const nativeScene = !threeScene && Array.isArray(scene?.meshes) && Array.isArray(scene?.lights);
  if (!(threeScene && threeCamera || nativeScene && (threeCamera || camera instanceof mutracer.Camera))) {
    throw new Error('setup must return a Three.js Scene and camera, or a MuTracer scene with a Three.js or MuTracer camera.');
  }
  if (threeScene) validateSketchVolumes(scene);
  const projection = threeCamera && {
    aspect:camera.aspect, matrix:camera.projectionMatrix.clone(), inverse:camera.projectionMatrixInverse.clone()
  };
  const sink = {};
  const legacy = new WeakMap();
  const applyMaterialX = createMaterialXBinding();
  const materialNames = new WeakMap();
  const sync = threeScene ? new THREESync(sink, {
    scene, camera, convertMaterial:approximateLegacy,
    onMeshConverted(mesh, source, group) {
      const original = Array.isArray(source.material) ? source.material[group.materialIndex ?? 0] : source.material;
      if (original?.name) materialNames.set(mesh.materials[0], original.name);
      const converted = applyMaterialX(mesh, original);
      if (!converted) return;
      if (original.name) materialNames.set(converted, original.name);
    },
  }) : undefined;
  const replica = new DescriptorReplica(data => {
    observeHash?.(data.byteLength);
    return createHash('sha256').update(data).digest();
  },observeCompare);
  const encoder = new NativeSceneEncoder(async () => {throw new Error('Use a loaded HDR texture for the environment.');}, undefined, 'ordered',replica);
  let revision;
  async function encodeFrame(scene, lens, forceFull) {
    if (forceFull) {
      encoder.reset();
      replica.reset();
      revision = undefined;
    }
    const prepared = await encoder.prepare(scene,lens,settings.size);
    const descriptor = replica.apply(prepared.parts);
    const data = Buffer.from(descriptor.buffer,descriptor.byteOffset,descriptor.byteLength);
    const previous = revision;
    const current = revision = {};
    prepared.accept();
    let source;
    return {...prepared,descriptor:data,previous,revision,fullParts:()=>fullPacketParts(descriptor.length,[descriptor]),
      get source() {
        if (source === undefined && current !== revision) throw Error('Scene fingerprint requested after the next pose.');
        return source ??= replica.fingerprint();
      },
    };
  }
  return {
    geometryCuts: module.experimentalGeometryCuts ?? [],
    artifactEvents: module.artifactEvents ?? [],
    get aovNames() {
      const meshes = (sync ? sink.scene : scene).meshes;
      const materials = [...new Set(meshes.flatMap(mesh => mesh.materials))];
      return {objects: meshes.map(mesh => mesh.name || null),
        materials: materials.map(material => materialNames.get(material) || material.name || null)};
    },
    get materialsByMeshName() {
      const meshes = (sync ? sink.scene : scene).meshes;
      const materials = [...new Set(meshes.flatMap(mesh => mesh.materials))];
      return Object.fromEntries(meshes.filter(mesh => mesh.name)
        .map(mesh => [mesh.name, mesh.materials.map(material => materials.indexOf(material) + 1)]));
    },
    get assets() { return [...dependencies ?? []].sort(([a],[b]) => a.localeCompare(b)); },
    async frame(t, index, forceFull = false) {
      await module.frame({t,frame:index,scene,camera,state:{...defaults}});
      if (threeCamera) {
        if (camera.isPerspectiveCamera) camera.aspect = settings.size[0] / settings.size[1];
        camera.updateProjectionMatrix();
      }
      if (!sync) {
        const lens = threeCamera ? applyLens(THREE, fromTHREECamera(camera),camera,undefined) : camera;
        return encodeFrame(scene,lens,forceFull);
      }
      scene.traverseVisible(node => {
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        for (const material of materials) {
          if (!material?.isMeshLambertMaterial && !material?.isMeshPhongMaterial) continue;
          const snapshot = JSON.stringify([material.color,material.specular,material.shininess,material.opacity,material.transparent,material.emissive,material.emissiveIntensity, Object.keys(material).filter(key => /map$/i.test(key) && material[key]?.isTexture)]);
          const previous = legacy.get(material);
          if (previous && previous !== snapshot) material.needsUpdate = true;
          legacy.set(material,snapshot);
        }
      });
      strictConversion(scene,()=>sync.update());
      const nativeCamera = sink.camera ?? fromTHREECamera(camera);
      nativeCamera.fStop = 0;
      nativeCamera.focusDistance = 10;
      nativeCamera.sensorHeight = 24;
      return encodeFrame(sink.scene,applyLens(THREE,nativeCamera,camera,scene),forceFull);
    },
    dispose() {
      if (projection) {
        if (camera.isPerspectiveCamera) camera.aspect = projection.aspect;
        camera.projectionMatrix.copy(projection.matrix);
        camera.projectionMatrixInverse.copy(projection.inverse);
      }
      sync?.dispose();
    },
  };
}
