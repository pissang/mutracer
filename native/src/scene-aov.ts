// AOV identity and history packets of a retained native scene.
import {aovCameraFrame, packAovScene, writeAovCamera, type AovSceneSource} from '../../src/renderer/aovScene.js';
import {AovPrimitiveCache} from '../../src/renderer/AovPrimitiveCache.js';
import {AovHistory} from '../../src/renderer/aov.js';
import type {BLASInstance, FlattendBVH} from '../../src/renderer/bvhAccel.js';
import type {MeshInstances} from '../../src/renderer/packedMeshInstances.js';
import type Camera from '../../src/scene/Camera.js';
import type {Mat4} from '../../src/types.js';
import type Geometry from '../../src/scene/Geometry.js';
import type MeshState from '../../src/scene/MeshState.js';
import type {HardwareScene, PreparedScene} from './hardware-scene.js';
import type MaterialState from '../../src/scene/MaterialState.js';

/** Retained scene fields that AOV packets read. */
export interface AovRetainedScene {
  prepared: PreparedScene;
  meshes: MeshState[];
  instances: MeshInstances;
  tlas: FlattendBVH;
  blases: BLASInstance[];
  hardware?: HardwareScene;
}

// Inputs of the camera-independent packet words. Instances are replaced with
// the TLAS, and refits copy it, so the TLAS identity covers instance edits.
interface PacketKey {
  tlas: FlattendBVH; meshes: MeshState[]; blases: BLASInstance[]; materials: MaterialState[]; bindings: AovSceneSource['instanceBindings'];
  geometries: Geometry[]; versions: Uint32Array; hardware?: AovRetainedScene['hardware'];
  primitiveIds: Uint32Array; capturePositions: boolean; identities: number;
}

// Per-retained-scene identity data; camera and rigid transforms do not change
// primitive correspondence or geometry content signatures.
interface AovCache {
  primitives: AovPrimitiveCache;
  signatures: Map<Geometry, {version: number; topology: number; value: Uint32Array}>;
  hardware?: AovRetainedScene['hardware']; hardwareIds?: Uint32Array;
  packet?: {key: PacketKey; revision: number; bytes: Uint8Array; sceneRevision: number};
}
const aovCaches = new Map<number, AovCache>();
let nextBodyRevision = 1;

export function releaseAovPackets(token: number) { aovCaches.delete(token); }

function packetKey(state: AovRetainedScene, primitiveIds: Uint32Array, capturePositions: boolean): PacketKey {
  let identities = 2166136261;
  for (const material of state.prepared.materials) identities = Math.imul(identities ^ material.aovId, 16777619) >>> 0;
  for (const mesh of state.meshes) identities = Math.imul(identities ^ mesh.aovId, 16777619) >>> 0;
  const geometries = state.prepared.geometries, versions = new Uint32Array(geometries.length * 2);
  for (let i = 0; i < geometries.length; i++) { versions[2 * i] = geometries[i].version; versions[2 * i + 1] = geometries[i].topologyVersion; }
  return {tlas: state.tlas, meshes: state.meshes, blases: state.blases, materials: state.prepared.materials, bindings: state.prepared.instanceBindings, geometries: geometries.slice(),
    versions, hardware: state.hardware, primitiveIds, capturePositions, identities};
}

function sameKey(a: PacketKey, b: PacketKey): boolean {
  if (a.tlas !== b.tlas || a.meshes !== b.meshes || a.blases !== b.blases || a.materials !== b.materials || a.bindings !== b.bindings || a.hardware !== b.hardware
    || a.primitiveIds !== b.primitiveIds || a.capturePositions !== b.capturePositions || a.identities !== b.identities
    || a.geometries.length !== b.geometries.length || a.versions.length !== b.versions.length) return false;
  for (let i = 0; i < a.geometries.length; i++) if (a.geometries[i] !== b.geometries[i]) return false;
  for (let i = 0; i < a.versions.length; i++) if (a.versions[i] !== b.versions[i]) return false;
  return true;
}

function primitiveIdsOf(state: AovRetainedScene, cache: AovCache): Uint32Array {
  if (!state.hardware) return cache.primitives.get({blases: state.blases, geometries: state.prepared.geometries}, state.tlas);
  if (cache.hardware !== state.hardware || !cache.hardwareIds) {
    cache.hardware = state.hardware;
    cache.hardwareIds = new Uint32Array(state.prepared.geometries.reduce((n, g) => n + g.indexArray.length, 0) / 3);
    for (const geometry of state.hardware.geometries) {
      for (let t = 0; t < geometry.indexCount / 3; t++) cache.hardwareIds[geometry.indexOffset / 3 + t] = t;
    }
  }
  return cache.hardwareIds;
}

// The host publishes AOV targets for one engine scene revision; every scene
// edit raises it, camera moves do not. While it and the retained objects are
// unchanged, the cached body is current without walking the scene.
function unchangedScene(cached: NonNullable<AovCache['packet']>, state: AovRetainedScene, capturePositions: boolean, sceneRevision: number): boolean {
  const key = cached.key;
  return sceneRevision !== 0 && cached.sceneRevision === sceneRevision && key.capturePositions === capturePositions && key.tlas === state.tlas
    && key.meshes === state.meshes && key.blases === state.blases && key.materials === state.prepared.materials && key.hardware === state.hardware;
}

/**
 * Snapshots stable identities and transforms for an independent AOV target.
 * Only the header depends on the camera: while the retained scene is unchanged,
 * the previous packet is returned with its camera words rewritten, so callers
 * copy the result before the next call for the same token. When the caller
 * supplies a matching `knownBodyRevision`, only the 52-word camera header is
 * returned (flag bit 1) to avoid copying the full scene body across FFI. A
 * nonzero `sceneRevision` lets an unchanged scene skip building the cache key.
 */
export function aovPacket(state: AovRetainedScene, token: number, camera: Camera, width: number, height: number,
  projection: Mat4, capturePositions: boolean, knownBodyRevision = 0, sceneRevision = 0): Uint8Array {
  let cache = aovCaches.get(token);
  if (!cache) { cache = {primitives: new AovPrimitiveCache(), signatures: new Map()}; aovCaches.set(token, cache); }
  const cached = cache.packet;
  const fast = cached ? unchangedScene(cached, state, capturePositions, sceneRevision) : false;
  const primitiveIds = fast && cached ? cached.key.primitiveIds : primitiveIdsOf(state, cache);
  const key = fast && cached ? cached.key : packetKey(state, primitiveIds, capturePositions);
  if (cached && (fast || sameKey(cached.key, key))) {
    cached.sceneRevision = sceneRevision;
    const header = new Uint32Array(cached.bytes.buffer, cached.bytes.byteOffset + 16, 52);
    const frame = aovCameraFrame(camera, projection);
    writeAovCamera(header, frame, projection);
    new Float32Array(header.buffer, header.byteOffset, 16).set(frame.viewProjection);
    if (knownBodyRevision !== 0 && knownBodyRevision === cached.revision) {
      const compact = new Uint32Array(56);
      compact.set([1, 52, cached.revision, 1]);
      compact.set(header, 4);
      return new Uint8Array(compact.buffer);
    }
    return cached.bytes;
  }
  const packed = packAovScene({...state.prepared, instances: state.instances, blases: state.blases}, state.tlas, camera,
    width, height, new AovHistory(), primitiveIds, true, projection);
  const words = packed.words, floats = new Float32Array(words.buffer);
  floats.set(packed.frame.viewProjection);
  // Content revisions survive full publications. Hash shared geometry once,
  // even when one mesh contributes many linear or packed instances.
  const geometrySignatures = cache.signatures;
  const currentGeometries = new Set(state.meshes.map(mesh => mesh.geometry));
  for (const geometry of geometrySignatures.keys()) if (!currentGeometries.has(geometry)) geometrySignatures.delete(geometry);
  const objectSignatures = new Map<number, Uint32Array>();
  for (const mesh of state.meshes) {
    let signature = geometrySignatures.get(mesh.geometry);
    if (!signature || signature.version !== mesh.geometry.version || signature.topology !== mesh.geometry.topologyVersion) {
      let topology = 2166136261, vertices = 2166136261;
      for (const value of mesh.geometry.indexArray) topology = Math.imul(topology ^ value, 16777619) >>> 0;
      const position = new Float32Array(mesh.geometry.position.array);
      for (const value of new Uint32Array(position.buffer)) vertices = Math.imul(vertices ^ value, 16777619) >>> 0;
      signature = {version: mesh.geometry.version, topology: mesh.geometry.topologyVersion, value: new Uint32Array([topology, vertices, position.length])};
      geometrySignatures.set(mesh.geometry, signature);
    }
    objectSignatures.set(mesh.aovId, signature.value);
  }
  // Retain one local-space vertex snapshot per geometry for motion-enabled renders.
  const positions = new Map<number, Float32Array>();
  const geometryOffsets = new Map<Geometry, number>();
  const objectOffsets = new Map<number, number>();
  let packetWords = words.length;
  if (capturePositions) for (const mesh of state.meshes) {
    let offset = geometryOffsets.get(mesh.geometry);
    if (offset === undefined) {
      offset = packetWords;
      const vertices = mesh.geometry.position.array;
      positions.set(offset, new Float32Array(vertices));
      packetWords += vertices.length;
      geometryOffsets.set(mesh.geometry, offset);
    }
    objectOffsets.set(mesh.aovId, offset);
  }
  words[19] = words.length;
  for (let i = 0; i < packed.frame.instances.length; i++) {
    const instance = packed.frame.instances[i], offset = 52 + i * 24;
    floats.set(instance.transform, offset + 4);
    words.set(objectSignatures.get(instance.object)!, offset + 20);
    words[offset + 23] = objectOffsets.get(instance.object) ?? 0;
  }
  const revision = nextBodyRevision;
  nextBodyRevision = ((nextBodyRevision + 1) >>> 0) || 1;
  const result = new Uint32Array(4 + packetWords); result.set([1, packetWords, revision, 0]); result.set(words, 4);
  const data = new Float32Array(result.buffer);
  for (const [offset, vertices] of positions) data.set(vertices, 4 + offset);
  cache.packet = {key, revision, bytes: new Uint8Array(result.buffer), sceneRevision};
  return cache.packet.bytes;
}
