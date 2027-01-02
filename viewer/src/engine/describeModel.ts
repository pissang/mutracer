import type * as THREE from 'three';
import type { TreeNode } from '../store';
import type { LoadedModel } from './loadModel';
import { hostThreeGeometries } from './nativeResources';
import { VIEWER_OWNED } from './sketchLook';

export function describeModel({ root, name }: Pick<LoadedModel, 'root' | 'name'>) {
  const materialIds = new Set<string>();
  let meshes = 0,
    triangles = 0;
  function buildTree(object: THREE.Object3D, name?: string): TreeNode {
    const mesh = object as THREE.Mesh;
    const kind: TreeNode['kind'] = mesh.isMesh
      ? 'mesh'
      : (object as THREE.Light).isLight
      ? 'light'
      : (object as THREE.Camera).isCamera
      ? 'camera'
      : 'group';
    const materials = mesh.isMesh ? (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) : [];
    const faces = mesh.isMesh ? triangleCount(mesh) : 0;
    if (mesh.isMesh) {
      meshes++;
      triangles += faces;
      for (const material of materials) materialIds.add(material.uuid);
    }
    return {
      id: object.uuid,
      name: name ?? (object.name || defaultName(kind)),
      kind,
      visible: object.visible,
      triangles: faces,
      materials: materials.map((m) => ({
        id: m.uuid,
        name: m.name || 'Material',
        color: (m as THREE.MeshStandardMaterial).color
          ? '#' + (m as THREE.MeshStandardMaterial).color.getHexString()
          : '#888',
      })),
      children: object.children
        .filter((child) => !child.userData.mutracerMetadataLightTarget && !child.userData[VIEWER_OWNED])
        .map((child) => buildTree(child)),
    };
  }

  const tree = [buildTree(root, name)];
  return { tree, sceneInfo: { meshes, triangles, materials: materialIds.size } };
}

function triangleCount(mesh: THREE.Mesh) {
  const geometry = mesh.geometry;
  const retained = hostThreeGeometries.get(geometry);
  if (retained) return Math.floor(retained.reference.indices / 3);
  return Math.floor((geometry.index ? geometry.index.count : geometry.getAttribute('position')?.count ?? 0) / 3);
}

function defaultName(kind: TreeNode['kind']) {
  return kind === 'mesh' ? 'Mesh' : kind === 'light' ? 'Light' : kind === 'camera' ? 'Camera' : 'Group';
}
