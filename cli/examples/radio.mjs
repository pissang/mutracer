import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js';
import {demoStage} from './demo-stage.js';

export const output = {duration: 2, fps: 24, size: [960, 540], display: {toneMapping: 'agx'}};

// Paint the dial at print resolution, without fonts or a browser canvas.
function tuningScale(load) {
  const width = 840, height = 200;
  const pixels = new Uint8Array(width * height * 4);
  function rect(x, y, w, h, color) {
    for (let row = y; row < y + h; row++) {
      for (let col = x; col < x + w; col++) pixels.set(color, 4 * (row * width + col));
    }
  }
  const cream = [255, 231, 178, 255];
  const gold = [242, 174, 82, 255];
  rect(0, 0, width, height, [17, 39, 42, 255]);
  rect(30, 90, 780, 3, gold);
  for (let i = 0; i <= 50; i++) {
    const major = i % 10 === 0;
    const length = major ? 54 : i % 5 ? 20 : 34;
    rect(68 + i * 14, 82 - length, major ? 6 : 3, length, major ? gold : cream);
  }
  const bars = [[0,0,28,6],[22,0,6,28],[22,24,6,28],[0,46,28,6],
    [0,24,6,28],[0,0,6,28],[0,23,28,6]];
  const digits = ['012345','12','01643','01623','5612','05623','056234','012','0123456','012356'];
  for (let i = 0; i <= 5; i++) {
    const label = String(88 + 4 * i);
    let x = 70 + 140 * i - 18 * label.length;
    for (const digit of label) {
      for (const index of digits[Number(digit)]) {
        const [dx,dy,w,h] = bars[Number(index)];
        rect(x + dx, 113 + dy, w, h, cream);
      }
      x += 36;
    }
  }
  const texture = load.pixels(width, height, pixels);
  texture.flipY = true;
  return texture;
}

function backdrop(THREE,scene,part) {
  // Warm seamless backdrop and a narrow reflection on the lacquered side.
  const sand = new THREE.MeshStandardMaterial({color:0xd29a71, roughness:.79});
  scene.getObjectByName('Studio floor').material = sand;
  scene.background.setHex(0xf6cb9f);
  const cove = new THREE.PlaneGeometry(32,1,1,48);
  const positions = cove.attributes.position;
  for (let i = 0; i < positions.count; i++) {
    const angle = (positions.getY(i) + .5) * Math.PI / 2;
    positions.setXYZ(i,positions.getX(i),3 * (1 - Math.cos(angle)),-2 - 3 * Math.sin(angle));
  }
  cove.computeVertexNormals();
  part(cove,sand,0,0,0);
  part(new THREE.PlaneGeometry(32,12),sand,0,9,-5);
  const strip = new THREE.RectAreaLight(0xfff3de, 9, .85, 3);
  strip.position.set(3.4,2.1,1.8);
  strip.lookAt(0,.8,0);
  scene.add(strip);
}

export function setup({THREE,load,size = output.size}) {
  const {scene, camera} = demoStage(THREE, 100);
  camera.userData.zoomOut = Math.max(1, 1.25 * size[1] / size[0]);
  const finish = (color, roughness, metalness = 0) =>
    new THREE.MeshStandardMaterial({color,roughness,metalness});
  const enamel = finish(0x066465, .22, .24);
  const ivory = finish(0xffe7bf, .36);
  const brass = finish(0xffc578, .24, .82);
  const bronze = finish(0x815331, .32, .72);
  const ink = finish(0x101f23, .54);
  const leather = finish(0x9a4023, .49);
  const red = finish(0xff3914, .24);
  red.emissive.setHex(0x9c1b04);
  const box = (w,h,d,r) => new RoundedBoxGeometry(w,h,d,3,r);
  const disc = (r,d) => new THREE.CylinderGeometry(r,r,d,80).rotateX(Math.PI / 2);
  const ring = (r,tube) => new THREE.TorusGeometry(r,tube,10,96);
  function part(shape, material, x, y, z, parent = scene) {
    const mesh = new THREE.Mesh(shape,material);
    mesh.position.set(x,y,z);
    parent.add(mesh);
    return mesh;
  }

  backdrop(THREE,scene,part);

  // Case, carrying strap and brass end caps.
  for (const x of [-.82,.82]) {
    part(box(.34,.14,.59,.05),ink,x,.07,0);
    part(box(.21,.075,.23,.03),bronze,x,1.59,0);
    part(box(.105,.32,.14,.035),brass,x,1.74,0);
    part(disc(.082,.21),brass,x,1.87,0);
    part(disc(.046,.024),bronze,x,1.87,.11);
    part(box(.057,.012,.008,.003),ink,x,1.87,.123).rotation.z = .5;
    for (let i = -3; i <= 3; i++) {
      part(box(.022,.48,.034,.01),ink,Math.sign(x) * 1.246,.84,.064 * i);
    }
  }
  part(box(1.62,.145,.18,.063),leather,0,1.89,0);
  for (const x of [-.71,.71]) part(box(.07,.154,.19,.06),brass,x,1.89,0);
  part(box(2.5,1.46,.86,.18),enamel,0,.84,0);
  part(box(2.34,1.31,.155,.077),brass,0,.84,.371);
  part(box(2.29,1.26,.135,.066),ivory,0,.84,.403);

  // Recessed speaker cone, grille and center medallion.
  const sx = -.48, sy = .84;
  part(disc(.55,.045),bronze,sx,sy,.482);
  part(disc(.53,.037),ink,sx,sy,.495);
  part(ring(.533,.021),brass,sx,sy,.523);
  part(ring(.525,.021),brass,sx,sy,.551);
  part(ring(.46,.025),enamel,sx,sy,.513);
  part(ring(.22,.016),bronze,sx,sy,.515);
  for (let i = -8; i <= 8; i++) {
    const dy = i * .06;
    const length = 2 * Math.sqrt(.521 ** 2 - dy ** 2);
    part(box(length,.029,.044,.012),enamel,sx,sy + dy,.55);
  }
  part(disc(.136,.027),brass,sx,sy,.58);
  part(disc(.115,.015),enamel,sx,sy,.599);
  for (let i = -2; i <= 2; i++) {
    part(box(.016,[.05,.098,.15,.098,.05][i + 2],.012,.005),brass,sx + i * .033,sy,.61);
  }

  // Tuning window with a red sliding needle.
  part(box(.96,.336,.06,.03),brass,.58,1.17,.493);
  part(box(.923,.299,.05,.024),ink,.58,1.17,.51);
  const face = finish(0xffffff,.32);
  face.map = tuningScale(load);
  part(new THREE.PlaneGeometry(.86,.205),face,.58,1.17,.537);
  part(box(.018,.226,.012,.006),red,.58,1.17,.548).name = 'Pointer';

  // The scalloped edge is one continuous cylinder per knob.
  const grip = new THREE.CylinderGeometry(.154,.154,.108,112);
  const edge = grip.attributes.position;
  for (let i = 0; i < edge.count; i++) {
    const x = edge.getX(i), z = edge.getZ(i);
    const r = 1 + .024 * Math.cos(56 * Math.atan2(x,z));
    edge.setXYZ(i,r * x,edge.getY(i),r * z);
  }
  const knurled = grip.toNonIndexed().rotateX(Math.PI / 2);
  knurled.computeVertexNormals();
  for (const [index,x] of [.335,.825].entries()) {
    const knob = new THREE.Group();
    knob.position.set(x,.677,.49);
    scene.add(knob);
    part(disc(.18,.038),bronze,x,.677,.488);
    part(ring(.171,.009),brass,x,.677,.51);
    part(knurled,brass,0,0,.073,knob);
    part(disc(.137,.019),enamel,0,0,.131,knob);
    part(ring(.118,.004),brass,0,0,.142,knob);
    part(box(.019,.069,.009,.004),ivory,0,.087,.146,knob);
    for (let i = -6; i <= 6; i++) {
      const a = i * Math.PI / 9;
      const tick = part(new THREE.BoxGeometry(.011,i % 3 ? .024 : .043,.005),bronze,
        x + .216 * Math.sin(a),.677 + .216 * Math.cos(a),.472);
      tick.rotation.z = -a;
    }
    if (index === 0) knob.rotation.z = .65;
    else knob.name = 'Tuning';
  }
  return {scene,camera};
}

export function frame({t,scene,camera}) {
  const phase = Math.cos(2 * Math.PI * t / output.duration);
  scene.getObjectByName('Pointer').position.x = .58 + .27 * phase;
  scene.getObjectByName('Tuning').rotation.z = -1.62 * phase;
  camera.position.set(2.2 * phase, 2.12, 4.55 - .45 * phase ** 2).multiplyScalar(camera.userData.zoomOut);
  camera.lookAt(0,.94,0);
}
