import {finish, finishes, scanned, scans, surface, textured, tiles} from './materials.mjs';
import {graphs} from './materials/catalog.mjs';
import {lightRig} from './lights.mjs';

export const output = {size:[1200,640], display:{toneMapping:'agx'}};
const pages = ['overview','finishes','scans',...Object.keys(graphs),...Object.keys(tiles)];
export const controls = {
  collection:{type:'choice',label:'Collection',default:'overview',options:pages},
};
const select = new WeakMap();

export function setup({THREE:T,load,size}) {
  const scene = new T.Scene();
  const aspect = size[0]/size[1];
  const camera = new T.OrthographicCamera(-aspect,aspect,1,-1,.01,100);
  camera.position.z = 10;
  const wall = new T.Mesh(new T.PlaneGeometry(40,40),new T.MeshStandardMaterial({color:0x898787}));
  wall.position.z = -.52;
  const sphere = new T.SphereGeometry(.47,96,64);
  let current;
  // The CLI resolves --set in frame(). Only load the requested page.
  select.set(scene,async page => {
    if (page === current) return;
    const group = new T.Group();
    const overview = page === 'overview';
    const items = [];
    if (overview) {
      for (const id of ['brushed','ceramic','cotton','plastic','glass','bottle']) items.push(finish(T,id));
    }
    if (page==='finishes') {
      for (const {id} of finishes) items.push(finish(T,id));
    } else if (page==='scans') {
      for (const id of Object.keys(scans)) items.push(await scanned(T,load,id));
    } else if (Object.hasOwn(tiles,page)) {
      for (const id of tiles[page]) items.push(textured(T,id));
    } else {
      for (const id of graphs[overview ? 'studio' : page]) items.push(await surface(T,load,id));
    }
    const rows = page==='finishes' ? 4 : items.length<=3 ? 1 : 2;
    const cols = items.length/rows;
    for (const [i,m] of items.entries()) {
      const mesh = new T.Mesh(sphere,m);
      mesh.position.set((i%cols-(cols-1)/2)*1.08,((rows-1)/2-Math.floor(i/cols))*1.14,0);
      if (m.name==='leaf'||m.name==='autumn-leaf') mesh.rotation.y=-Math.PI/2;
      group.add(mesh);
    }
    camera.zoom = 1/Math.max(rows*.57+.1,(cols*.54+.16)/aspect);
    camera.updateProjectionMatrix();
    scene.clear().add(group,wall,lightRig(T,group,camera,'soft'));
    current = page;
  });
  return {scene,camera};
}

export async function frame({scene,state}) {
  await select.get(scene)(pages[state.collection]);
}
