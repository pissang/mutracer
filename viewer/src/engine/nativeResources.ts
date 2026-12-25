// Viewer-private identities; public Geometry/Texture contracts remain unchanged.
import type * as THREE from 'three';
import type Geometry from '../../../src/scene/Geometry';
import type OpenPBRMaterial from '../../../src/scene/OpenPBRMaterial';
import type {HostGeometry} from '../../../native/src/scene-descriptor-resources';
export {hostGeometries,hostTextures,type HostGeometry,type HostTexture} from '../../../native/src/scene-descriptor-resources';
export const hostThreeGeometries = new WeakMap<THREE.BufferGeometry, {
    geometry: Geometry;
    reference: HostGeometry;
}>();
export const hostMaterials = new WeakMap<THREE.Material, OpenPBRMaterial>();
