// Geometry and pipeline metadata for a prepared native scene.
import type {NativeGraphPlan} from './material-graph.js';
import type {prepareSceneMeshes} from '../../src/renderer/scenePreparation.js';
import type MeshState from '../../src/scene/MeshState.js';

export interface HardwareGeometry {opaque: boolean; indexOffset: number; indexCount: number; vertexOffset: number; vertexCount: number; procedural: boolean; dynamic: boolean; boundsOffset: number}
export interface HardwareScene {geometries: HardwareGeometry[]; records: Uint32Array; bounds: Float32Array}
export type PreparedScene = ReturnType<typeof prepareSceneMeshes<MeshState>>;

export interface NativeLayout {
  hasAlpha: boolean; attributeStrideBytes: number; positionOffsetBytes: number;
  blasOffset: number; isEmpty: boolean; bevel: boolean; hasDisplacement: boolean;
  indexed?: boolean; hardwareGeometries?: HardwareGeometry[];
  instanceCount?: number; instanceCapacity?: number;
  bvhCapacityBytes?: number; tlasCapacityBytes?: number; attributeCapacityBytes?: number;
  specializedTarget?: boolean;
  materialGraphs?: NativeGraphPlan['diagnostics']; deferredMaterials?: boolean;
}
export function nativeLayoutBytes(layout: NativeLayout, blasOffset: number, isEmpty: boolean, instanceCount = layout.instanceCount): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({...layout, blasOffset, isEmpty, instanceCount}));
}
