import {demoStage} from './demo-stage.js';

export const output = {duration:2, fps:24, size:[640,360], temporal:{cuts:[24]}, seedValue:0};

export function setup({THREE}) {
  const {scene,camera} = demoStage(THREE);
  const casework = new THREE.Group();
  casework.name = 'Case';
  for (const [i,radius] of [0.86,0.79,0.71,0.79,0.86].entries()) {
    const part = new THREE.Mesh(new THREE.CylinderGeometry(radius,radius,.22,64),
      new THREE.MeshStandardMaterial({color:i === 2 ? 0xf58432 : 0x355669,metalness:.65,roughness:.24}));
    casework.add(part);
  }
  casework.position.y = 1.22;
  scene.add(casework);
  return {scene,camera};
}

export function frame({t,scene,camera}) {
  const assembly = scene.getObjectByName('Case');
  const open = .5 - .5 * Math.cos(Math.PI*t);
  assembly.children.forEach((part,index) => { part.position.y = (index-2)*(.235+.29*open); });
  assembly.children[2].material.roughness = .15+.5*open;
  camera.position.set(t < 1 ? 2.6 : -2.6, 2.2+open, 5.8-.65*open);
  camera.lookAt(0,1.2,0);
}
