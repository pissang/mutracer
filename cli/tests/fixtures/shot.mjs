import shot from './shot.json' with {type:'json'};
export const {output} = shot;

export function animation(THREE, pieces) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(shot.camera.fov);
  const light = new THREE.RectAreaLight(0xffffff,10,2,2);
  light.position.set(1,3,2);
  light.lookAt(...shot.camera.target);
  const material = new THREE.MeshStandardMaterial({color:new THREE.Color(.8,.4,.1)});
  pieces.traverse(node => { if (node.isMesh) node.material = material; });
  scene.add(pieces,light);
  scene.userData.finish = material;
  return {...output,scene,camera,frame};
}

export async function setup({THREE,load}) {
  return animation(THREE,(await load.gltf(shot.assets.chess.gltf)).scene);
}

export function frame({t,scene,camera}) {
  scene.userData.finish.roughness = .1 + .7*t/output.duration;
  const [before,after] = shot.camera.position.keys;
  camera.position.set(...(t < after[0] ? before : after)[1]);
  camera.lookAt(...shot.camera.target);
}
