import {createSubject, focus} from './subject.mjs';
import {cameraMove} from './motion.mjs';
import {lightRig} from './lights.mjs';

export const output = {duration:3, fps:24, size:[960,640], display:{toneMapping:'agx'}};
// Set to './model.glb' for a local GLB, including a Sculta scene export.
const model = null;
const poses = new WeakMap();

export async function setup({THREE:T, load, size}) {
  const scene = new T.Scene();
  const subject = model ? (await load.gltf(model)).scene : await createSubject(T,load);
  scene.add(subject);
  const camera = new T.PerspectiveCamera(30,size[0]/size[1]);
  // After the first preview, try a custom pose(t) and light placement for your subject.
  const pose = cameraMove(T,camera,subject,{
    duration:output.duration, move:'orbit', yaw:-.66, arc:1.18, fStop:5.6, focus:model ? subject : focus,
  });
  poses.set(scene,pose);
  pose(0);
  let lit = false;
  subject.traverseVisible(node => { if (node.isLight && node.intensity > 0) lit = true; });
  if (!lit) scene.add(lightRig(T,subject,camera,'soft'));
  scene.background = new T.Color(0x242324);
  // Remove this guard to add a contact floor beneath a standalone GLB.
  if (model) return {scene,camera};
  const bounds = new T.Box3().setFromObject(subject);
  const span = bounds.getSize(new T.Vector3()).length();
  const floor = new T.Mesh(new T.PlaneGeometry(50*span,50*span),new T.MeshStandardMaterial({color:0x747574,roughness:.48}));
  floor.rotation.x = -Math.PI/2;
  bounds.getCenter(floor.position);
  floor.position.y = bounds.min.y;
  scene.add(floor);
  return {scene,camera};
}

export function frame({t,scene}) { poses.get(scene)(t); }
