// Linear hardware ray-tracing geometry records of a prepared native scene.
import type {prepareSceneMeshes} from '../../src/renderer/scenePreparation.js';
import type MeshState from '../../src/scene/MeshState.js';

export interface HardwareGeometry {opaque: boolean; indexOffset: number; indexCount: number; vertexOffset: number; vertexCount: number; procedural: boolean; dynamic: boolean; boundsOffset: number}
export interface HardwareScene {geometries: HardwareGeometry[]; records: Uint32Array; bounds: Float32Array}
export type PreparedScene = ReturnType<typeof prepareSceneMeshes<MeshState>>;
