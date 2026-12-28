// Optional macro study. Prepare the ten local maps in "guide materials" before rendering.
import {finish, scanned, scanTexture, textured} from '../materials.mjs';

export const output = {size:[1200,800],display:{toneMapping:'agx'}};

// Retain the plane's UVs as it bends. The central vein stays on U=.5.
function leafPoint(T,x,t) {
  const a=Math.abs(x);
  const rim=.026*Math.sin(147*t+2*x)+.04*Math.cos(57*t+x)+.045*Math.sin(22*t);
  const w=.48*Math.sin(Math.PI*t)**.84*(1.23-.5*t)*(1+rim*a*2);
  const twist=x*(.21*Math.sin(8*t)+.086*Math.cos(15*t));
  const curl=a*(.21+.034*Math.sin(34*t)+.012*Math.sin(t*73+x));
  return new T.Vector3(x*w+.045*t*t,.112*Math.sin(Math.PI*t)+w*(twist+curl)+.064*t**6,-t);
}

function blade(T) {
  const g=new T.PlaneGeometry(1,1,12,120);
  const p=g.attributes.position;
  for (let i=0;i<p.count;i++) {
    const point=leafPoint(T,p.getX(i),p.getY(i)+.5);
    p.setXYZ(i,point.x,point.y,point.z);
  }
  g.computeVertexNormals();
  return g;
}

// Root small tufts directly on the upper faces of the two nearest banks.
// Batch the blades by tint so a patch needs only three drawables.
function mossTufts(T,scene,banks,rng) {
  const batches=[[],[],[]];
  for (const bank of banks) {
    const {index,attributes}=bank.geometry;
    bank.updateMatrix();
    const vertex=i=>new T.Vector3().fromBufferAttribute(attributes.position,index.getX(i)).applyMatrix4(bank.matrix);
    for (let i=0;i<index.count;i+=3) {
      const a=vertex(i), b=vertex(i+1), c=vertex(i+2);
      if (a.y<.046) continue;
      const patch=Math.sin(a.x*75+a.z*38)+Math.sin(a.z*137)+Math.sin(a.y*233-a.x*49);
      if (patch+rng()<.13) continue;
      for(let j=0;j<3;j++) {
        const root=a.clone().lerp(b,rng()).lerp(c,rng());
        const height=.002+(.004+.0018*patch)*rng();
        const batch=batches[Math.floor(3*rng())];
        for(let k=0;k<6;k++) {
          const theta=k*2.4+2*rng(), dx=Math.cos(theta), dz=Math.sin(theta);
          const x=root.x+dx*.0009, z=root.z+dz*.0009, y=root.y-.00075;
          const r=.00048, spread=.003*rng();
          batch.push(x-dz*r,y,z+dx*r,x+dz*r,y,z-dx*r,
            x+dx*spread,y+height*(.8+.6*rng()),z+dz*spread);
        }
      }
    }
  }
  for (const [i,positions] of batches.entries()) {
    const geometry=new T.BufferGeometry();
    geometry.setAttribute('position',new T.Float32BufferAttribute(positions,3));
    geometry.computeVertexNormals();
    const color=[0x334a0c,0x647b1e,0x95a43c][i];
    scene.add(new T.Mesh(geometry,new T.MeshStandardMaterial({color,side:T.DoubleSide})));
  }
}

// Only tessellate the foreground stone. Sample the same UVs as the
// normal map, with the first JPEG row at the top of each tile.
function stoneGeometry(T,height,repeat) {
  const rock=new T.SphereGeometry(1,height ? 320 : 64,height ? 208 : 48);
  const p=rock.attributes.position;
  for (let i=0;i<p.count;i++) {
    const x=p.getX(i), y=p.getY(i), z=p.getZ(i);
    let r=1+.056*Math.sin(x*7+z)*Math.cos(5*y+z*5)+.024*Math.sin(x*16-y*9+z*12);
    // Move the UV pole below the waterline. Keep the stone cap continuous.
    const f=Math.acos(y)/(Math.PI*Math.max(.001,Math.hypot(x,z)));
    const u=.5+x*f, v=.5-z*f;
    rock.attributes.uv.setXY(i,u,v);
    if (height && y>0) {
      const col=Math.floor((u*repeat.x%1)*height.width);
      const row=height.height-1-Math.floor((v*repeat.y%1)*height.height);
      const h=height.data[4*(row*height.width+col)]/255;
      r+=.135*(h-.5)*Math.min(1,y*5);
    }
    p.setXYZ(i,x*r,Math.tanh(y*1.65)*r,z*r);
  }
  rock.computeVertexNormals();
  return rock;
}

export async function setup({THREE:T,rng,size,load}) {
  const scene=new T.Scene();
  const camera=new T.PerspectiveCamera(29,size[0]/size[1],.005,10);
  camera.position.set(.126,.435,.52);
  camera.lookAt(0,.078,0);
  camera.userData.mutracerLens={fStop:3.5,focusDistance:'Fallen leaf'};

  function put(geometry,material,x,y,z) {
    const mesh=new T.Mesh(geometry,material);
    mesh.position.set(x,y,z);
    scene.add(mesh);
    return mesh;
  }
  const sand=textured(T,'gravel',{repeat:[3,3]});
  sand.color.set(0xab9682);
  const pool=textured(T,'ripples',{repeat:[6,6],strength:.94});
  pool.roughness=.44;
  const moss=await scanned(T,load,'mossy_rock',{repeat:[1.25,1.25]});
  moss.color.set(0x8b9e72);
  const slate=await scanned(T,load,'rock_boulder_dry',{repeat:[1.72,1.72]});
  slate.color.set(0x838e96);
  slate.roughness=.54;
  const granite=slate.clone();
  granite.color.set(0x978270);
  granite.roughness=.73;
  const bark=await scanned(T,load,'bark_brown_01',{repeat:[.72,1.6]});
  const green=textured(T,'leaf',{size:512});
  const gold=textured(T,'autumn-leaf',{size:768,seed:12});
  gold.ior=1.36;
  const leaf=blade(T);
  const banks=[];

  put(new T.BoxGeometry(2,.04,2),sand,0,-.05,0);
  put(new T.BoxGeometry(2,.065,2),pool,0,0,0);
  const rock=stoneGeometry(T);
  const height=await scanTexture(load,'rock_boulder_dry_disp.jpg');
  function stone(m,x,y,z,w,h,d) {
    const mesh=put(rock,m,x,y,z);
    mesh.scale.set(w,h,d);
    mesh.rotation.y=rng()*Math.PI;
    return mesh;
  }
  for(let i=0;i<58;i++) {
    const x=rng()*1.8-.9, z=-.17-rng()*.71;
    const r=.06+rng()*.16;
    stone(i%4 ? moss : slate,x,.03,z,r,r*.64,r*.8);
  }
  for(let i=0;i<38;i++) {
    const r=.012+rng()*.039;
    stone(i%3 ? granite : slate,rng()*.96-.48,.01,rng()*.45-.16,r,r*.77,r*.88);
  }
  const center=stone(slate,.015,.016,.018,.163,.087,.129);
  center.geometry=stoneGeometry(T,height.image,slate.map.repeat);
  banks.push(stone(moss,-.227,.014,-.05,.127,.101,.116));
  banks.push(stone(moss,.248,.018,-.12,.125,.114,.126));
  for(const [x,z,r] of [[-.27,-.21,.076],[.32,-.32,.09],[-.095,-.61,.047],[.12,-.75,.08]]) {
    put(new T.CylinderGeometry(r*.72,r,1,48),bark,x,.45,z).rotation.z=x*.35;
  }
  for(const [x,y,z] of [[-.19,.096,-.035],[.235,.101,-.067],[-.07,.121,-.22],[.32,.035,.08]]) {
    for(let i=0;i<8;i++) {
      const sprig=put(leaf,green,x,y,z);
      sprig.rotation.order='YXZ';
      sprig.rotation.set(.13+.93*rng(),i*2.4,.78*rng()-.39);
      sprig.scale.set(.04+.06*rng(),.14,.06+.095*rng());
    }
  }
  mossTufts(T,scene,banks,rng);
  const fallen=put(leaf,gold,-.078,.092,.062);
  fallen.name='Fallen leaf';
  fallen.scale.set(.18,.078,.18);
  fallen.rotation.y=-1.09;
  // Rest the leaf on the highest point beneath it, even if the seed changes.
  const bounds=new T.Box3().setFromObject(fallen,true);
  const ray=new T.Raycaster(new T.Vector3(),new T.Vector3(0,-1,0));
  const vertices=center.geometry.attributes.position;
  center.updateMatrixWorld();
  let contact=-Infinity;
  for(let i=0;i<vertices.count;i++) {
    const p=ray.ray.origin.fromBufferAttribute(vertices,i).applyMatrix4(center.matrixWorld);
    if (p.y<=bounds.min.y+contact || p.x<bounds.min.x || p.x>bounds.max.x || p.z<bounds.min.z || p.z>bounds.max.z) continue;
    const y=p.y;
    p.y=bounds.max.y+.01;
    const hit=ray.intersectObject(fallen)[0];
    if (hit) contact=Math.max(contact,y-hit.point.y);
  }
  if (Number.isFinite(contact)) fallen.position.y+=contact;
  const drop=finish(T,'water');
  const bead=new T.SphereGeometry(1,24,16);
  for (const [u,v,r] of [[.09,.43,.0052],[-.15,.57,.0024],[.24,.53,.0017],
    [-.23,.32,.002],[.12,.46,.0012],[-.13,.61,.0011],[.23,.68,.0027]]) {
    const point=fallen.localToWorld(leafPoint(T,u,v));
    put(bead,drop,point.x,point.y+r*.36,point.z).scale.set(r,r*.84,r);
  }
  const stem=put(new T.CylinderGeometry(.001,.0014,.042,8),bark,-.096,fallen.position.y,.071);
  stem.rotation.z=-Math.PI/2;
  stem.rotation.y=.48;

  function light(color,power,w,h,x,y,z) {
    const panel=new T.RectAreaLight(color,power,w,h);
    panel.position.set(x,y,z);
    panel.lookAt(0,.06,0);
    scene.add(panel);
  }
  light(0xffe6c0,425,.09,.1,-.545,.61,-.19);
  light(0xcfe6ff,2.18,1,1,.48,.65,.55);
  light(0xfff3cd,2.8,.73,.34,.15,.5,-.73);
  // Leave a gap above the subject for direct light through the canopy.
  for(let i=0;i<90;i++) {
    const x=rng()*.8-.4, z=rng()*.64-.32;
    if(Math.hypot(x,z*1.75)<.135) continue;
    const shade=put(leaf,green,x-.32,.37,z-.14);
    shade.rotation.y=rng()*Math.PI*2;
    shade.scale.setScalar(.095);
  }
  // Small pebbles straddling the waterline give the ripples a scale cue.
  const pebble=new T.IcosahedronGeometry(1,2);
  for(let i=0;i<280;i++) {
    const x=rng()*.56-.28, z=.34*rng()-.057;
    if(Math.hypot(x,z)<.13) continue;
    const r=.003+.017*rng()**2;
    const mesh=put(pebble,[granite,slate,moss][i%3],x,.016+rng()*.009,z);
    mesh.scale.set(r,r*.72,r*(.5+.62*rng()));
    mesh.rotation.set(rng(),rng()*6,rng());
  }
  scene.background=new T.Color(0x27332a);
  return {scene,camera};
}
export function frame() {}
