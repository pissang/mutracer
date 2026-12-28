// The CAD export is already Y-up in metres. Focus on the whole assembly.
export const focus = undefined;

export async function createSubject(THREE, load) {
  const {scene} = await load.gltf('./model.glb');
  applyCameraFinishes(THREE, scene);
  return scene;
}

export function applyCameraFinishes(THREE, model) {
  const finish = (color, metalness, roughness) =>
    new THREE.MeshStandardMaterial({color, metalness, roughness});
  // Optional finishes keyed by the example's part names. Keep other GLB materials.
  const finishes = new Map(Object.entries({
    teal: finish(0x166567, 0.12, 0.42),
    ivory: finish(0xffecd2, 0.08, 0.32),
    orange: finish(0xf05320, 0.12, 0.28),
    brass: finish(0xe4ac59, 0.86, 0.23),
    chrome: finish(0xc7d0d2, 0.85, 0.26),
    ink: finish(0x202332, 0.41, 0.31),
    glass: new THREE.MeshPhysicalMaterial({
      color: 0x153648, metalness: 0.55, roughness: 0.12, clearcoat: 1,
    }),
  }));
  model.traverse(object => {
    if (!object.isMesh || Array.isArray(object.material)) return;
    const material = finishes.get(object.name.split('_')[0]);
    if (material) object.material = material;
  });
}
