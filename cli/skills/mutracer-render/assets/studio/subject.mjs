import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js';
import {finish, surface} from './materials.mjs';

export const focus = 'Lens';

export async function createSubject(T, load) {
  const body = new T.Group();
  // Model in decimetres for the leather grain, then place in metres.
  body.scale.setScalar(.1);
  const alloy = finish(T,'brushed'), black = finish(T,'iron'), brass = finish(T,'brass');
  black.color.set(0x34373a);
  const hide = await surface(T,load,'leather');
  const glass = finish(T,'glass');
  glass.attenuationColor.set(0x286575);
  glass.attenuationDistance = .004;
  function part(name, geometry, material, x,y,z) {
    const mesh = new T.Mesh(geometry,material);
    mesh.name = name;
    mesh.position.set(x,y,z);
    body.add(mesh);
    return mesh;
  }
  function box(name,m,w,h,d,r,x,y,z) {
    return part(name,new RoundedBoxGeometry(w,h,d,5,r),m,x,y,z);
  }
  function dial(name,m,r,h,x,y,z,front = false) {
    const mesh = part(name,new T.CylinderGeometry(r,r,h,96),m,x,y,z);
    if (front) mesh.rotation.x = Math.PI/2;
    return mesh;
  }
  const grip = box('Grip',hide,1.32,.6,.4,.065,0,0,0);
  // Four times as many object-space pebbles at the same physical size.
  grip.geometry.scale(4,4,4);
  grip.scale.setScalar(.25);
  box('Base',alloy,1.32,.068,.4,.028,0,-.31,0);
  box('Crown',alloy,1.32,.17,.4,.045,0,.35,0);
  box('Finder',black,.24,.108,.032,.018,-.43,.35,.2);
  box('Eyepiece',glass,.18,.076,.02,.011,-.43,.35,.217);
  dial('Wheel',black,.135,.066,.44,.463,0);
  dial('Release',brass,.089,.043,.44,.51,0);
  dial('Selector',alloy,.14,.067,-.44,.463,0);
  for (const [name,m,r,h,z] of [
    ['Mount',alloy,.306,.09,.223],['Barrel',black,.283,.215,.35],
    ['Collar',brass,.285,.014,.311],['Lip',alloy,.276,.034,.47],
    ['Bezel',black,.264,.032,.493],['Trim',brass,.187,.008,.51],
    ['Aperture',black,.18,.012,.51],
  ]) dial(name,m,r,h,-.045,0,z,true);
  const knurl = new RoundedBoxGeometry(.011,.018,.122,5,.004);
  for (let i=0;i<96;i++) {
    const a = i*Math.PI/48;
    const rib = part('Knurl',knurl,black,-.045+.284*Math.sin(a),.284*Math.cos(a),.39);
    rib.rotation.z = -a;
  }
  const lens = part('Lens',new T.SphereGeometry(.16,96,48),glass,-.045,0,.514);
  lens.scale.z = .22;
  Object.assign(glass,{iridescence:.8,iridescenceThicknessRange:[0,390],iridescenceIOR:1.35});
  for (const r of [.202,.217,.232,.247]) {
    part('Ridge',new T.TorusGeometry(r,.003,8,96),black,-.045,0,.51);
  }
  dial('Badge',brass,.046,.018,.436,.147,.207,true);
  return body;
}
