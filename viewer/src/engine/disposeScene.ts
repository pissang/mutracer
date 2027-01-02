import type * as THREE from 'three';

export function disposeScene(root: THREE.Object3D) {
  const disposed = new Set<unknown>();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (!disposed.has(mesh.geometry)) mesh.geometry.dispose();
    disposed.add(mesh.geometry);
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (disposed.has(material)) continue;
      disposed.add(material);
      for (const value of Object.values(material)) {
        if ((value as THREE.Texture)?.isTexture && !disposed.has(value)) {
          disposed.add(value);
          (value as THREE.Texture).dispose();
        }
      }
      material.dispose();
    }
  });
}
