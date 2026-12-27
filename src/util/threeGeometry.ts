import type { THREE } from './fromTHREE.js';
import Geometry, { Attribute } from '../scene/Geometry.js';
import { markDeformedGeometry } from '../scene/geometryChanges.js';
import { generateVertexNormals, updateBoundingBox, updateDynamicTangents } from './geometry.js';
import type { THREEDeformation } from './threeDeformation.js';

function copyFloatAttribute(
  attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  itemSize = attribute.itemSize,
  share = false,
  target?: Float32Array
) {
  if (share && attribute.array instanceof Float32Array && !attribute.normalized &&
    !(attribute as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute &&
    attribute.itemSize === itemSize && attribute.array.length === attribute.count * itemSize) return attribute.array;
  const result = target ?? new Float32Array(attribute.count * itemSize);
  if (attribute.array instanceof Float32Array && !attribute.normalized) {
    const interleaved = attribute as THREE.InterleavedBufferAttribute;
    if (!interleaved.isInterleavedBufferAttribute && itemSize === attribute.itemSize) {
      if (result !== attribute.array) result.set(attribute.array.subarray(0, result.length));
    } else {
      const stride = interleaved.isInterleavedBufferAttribute
        ? interleaved.data.stride : attribute.itemSize;
      const offset = interleaved.isInterleavedBufferAttribute ? interleaved.offset : 0;
      for (let index = 0; index < attribute.count; index++) {
        const sourceOffset = index * stride + offset;
        const targetOffset = index * itemSize;
        for (let component = 0; component < itemSize; component++) {
          result[targetOffset + component] = attribute.array[sourceOffset + component];
        }
      }
    }
    return result;
  }
  // Getters preserve normalized integer and Float16BufferAttribute decoding.
  const getters = [
    attribute.getX,
    attribute.getY,
    attribute.getZ,
    attribute.getW
  ];
  for (let index = 0; index < attribute.count; index++) {
    for (let component = 0; component < itemSize; component++) {
      result[index * itemSize + component] = getters[component].call(
        attribute,
        index
      );
    }
  }
  return result;
}

export function convertGeometry(
  threeGeometry: THREE.BufferGeometry,
  drawRange: { start: number; count: number },
  vertexColors: boolean,
  backSide: boolean,
  share = false
): Geometry | null {
  const positionAttrb = threeGeometry.getAttribute('position');
  const normalAttrb = threeGeometry.getAttribute('normal');
  const tangentAttrb = threeGeometry.getAttribute('tangent');
  const uvAttrb = threeGeometry.getAttribute('uv');
  const uv1Attrb = threeGeometry.getAttribute('uv1');
  const colorAttrb = vertexColors && threeGeometry.getAttribute('color');
  const indexAttrb = threeGeometry.getIndex();
  const sourceCount = indexAttrb ? indexAttrb.array.length : positionAttrb.count;
  // Match Array.slice range handling without expanding the complete index stream.
  const clampOffset = (offset: number) => {
    const integer = Math.trunc(offset) || 0;
    return integer < 0 ? Math.max(sourceCount + integer, 0) : Math.min(integer, sourceCount);
  };
  const start = drawRange ? clampOffset(drawRange.start) : 0;
  const end = drawRange ? clampOffset(drawRange.start + drawRange.count) : sourceCount;
  let indexCount = Math.max(end - start, 0);
  // WebGL's TRIANGLES draw mode ignores an incomplete final primitive. Keep
  // path tracing on the same index stream so valid BufferGeometry with a
  // dangling one or two elements cannot produce invalid BLAS input.
  indexCount -= indexCount % 3;
  if (indexCount === 0) return null;
  const sharedIndex = share && !backSide && start === 0 && indexCount === indexAttrb?.array.length && indexAttrb.array instanceof Uint32Array;
  const indices = sharedIndex ? indexAttrb!.array as Uint32Array : new Uint32Array(indexCount);
  if (indexAttrb && !sharedIndex) {
    indices.set(indexAttrb.array.subarray(start, start + indexCount));
  } else if (!indexAttrb) {
    for (let index = 0; index < indexCount; index++) indices[index] = start + index;
  }
  if (backSide) {
    for (let i = 0; i < indices.length; i += 3) {
      const tmp = indices[i + 1];
      indices[i + 1] = indices[i + 2];
      indices[i + 2] = tmp;
    }
  }
  const geometry = new Geometry({
    position: new Attribute(
      copyFloatAttribute(positionAttrb, positionAttrb.itemSize, share),
      positionAttrb.itemSize
    ),
    normal:
      normalAttrb &&
      new Attribute(copyFloatAttribute(normalAttrb, normalAttrb.itemSize, share && !backSide), normalAttrb.itemSize),
    tangent: tangentAttrb && new Attribute(
      copyFloatAttribute(tangentAttrb, Math.min(4, tangentAttrb.itemSize), share && !backSide),
      Math.min(4, tangentAttrb.itemSize)
    ),
    uv: uvAttrb && new Attribute(copyFloatAttribute(uvAttrb, uvAttrb.itemSize, share), uvAttrb.itemSize),
    uv1:
      uv1Attrb &&
      new Attribute(copyFloatAttribute(uv1Attrb, uv1Attrb.itemSize, share), uv1Attrb.itemSize),
    // MuTracer stores linear RGB only; omit Three.js's optional vertex alpha.
    color: colorAttrb ? new Attribute(copyFloatAttribute(colorAttrb, 3, share), 3) : undefined,
    indices: new Attribute(indices, 1)
  });
  // Generated normals already follow the reversed indices; authored normals do not.
  if (backSide) {
    if (normalAttrb) negateNormals(geometry);
    reverseTangentHandedness(geometry);
  }
  updateBoundingBox(geometry);
  return geometry;
}

function negateNormals(geometry: Geometry) {
  const normals = geometry.normal.array;
  for (let i = 0; i < normals.length; i++) normals[i] = -normals[i];
}

function reverseTangentHandedness(geometry: Geometry) {
  // Three.js FLIP_SIDED reverses N but preserves T and B. Reversing W
  // preserves that bitangent when the renderer reconstructs cross(N,T)*W.
  const tangent = geometry.tangent;
  if (tangent?.itemSize === 4) for (let i = 3; i < tangent.array.length; i += 4) tangent.array[i] *= -1;
}

const geometryAttributeNames = ['position', 'normal', 'tangent', 'uv', 'uv1', 'color', 'index'] as const;
export function geometryState(geometry: THREE.BufferGeometry, deformation: boolean) {
  const state: unknown[] = [];
  for (let i = 0; i < geometryAttributeNames.length; i++) {
    const name = geometryAttributeNames[i];
    const attribute = name === 'index' ? geometry.index : geometry.getAttribute(name);
    if (!attribute) { state.push(undefined); continue; }
    const interleaved = attribute as THREE.InterleavedBufferAttribute;
    const buffer = interleaved.isInterleavedBufferAttribute ? interleaved.data : attribute as THREE.BufferAttribute;
    state.push(attribute, buffer, deformation && i < 3 ? undefined : buffer.version, buffer.array, attribute.count, attribute.itemSize,
      attribute.normalized, interleaved.offset, interleaved.data?.stride);
  }
  return state;
}
/** Compare cached fields directly; unchanged geometry creates no snapshot arrays. */
export function refreshGeometry(geometry: THREE.BufferGeometry, entry: GeometryEntry, deformation: boolean) {
  const state = entry.state;
  let changed: VertexName[] | undefined;
  let field = 0;
  for (let i = 0; i < geometryAttributeNames.length; i++) {
    const name = geometryAttributeNames[i];
    const attribute = name === 'index' ? geometry.index : geometry.getAttribute(name);
    if (!attribute) {
      if (state[field++] !== undefined) return false;
      continue;
    }
    const interleaved = attribute as THREE.InterleavedBufferAttribute;
    const buffer = interleaved.isInterleavedBufferAttribute ? interleaved.data : attribute as THREE.BufferAttribute;
    if (state[field++] !== attribute || state[field++] !== buffer) return false;
    const version = deformation && i < 3 ? undefined : buffer.version;
    if (!Object.is(state[field], version)) {
      // Only a position edit establishes a new pose. Keep the existing
      // invalidation rules for index edits and standalone shading edits.
      if (name === 'index' || (!changed && name !== 'position')) return false;
      (changed ??= []).push(name);
      state[field] = version;
    }
    field++;
    if (state[field++] !== buffer.array || !Object.is(state[field++], attribute.count) ||
      !Object.is(state[field++], attribute.itemSize) || !Object.is(state[field++], attribute.normalized) ||
      !Object.is(state[field++], interleaved.offset) || !Object.is(state[field++], interleaved.data?.stride)) return false;
  }
  if (field !== state.length) return false;
  // A variant can be inactive during a pose change and reused later.
  if (changed) for (const {geometry: target, backSide} of entry.groups.values()) {
    updateVertices(geometry, target, changed, backSide);
  }
  return true;
}

type VertexName = Exclude<typeof geometryAttributeNames[number], 'index'>;
export interface GeometryEntry {
  state: unknown[];
  groups: Map<string, {geometry: Geometry; backSide: boolean}>;
  checkedAt: number;
}

function refreshGeneratedNormals(geometry: Geometry) {
  // Retain resident attribute storage so a pose change can refit its BVH.
  const normal = geometry.normal;
  generateVertexNormals(geometry);
  normal.array.set(geometry.normal.array);
  geometry.normal = normal;
}

function updateVertices(source: THREE.BufferGeometry, geometry: Geometry, changed: VertexName[], backSide: boolean) {
  let poseOnly = true;
  for (const name of changed) {
    const target = geometry[name];
    if (!target) continue;
    copyFloatAttribute(source.getAttribute(name), target.itemSize, false, target.array);
    if (name === 'normal' && backSide) negateNormals(geometry);
    if (name === 'tangent' && backSide) reverseTangentHandedness(geometry);
    if (name !== 'position' && name !== 'normal' && name !== 'tangent') poseOnly = false;
  }
  if (!source.getAttribute('normal')) refreshGeneratedNormals(geometry);
  if (!source.getAttribute('tangent') && geometry.tangent) updateDynamicTangents(geometry);
  updateBoundingBox(geometry);
  if (poseOnly) markDeformedGeometry(geometry);
  else geometry.markVerticesUpdated();
}

export function applyPose(source: THREE.BufferGeometry, geometry: Geometry, deformation: THREEDeformation, backSide: boolean, newGeometry: boolean) {
  geometry.dynamic = true;
  geometry.position.array.set(deformation.position);
  if (deformation.normal) {
    geometry.normal.array.set(deformation.normal);
    if (backSide) negateNormals(geometry);
  } else {
    refreshGeneratedNormals(geometry);
  }
  if (deformation.tangent && geometry.tangent) {
    geometry.tangent.array.set(deformation.tangent);
    if (backSide) reverseTangentHandedness(geometry);
  }
  if (!source.getAttribute('tangent')) updateDynamicTangents(geometry);
  updateBoundingBox(geometry);
  if (!newGeometry) markDeformedGeometry(geometry);
}
