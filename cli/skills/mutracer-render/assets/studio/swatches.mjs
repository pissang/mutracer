import {finish, finishes, scanned, scans, surface, textured, tiles} from './materials.mjs';
import {graphs} from './materials/catalog.mjs';
import {lightRig} from './lights.mjs';

export const output = {size:[1200,640], display:{toneMapping:'agx'}};
const collections = {
  overview:{
    finish:['brushed','ceramic','cotton','plastic','glass','bottle'],
    surface:['anodized-aluminum','car-paint','denim','leather','marble','varnished-wood'],
  },
};
for (const {category,id} of finishes) {
  (collections['finish-'+category] ??= {finish:[]}).finish.push(id);
}
for (const [name,ids] of Object.entries(graphs)) collections['surface-'+name] = {surface:ids};
for (const [name,ids] of Object.entries(tiles)) collections['textured-'+name] = {textured:ids};
collections.scanned = {scanned:Object.keys(scans)};
const pages = Object.keys(collections);
export const controls = {
  collection:{type:'choice',label:'Collection',default:'overview',options:pages},
};
const select = new WeakMap();

function backdrop(T, rig, patterned) {
  const material = new T.MeshStandardMaterial({color:0xaaaaaa});
  if (patterned) {
    const dark = [72,84,96,255], light = [220,220,220,255];
    const data = new Uint8Array(16*16*4);
    for (let y=0;y<16;y++) for (let x=0;x<16;x++) {
      data.set((x<8)===(y<8) ? light : dark,4*(16*y+x));
    }
    const map = new T.DataTexture(data,16,16);
    map.colorSpace = T.SRGBColorSpace;
    map.wrapS = map.wrapT = T.RepeatWrapping;
    map.repeat.set(44,44);
    map.needsUpdate = true;
    material.map = map;
  }
  const wall = new T.Mesh(new T.PlaneGeometry(40,40),material);
  // Keep the entire rim panel in front of the backdrop at every grid size.
  wall.position.z = Math.min(...rig.children.map(panel => panel.position.z - Math.hypot(panel.width,panel.height)/2));
  return wall;
}

export function setup({THREE:T,load,size}) {
  const scene = new T.Scene();
  const aspect = size[0]/size[1];
  const camera = new T.OrthographicCamera(-aspect,aspect,1,-1,.01,100);
  camera.position.z = 10;
  const sphere = new T.SphereGeometry(.47,96,64);
  let current;
  // The CLI resolves --set in frame(). Only load the requested page.
  select.set(scene,async page => {
    if (page === current) return;
    const group = new T.Group();
    const ids = collections[page];
    const items = [];
    for (const id of ids.finish ?? []) items.push(finish(T,id));
    for (const id of ids.surface ?? []) items.push(await surface(T,load,id));
    for (const id of ids.textured ?? []) items.push(textured(T,id));
    for (const id of ids.scanned ?? []) items.push(await scanned(T,load,id));
    const rows = items.length<=3 ? 1 : 2;
    const cols = Math.ceil(items.length/rows);
    for (const [i,m] of items.entries()) {
      const mesh = new T.Mesh(sphere,m);
      const row = Math.floor(i/cols);
      const count = Math.min(cols,items.length-row*cols);
      mesh.position.set((i%cols-(count-1)/2)*1.08,((rows-1)/2-row)*1.14,0);
      if (m.name==='leaf'||m.name==='autumn-leaf') mesh.rotation.y=-Math.PI/2;
      group.add(mesh);
    }
    camera.zoom = 1/Math.max(rows*.57+.1,(cols*.54+.16)/aspect);
    camera.updateProjectionMatrix();
    const rig = lightRig(T,group,camera,'soft');
    const patterned = page !== 'overview' && items.some(m=>m.transmission>0 && !m.userData.mutracerOpenPBR?.thinWalled);
    scene.clear().add(group,backdrop(T,rig,patterned),rig);
    current = page;
  });
  return {scene,camera};
}

export async function frame({scene,state}) {
  await select.get(scene)(pages[state.collection]);
}
