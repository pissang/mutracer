export const output = {
  duration: 2, fps: 24, size: [960, 540], spp: 32,
  display: {toneMapping: 'agx'},
};

export async function setup({THREE: T, size, load}) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(35, size[0] / size[1]);
  scene.background = new T.Color(0xe2e5ea);

  const floor = new T.Mesh(new T.PlaneGeometry(40, 40),
    new T.MeshStandardMaterial({color: 0xd8d6d2}));
  floor.rotation.x = -Math.PI / 2;
  const key = new T.RectAreaLight(0xfff3de, 14, 2, 2);
  key.position.set(-2, 3, 2);
  key.lookAt(0, .5, 0);
  scene.add(floor, key, new T.AmbientLight(0xffffff, .4));

  // Load a local GLB with await load.gltf('./model.glb') or build your scene here
  const subject = new T.Mesh(new T.SphereGeometry(.5, 64, 32),
    new T.MeshStandardMaterial({color: 0x9da8b3, roughness: .35}));
  subject.position.y = .5;
  scene.add(subject);
  return {scene, camera};
}

export function frame({camera, t}) {
  camera.position.set(.5 * t, 1.7, 2.6);
  camera.lookAt(0, .5, 0);
}
