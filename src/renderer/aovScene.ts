import {mat4} from '../math.js';
import type Camera from '../scene/Camera.js';
import type {Mat4} from '../types.js';
import type MeshState from '../scene/MeshState.js';
import type MaterialState from '../scene/MaterialState.js';
import type Geometry from '../scene/Geometry.js';
import {AovHistory, validateAovId, type AovFrameSnapshot, type AovInstanceSnapshot} from './aov.js';
import {PackedMeshInstances, readMeshInstance, type MeshInstances} from './packedMeshInstances.js';
import type {FlattendBVH, BLASInstance} from './bvhAccel.js';
import type {PreparedMeshInstanceBinding} from './scenePreparation.js';
const geometryIds = new WeakMap<Geometry, number>();
let nextGeometry = 1;
function geometryId(geometry: Geometry) {
  let id = geometryIds.get(geometry);
  if (id === undefined) { id = nextGeometry++; geometryIds.set(geometry, id); }
  return id;
}
export interface AovSceneSource {
  instances: MeshInstances;
  instanceBindings: PreparedMeshInstanceBinding<MeshState>[];
  materials: MaterialState[];
  geometries: Geometry[];
  blases: BLASInstance[];
}
/** Source instance index for each GPU instance, including TLAS leaf reordering. */
export function aovInstanceOrder(tlas: FlattendBVH): Uint32Array {
  const u = new Uint32Array(tlas.buffer), i = new Int32Array(tlas.buffer);
  const order = new Uint32Array((tlas.instancesBuffer?.byteLength ?? 0) / 160);
  // Native indexed HWRT stores instances linearly and has no software TLAS.
  if (!tlas.buffer.byteLength) { for(let i=0;i<order.length;i++)order[i]=i; return order; }
  function visit(node: number) {
    const o = node * 4, count = i[o + 3];
    if (count >= 0) { visit(node + 2); visit(count); }
    else for (let k = 0; k < -count; k++) order[u[o + 8 + k * 4]] = u[o + 10 + k * 4];
  }
  if (order.length) visit(0);
  return order;
}
type AovCameraFrame = Required<Pick<AovFrameSnapshot, 'viewProjection' | 'cameraEye' | 'cameraForward'>>;
/** View-projection, eye and forward direction of an AOV frame. */
export function aovCameraFrame(camera: Camera, projectionMatrix: Mat4): AovCameraFrame {
  const viewProjection = new Float32Array(16), view = mat4.create();
  mat4.invert(view, camera.transform);
  mat4.mul(viewProjection, projectionMatrix, view);
  const t = camera.transform, length = Math.hypot(t[8], t[9], t[10]);
  return {viewProjection, cameraEye: new Float32Array([t[12], t[13], t[14], 1]),
    cameraForward: new Float32Array([-t[8] / length, -t[9] / length, -t[10] / length, 0])};
}
/**
 * Writes the camera words of an AOV scene packet: the previous view-projection
 * and camera, the projection hash, and the current view-projection and camera.
 * Every other packet word is independent of the camera.
 */
export function writeAovCamera(words: Uint32Array, frame: AovCameraFrame, projectionMatrix: Mat4,
  previous?: Pick<AovFrameSnapshot, 'viewProjection' | 'cameraEye' | 'cameraForward'>) {
  const floats = new Float32Array(words.buffer, words.byteOffset, words.length);
  floats.fill(0, 0, 16); floats.fill(0, 44, 52);
  if (previous) floats.set(previous.viewProjection);
  let projectionHash = 2166136261;
  for (const word of new Uint32Array(new Float32Array(Array.from(projectionMatrix)).buffer)) projectionHash = Math.imul(projectionHash ^ word, 16777619) >>> 0;
  words[18] = projectionHash;
  floats.set(frame.viewProjection, 20);
  floats.set(frame.cameraEye, 36); floats.set(frame.cameraForward, 40);
  if (previous?.cameraEye && previous.cameraForward) { floats.set(previous.cameraEye, 44); floats.set(previous.cameraForward, 48); }
}
export function packAovScene(source: AovSceneSource, tlas: FlattendBVH, camera: Camera,
  width: number, height: number, history: AovHistory, primitiveIds?: Uint32Array, includePrimitives = true, projectionMatrix = camera.getProjectionMatrix(width / height),
  storage?: {prefix: number; suffix: number; sourceSlots: Uint32Array}): {words: Uint32Array; frame: AovFrameSnapshot} {
  const order = aovInstanceOrder(tlas);
  const instances = source.instances;
  const geometryVersions = history.captureDeformation ? new Map(source.geometries.map(g => [geometryId(g), g.version])) : undefined;
  const geometryPositions = history.captureDeformation ? new Map(source.geometries.map(g => [geometryId(g), g.position.array])) : undefined;
  const frame: AovFrameSnapshot = {width, height, ...aovCameraFrame(camera, projectionMatrix), instances: [], geometryPositions, geometryVersions};
  const records: AovInstanceSnapshot[] = [];
  for (let gpuIndex = 0; gpuIndex < order.length; gpuIndex++) {
    const index = order[gpuIndex];
    if (storage) storage.sourceSlots[index] = gpuIndex;
    const binding = source.instanceBindings[instances instanceof PackedMeshInstances ? instances.bindingIndices[index] : index];
    const mesh = binding.mesh, geometry = mesh.geometry;
    records.push({object: validateAovId(mesh.aovId), instance: instances instanceof PackedMeshInstances ? instances.localIndices[index] : 0,
      topology: geometryId(geometry) + geometry.topologyVersion * 0x100000000,
      vertices: geometry.version, geometry: geometryId(geometry),
      transform: new Float32Array(readMeshInstance(instances, index).transform)});
  }
  frame.instances = records;
  const materialOffset = 52 + order.length * 24;
  const primitiveOffset = materialOffset + source.materials.length;
  const primitiveCount = primitiveIds?.length ?? tlas.buffer.byteLength / 16 + source.blases.reduce((n, b) => n + b.bvh.buffer.byteLength / 16, 0);
  const deformedGeometries = new Set<number>();
  records.forEach(record => {
    const old = history.match(frame, record);
    if (old && old.vertices !== record.vertices && history.positions(frame, record.geometry)) deformedGeometries.add(record.geometry);
  });
  const primitiveTailWords = includePrimitives || deformedGeometries.size > 0 ? primitiveCount : 0;
  // WebGPU uploads its cached primitive map separately. Reserve that range only
  // when snapshots follow it, keeping rigid/static AOV scene writes small.
  const snapshotOffsets = new Map<number, number>(); let snapshotWords = 0;
  for (const geometryIdValue of deformedGeometries) {
    snapshotOffsets.set(geometryIdValue, primitiveOffset + primitiveTailWords + snapshotWords);
    const geometry = source.geometries.find(item => geometryId(item) === geometryIdValue)!;
    snapshotWords += geometry.position.array.length;
  }
  // Native packets surround the same scene layout with framing and position snapshots.
  const length = primitiveOffset + primitiveTailWords + snapshotWords;
  const words = storage ? new Uint32Array(new ArrayBuffer((storage.prefix + length + storage.suffix) * 4), storage.prefix * 4, length)
    : new Uint32Array(length);
  const floats = new Float32Array(words.buffer, words.byteOffset, length);
  words[16] = materialOffset; words[17] = primitiveOffset;
  writeAovCamera(words, frame as AovCameraFrame, projectionMatrix, history.previous(frame));
  const objectIds = new Set<number>();
  for (const binding of source.instanceBindings) {
    const id = validateAovId(binding.mesh.aovId);
    if (objectIds.has(id)) throw new Error('AOV object IDs must be unique');
    objectIds.add(id);
  }
  records.forEach((record, index) => {
    const o = 52 + index * 24;
    words[o] = record.object; words[o + 1] = record.instance;
    const old = history.match(frame, record), inverse = mat4.create();
    if (old && (old.vertices === record.vertices || history.positions(frame, record.geometry)) && mat4.invert(inverse, record.transform)) {
      const reprojection = mat4.create(); mat4.mul(reprojection, old.transform, inverse);
      floats.set(Array.from(reprojection), o + 4); words[o + 2] = 1;
      if (old.vertices !== record.vertices) {
        words[o + 3] = snapshotOffsets.get(record.geometry)!;
        floats.set(old.transform, o + 4);
      }
    }
  });
  const materialIds = new Set<number>();
  source.materials.forEach((material, index) => {
    const id = validateAovId(material.aovId);
    if (materialIds.has(id)) throw new Error('AOV material IDs must be unique');
    materialIds.add(id); words[materialOffset + index] = id;
  });
  const fillSnapshots = () => {
    for (const [geometry, offset] of snapshotOffsets) {
      const positions = history.positions(frame, geometry)!;
      floats.set(positions, offset);
    }
  };
  if (!includePrimitives) {fillSnapshots(); return {words, frame};}
  if(primitiveIds){words.set(primitiveIds,primitiveOffset);fillSnapshots();return {words,frame};}
  words.fill(0xffffffff, primitiveOffset);
  let base = tlas.buffer.byteLength / 16;
  source.blases.forEach((blas, index) => {
    const bvh = new Uint32Array(blas.bvh.buffer), indices = source.geometries[index].indexArray;
    const triangles = new Map<string, number>();
    for (let t = 0; t < indices.length / 3; t++) triangles.set(`${indices[t*3]},${indices[t*3+1]},${indices[t*3+2]}`, t);
    for (let record = 0; record < bvh.length / 4; record++) {
      const t = triangles.get(`${bvh[record*4]},${bvh[record*4+1]},${bvh[record*4+2]}`);
      if (t !== undefined) words[primitiveOffset + base + record] = t;
    }
    // Explicit builder metadata disambiguates duplicate index triples.
    const ids = blas.bvh.triangleIds;
    if (ids) for (let i = 0; i < ids.length; i += 2) words[primitiveOffset + base + ids[i]] = ids[i+1];
    base += bvh.length / 4;
  });
  fillSnapshots(); return {words, frame};
}
