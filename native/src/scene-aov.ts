// AOV identity and history packets of a retained native scene.
import {aovCameraFrame, packAovScene, writeAovCamera, type AovSceneSource} from '../../src/renderer/aovScene.js';
import {AovPrimitiveCache} from '../../src/renderer/AovPrimitiveCache.js';
import {AovHistory} from '../../src/renderer/aov.js';
import type {BLASInstance, FlattendBVH} from '../../src/renderer/bvhAccel.js';
import {readMeshInstance, meshInstancesLength, type MeshInstances} from '../../src/renderer/packedMeshInstances.js';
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
  compact: Uint32Array;
  primitives: AovPrimitiveCache;
  signatures: Map<Geometry, {version: number; topology: number; value: Uint32Array}>;
  hardware?: AovRetainedScene['hardware']; hardwareIds?: Uint32Array;
  packet?: {sourceSlots: Uint32Array; dirty: Map<number, boolean>; key: PacketKey; revision: number; bytes: Uint8Array; sceneRevision: number};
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

// Refit preserves GPU slot order. Accumulate only accepted slots, including
// multiple transforms/deformations between requests. Rebuilds replace the TLAS.
export function acceptAovRefit(token: number, previous: FlattendBVH, state: AovRetainedScene, dirty: ReadonlySet<number>, deformed: boolean) {
  const cache = aovCaches.get(token), packet = cache?.packet;
  if (!packet || !cache || packet.key.tlas !== previous || packet.key.hardware !== state.hardware) return;
  for (const slot of dirty) {
    packet.dirty.set(slot, deformed || !!packet.dirty.get(slot));
    if (deformed) {
      const binding = Array.isArray(state.instances) ? slot : state.instances.bindingIndices[slot];
      cache.signatures.delete(packet.key.bindings[binding].mesh.geometry);
    }
  }
  const key = packet.key;
  key.tlas = state.tlas; key.blases = state.blases; key.meshes = state.meshes;
  key.bindings = state.prepared.instanceBindings;
}

function positionHash(position: Float32Array) {
  let hash = 2166136261;
  for (const value of new Uint32Array(position.buffer, position.byteOffset, position.length)) hash = Math.imul(hash ^ value, 16777619) >>> 0;
  return hash;
}

function bodyRevision() {
  const revision = nextBodyRevision;
  // Never reuse a revision that might still be held by a different target.
  if (revision) nextBodyRevision = (revision + 1) >>> 0;
  return revision;
}

// Patch the retained full packet in place. Flag 2 carries the same camera
// header, base revision and (word offset, length, words) for each changed
// instance and shared vertex span. A stale consumer gets the full packet.
function refitPacket(packet: NonNullable<AovCache['packet']>, state: AovRetainedScene, known: number) {
  const result = new Uint32Array(packet.bytes.buffer), words = result.subarray(4);
  const floats = new Float32Array(result.buffer,16);
  const spans = new Map<number,number>(), hashes = new Map<Geometry,number>();
  for (const [slot, deformed] of packet.dirty) {
    const offset = 52 + packet.sourceSlots[slot] * 24;
    floats.set(readMeshInstance(state.instances,slot).transform,offset+4);
    spans.set(offset,24);
    if (!deformed) continue;
    const binding = Array.isArray(state.instances) ? slot : state.instances.bindingIndices[slot];
    const geometry = state.prepared.instanceBindings[binding].mesh.geometry;
    let hash = hashes.get(geometry);
    if (hash === undefined) {
      const positions = geometry.position.array;
      hash = positionHash(positions);
      hashes.set(geometry,hash);
      const start = words[offset+23];
      if (start) { floats.set(positions,start); spans.set(start,positions.length); }
    }
    words[offset+21] = hash;
  }
  packet.dirty.clear();
  const base = packet.revision;
  packet.revision = bodyRevision();
  result[2] = packet.revision;
  if (!packet.revision || !known || known !== base) return packet.bytes;
  let length = 57;
  for (const count of spans.values()) length += 2 + count;
  if (length >= result.length) return packet.bytes;
  const out = new Uint32Array(length);
  out.set(result.subarray(0,56)); out[1] = length-4; out[3] = 2; out[56] = base;
  let at = 57;
  for (const [offset,count] of spans) {
    out[at++] = offset; out[at++] = count;
    out.set(words.subarray(offset,offset+count),at); at += count;
  }
  return new Uint8Array(out.buffer);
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
  if (!cache) { cache = {compact: new Uint32Array(56), primitives: new AovPrimitiveCache(), signatures: new Map()}; aovCaches.set(token, cache); }
  const cached = cache.packet;
  const refit = cached && cached.dirty.size > 0 && cached.key.capturePositions === capturePositions
    && cached.key.tlas === state.tlas && cached.key.meshes === state.meshes && cached.key.materials === state.prepared.materials;
  const fast = refit || (cached ? unchangedScene(cached, state, capturePositions, sceneRevision) : false);
  const primitiveIds = fast && cached ? cached.key.primitiveIds : primitiveIdsOf(state, cache);
  const key = fast && cached ? cached.key : packetKey(state, primitiveIds, capturePositions);
  if (cached && (fast || sameKey(cached.key, key))) {
    cached.sceneRevision = sceneRevision;
    const header = new Uint32Array(cached.bytes.buffer, cached.bytes.byteOffset + 16, 52);
    const frame = aovCameraFrame(camera, projection);
    writeAovCamera(header, frame, projection);
    new Float32Array(header.buffer, header.byteOffset, 16).set(frame.viewProjection);
    if (refit) return refitPacket(cached, state, knownBodyRevision);
    if (knownBodyRevision !== 0 && knownBodyRevision === cached.revision) {
      const compact = cache.compact;
      compact.set([1, 52, cached.revision, 1]);
      compact.set(header, 4);
      return new Uint8Array(compact.buffer);
    }
    return cached.bytes;
  }
  // Content revisions survive full publications. Hash shared geometry once,
  // even when one mesh contributes many linear or packed instances.
  const geometrySignatures = cache.signatures;
  const currentGeometries = new Set(state.meshes.map(mesh => mesh.geometry));
  for (const geometry of geometrySignatures.keys()) if (!currentGeometries.has(geometry)) geometrySignatures.delete(geometry);
  const objectSignatures = new Map<number, Uint32Array>();
  const geometryOffsets = new Map<Geometry, number>();
  const objectOffsets = new Map<number, number>();
  let positionWords = 0;
  for (const mesh of state.meshes) {
    let signature = geometrySignatures.get(mesh.geometry);
    if (!signature || signature.version !== mesh.geometry.version || signature.topology !== mesh.geometry.topologyVersion) {
      let topology = 2166136261;
      for (const value of mesh.geometry.indexArray) topology = Math.imul(topology ^ value, 16777619) >>> 0;
      const position = mesh.geometry.position.array;
      const vertices = positionHash(position);
      signature = {version: mesh.geometry.version, topology: mesh.geometry.topologyVersion, value: new Uint32Array([topology, vertices, position.length])};
      geometrySignatures.set(mesh.geometry, signature);
    }
    objectSignatures.set(mesh.aovId, signature.value);
    if (capturePositions) {
      let offset = geometryOffsets.get(mesh.geometry);
      if (offset === undefined) {
        offset = positionWords;
        positionWords += mesh.geometry.position.array.length;
        geometryOffsets.set(mesh.geometry, offset);
      }
      objectOffsets.set(mesh.aovId, offset);
    }
  }
  const sourceSlots = new Uint32Array(meshInstancesLength(state.instances));
  const packed = packAovScene({...state.prepared, instances: state.instances, blases: state.blases}, state.tlas, camera,
    width, height, new AovHistory(), primitiveIds, true, projection, {prefix: 4, suffix: positionWords, sourceSlots});
  const words = packed.words, floats = new Float32Array(words.buffer, words.byteOffset);
  floats.set(packed.frame.viewProjection);
  for (const [geometry, offset] of geometryOffsets) floats.set(geometry.position.array, words.length + offset);
  words[19] = words.length;
  for (let i = 0; i < packed.frame.instances.length; i++) {
    const instance = packed.frame.instances[i], offset = 52 + i * 24;
    floats.set(instance.transform, offset + 4);
    words.set(objectSignatures.get(instance.object)!, offset + 20);
    words[offset + 23] = capturePositions ? words.length + objectOffsets.get(instance.object)! : 0;
  }
  const revision = bodyRevision();
  const result = new Uint32Array(words.buffer);
  result.set([1, result.length - 4, revision, 0]);
  cache.packet = {sourceSlots, dirty: new Map(), key, revision, bytes: new Uint8Array(result.buffer), sceneRevision};
  return cache.packet.bytes;
}
