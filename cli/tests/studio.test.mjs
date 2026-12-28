import assert from 'node:assert/strict';
import {test} from 'node:test';
import {basename} from 'node:path';
import {readFile, readdir} from 'node:fs/promises';
import * as T from 'three';
import * as starter from '../skills/mutracer-render/assets/studio/scene.mjs';
import * as crema from '../examples/crema.mjs';
import {setup as woodland} from '../skills/mutracer-render/assets/studio/examples/woodland.mjs';
import * as swatches from '../skills/mutracer-render/assets/studio/materials/swatches.mjs';
import {finish, finishes, scanned, scans, surface, surfaces, textured, tiles} from '../skills/mutracer-render/assets/studio/materials.mjs';
import {lightRig} from '../skills/mutracer-render/assets/studio/materials/lights.mjs';
import {cameraMove} from '../skills/mutracer-render/assets/studio/materials/motion.mjs';

test('studio ships all helpers and only the supported MaterialX catalog', async () => {
  const {files} = JSON.parse(await readFile(new URL('../package.json',import.meta.url)));
  const folder = 'skills/mutracer-render/assets/studio/';
  const entries = await readdir(new URL('../'+folder,import.meta.url),{recursive:true});
  assert.ok(!entries.some(path=>/\.(jpg|jpeg|png|exr|glb)$/i.test(path)));
  const helpers = entries.filter(path=>/\.(mjs|json)$/.test(path))
    .map(path=>folder+path.replaceAll('\\','/'));
  const viewerOnly = entries.filter(path=>path.endsWith('.mtlx'))
    .map(path=>basename(path,'.mtlx')).filter(id=>!surfaces.includes(id));
  assert.deepEqual(viewerOnly.sort(),['brick-wall','cobblestone','cooling-lava','embers','hex-panel',
    'hot-steel','led-matrix','mossy-stone','nebula','neon-truchet']);
  const catalog = surfaces.map(id=>folder+'materials/'+id+'.mtlx');
  assert.deepEqual(files.filter(f=>f.startsWith(folder)).sort(),[...helpers,...catalog].sort());
});

test('finish instances are independent and graph import errors propagate', async () => {
  for (const {id} of finishes) assert.ok(finish(T,id).isMeshPhysicalMaterial);
  assert.equal(finish(T,'bottle').attenuationDistance,.5);
  assert.equal(finish(T,'brushed').userData.mutracerOpenPBR.specularAnisotropy,.8);
  const a = finish(T,'cotton');
  a.sheenColor.r = 0;
  assert.equal(finish(T,'cotton').sheenColor.r,1);
  for (const id of surfaces) {
    const m = await surface(T,{materialX: url => readFile(url)},id);
    assert.ok(m.userData.mutracerMaterialX.length);
  }
  await assert.rejects(surface(T,{materialX(){ throw Error('unsupported'); }},'leather'),/unsupported/);
  assert.throws(()=>finish(T,'missing'),/Unknown/);
});

test('textured materials use seeded, aligned color and data maps with the expected wrap', () => {
  const ids=Object.values(tiles).flat();
  assert.equal(new Set(ids).size,ids.length);
  for (const id of ids) {
    const leaf=id==='leaf'||id==='autumn-leaf';
    const repeat=leaf ? [1,1] : [2,3];
    const options={size:64,seed:73,repeat};
    const m=textured(T,id,options);
    assert.equal(m.map.colorSpace,T.SRGBColorSpace);
    assert.equal(m.roughnessMap.colorSpace,T.NoColorSpace);
    assert.equal(m.normalMap.colorSpace,T.NoColorSpace);
    for(const key of ['map','roughnessMap','normalMap']) {
      const t=m[key];
      assert.equal(t.wrapS,leaf ? T.ClampToEdgeWrapping : T.RepeatWrapping);
      assert.equal(t.wrapT,t.wrapS);
      assert.deepEqual(t.repeat.toArray(),repeat);
      assert.equal(t.image.data.length,64*64*4);
      assert.ok(t.image.data.some((x,i)=>i%4===0 && x!==t.image.data[0]),id+' '+key);
    }
    assert.deepEqual(m.map.image.data,textured(T,id,options).map.image.data);
    assert.notDeepEqual(m.map.image.data,textured(T,id,{...options,seed:74}).map.image.data);
  }
  assert.throws(()=>textured(T,'leaf',{repeat:[2,2]}),/one UV tile/);
  assert.throws(()=>textured(T,'bogus'),/Unknown texture/);
  assert.throws(()=>textured(T,'oak',{size:Infinity}),/Invalid texture/);
});

test('local PBR sets bind matching UVs for example and custom IDs and report missing files', async () => {
  for(const id of [...Object.keys(scans),'oak_boards_01']) {
    const paths=[];
    const load={texture:async url=>{
      paths.push(url.pathname.split('/materials/scans/')[1]);
      return new T.DataTexture();
    }};
    const m=await scanned(T,load,id,{repeat:[.25,2],strength:.7});
    assert.equal(m.map.colorSpace,T.SRGBColorSpace);
    assert.equal(m.roughnessMap.colorSpace,T.NoColorSpace);
    assert.equal(m.normalMap.colorSpace,T.NoColorSpace);
    assert.deepEqual(paths.sort(),[id+'.jpg',id+'_nor_gl.jpg',id+'_rough.jpg']);
    assert.deepEqual(m.normalScale.toArray(),[.7,.7]);
    for(const t of [m.map,m.normalMap,m.roughnessMap]) {
      assert.equal(t.flipY,true);
      assert.deepEqual(t.repeat.toArray(),[.25,2]);
      assert.equal(t.wrapS,T.RepeatWrapping);
      assert.equal(t.wrapT,T.RepeatWrapping);
    }
  }
  await assert.rejects(scanned(T,{},'../missing'),/Invalid scan ID/);
  await assert.rejects(scanned(T,{},'mossy_rock',{strength:-1}),/Invalid scan/);
  await assert.rejects(scanned(T,{async texture(){throw Error('missing file');}},'mossy_rock'),/mossy_rock.*guide materials/);
});

test('swatch selection loads only visible graphs and supports replay', async () => {
  const loaded=[];
  const shot=swatches.setup({THREE:T,size:[900,600],load:{materialX:async url=>loaded.push(url)}});
  const select=collection=>swatches.frame({...shot,state:{collection:swatches.controls.collection.options.indexOf(collection)}});
  await select('textured-forest');
  assert.equal(loaded.length,0);
  await select('surface-fabric');
  await select('surface-fabric');
  assert.equal(loaded.length,5);
  const positions = [];
  shot.scene.traverseVisible(o=>{if(o.geometry?.type==='SphereGeometry') positions.push(o.position);});
  assert.equal(positions.length,5);
  assert.equal(positions[3].x,-positions[4].x);
  assert.equal(positions[3].y,positions[4].y);
  await select('overview');
  assert.equal(loaded.length,11);
  const names=[];
  shot.scene.traverseVisible(o=>{if(o.isMesh) names.push(o.material.name);});
  assert.ok(names.includes('varnished-wood'));
  assert.ok(names.includes('brushed'));
  assert.ok(!names.includes('bark'));
});

test('finish pages show every preset once with a visible rim light and refraction reference', async () => {
  const shot = swatches.setup({THREE:T,size:[640,360]});
  const seen = [];
  for (const [collection,name] of swatches.controls.collection.options.entries()) {
    if (!name.startsWith('finish-')) continue;
    await swatches.frame({...shot,state:{collection}});
    const panels = [];
    let wall;
    shot.scene.traverseVisible(o=>{
      if (o.isRectAreaLight) panels.push(o);
      if (o.geometry?.type==='PlaneGeometry') wall=o;
      if (o.geometry?.type==='SphereGeometry') seen.push(o.material.name);
    });
    if (name==='finish-glass') assert.ok(wall.material.map);
    const rim = panels.find(o=>o.position.z<0);
    assert.ok(wall.position.z < rim.position.z);
  }
  assert.deepEqual(seen,finishes.map(m=>m.id));
});

function checkMotion(module, shot, subjects, moving, extra = []) {
  const {duration,fps} = module.output;
  const {camera} = shot;
  function sample(t) {
    module.frame({...shot,t});
    camera.updateMatrixWorld();
    const point = new T.Vector3();
    for (const subject of subjects) {
      subject.updateWorldMatrix(true,true);
      subject.traverse(node=>{
        if (!node.isMesh) return;
        const positions = node.geometry.attributes.position;
        for (let i=0; i<positions.count; i++) {
          point.fromBufferAttribute(positions,i).applyMatrix4(node.matrixWorld).project(camera);
          assert.ok(Math.max(Math.abs(point.x),Math.abs(point.y),Math.abs(point.z))<1,
            (node.name || node.material.name)+' outside frame at '+t);
        }
      });
    }
    return [camera,...moving].map(node=>[...node.position.toArray(),...node.quaternion.toArray(),...node.scale.toArray()]);
  }
  const times = [0,duration/2,duration-1/fps,...extra];
  const poses = times.map(sample);
  for (let i=1;i<3;i++) assert.notDeepEqual(poses[i],poses[i-1]);
  for (let i=times.length-1;i>=0;i--) assert.deepEqual(sample(times[i]),poses[i]);
  return poses;
}

test('the starter frames one subject above a floor without external assets', async () => {
  const shot = await starter.setup({THREE:T,size:starter.output.size});
  const meshes = shot.scene.getObjectsByProperty('isMesh',true);
  assert.equal(meshes.length,2);
  const subject = meshes.find(mesh=>mesh.geometry.type!=='PlaneGeometry');
  assert.equal(new T.Box3().setFromObject(subject).min.y,0);
  checkMotion(starter,shot,[subject],[]);
});

test('Crema starts under pressure and replays the camera, press, dial and pour at any aspect', () => {
  assert.deepEqual(crema.output,{
    duration:2,fps:24,size:[960,540],spp:32,render:{bounces:8},
    display:{toneMapping:'agx',toneMappingExposure:1},
  });
  for (const size of [crema.output.size,[540,540],[540,960]]) {
    const shot = crema.setup({THREE:T,size,rng:()=>.5});
    const get = name=>shot.scene.getObjectByName(name);
    const moving = ['Lever','Piston','Needle','Pour'].map(get);
    const poses = checkMotion(crema,shot,[get('Machine')],moving,[crema.output.duration]);
    assert.ok(get('Lever').rotation.z<0 && get('Piston').position.y<257);
    assert.ok(get('Needle').rotation.z<0);
    assert.ok(get('Pour').visible && get('Pour').scale.x>1);
    for (let part=0;part<=moving.length;part++) {
      assert.notDeepEqual(poses[0][part],poses[1][part]);
      assert.notDeepEqual(poses[1][part],poses[2][part]);
    }
  }
});

test('woodland describes a missing height map', async () => {
  const load = {async texture(url) {
    if (url.pathname.endsWith('_disp.jpg')) throw Error('missing');
    return new T.DataTexture();
  }};
  await assert.rejects(woodland({THREE:T,size:[640,360],load}),/rock_boulder_dry_disp.jpg.*guide materials/);
});

function fixture(aspect) {
  const camera = new T.PerspectiveCamera(30,aspect);
  const subject = new T.Group();
  subject.position.set(3,2,1);
  subject.scale.setScalar(.1);
  for (const z of [-1,1]) {
    const mesh = new T.Mesh(new T.BoxGeometry(4,1,1));
    mesh.position.z = z;
    subject.add(mesh);
  }
  return {subject,camera};
}

test('camera replay, axial rack focus and framing at both aspects', () => {
  for (const aspect of [9/16,16/9]) {
    for (const move of ['orbit','push','pull','reveal','rise','follow','rack','macro']) {
      const {subject,camera} = fixture(aspect);
      const [focus,endFocus] = subject.children;
      const pose = cameraMove(T,camera,subject,{move,focus,endFocus,fStop:4,yaw:0,elevation:0});
      const snapshot = () => [...camera.matrixWorld.elements,camera.userData.mutracerLens.focusDistance];
      pose(1.25);
      const original = snapshot();
      for (const t of [3,1.5,.75,0]) {
        pose(t);
        const progress = T.MathUtils.smoothstep(t,0,3);
        const mark = focus.getWorldPosition(new T.Vector3()).lerp(endFocus.getWorldPosition(new T.Vector3()),progress);
        const depth = -camera.worldToLocal(mark).z;
        assert.ok(Math.abs(depth-camera.userData.mutracerLens.focusDistance)<1e-9,move);
        if (move === 'macro') continue;
        for (const mesh of subject.children) {
          const vertices = mesh.geometry.attributes.position;
          for (let i=0;i<vertices.count;i++) {
            const v = mesh.localToWorld(new T.Vector3().fromBufferAttribute(vertices,i)).project(camera);
            assert.ok(v.toArray().every(c=>Math.abs(c)<=1),move);
          }
        }
      }
      pose(1.25);
      assert.deepEqual(snapshot(),original);
      if (move === 'follow') {
        subject.position.x += 5;
        pose(1.25);
        assert.equal(camera.position.x,8);
      }
    }
  }
});

test('rig faces the subject and scales without mutating existing lighting', () => {
  const {camera,subject} = fixture(1);
  const scene = new T.Scene();
  const key = new T.AmbientLight();
  scene.add(subject,key);
  camera.position.set(4,2,1);
  for (const style of ['soft','strip','glass','window']) {
    const rig = lightRig(T,subject,camera,style);
    for (const panel of rig.children) {
      const normal = new T.Vector3(0,0,-1).applyQuaternion(panel.quaternion);
      assert.ok(normal.dot(subject.position.clone().sub(panel.position).normalize())>.999);
    }
    subject.scale.multiplyScalar(2);
    const larger = lightRig(T,subject,camera,style);
    assert.ok(Math.abs(larger.children[0].width-2*rig.children[0].width)<1e-9);
    assert.deepEqual(scene.children,[subject,key]);
  }
});

test('seeking across a cut restores each focal length and follows parent transforms', () => {
  const {camera,subject} = fixture(1);
  const parent = new T.Group();
  parent.add(subject);
  const wide = cameraMove(T,camera,subject,{move:'follow',focal:30,focus:'Dial'});
  const tight = cameraMove(T,camera,subject,{focal:85});
  wide(.25);
  const first = camera.projectionMatrix.clone();
  const x = camera.position.x;
  tight(.5);
  assert.ok(camera.fov<20);
  parent.position.x += 2;
  wide(.25);
  assert.equal(camera.userData.mutracerLens.focusDistance,'Dial');
  assert.ok(Math.abs(camera.position.x-x-2)<1e-9);
  assert.ok(first.equals(camera.projectionMatrix));
});

test('wide macro stays outside the subject and camera moves never cross a pole', () => {
  const {subject,camera} = fixture(1.5);
  const [focus,endFocus] = subject.children;
  for (const options of [{fStop:-1},{move:'rack'},{focus,endFocus},{focus:'Dial',endFocus,fStop:4}]) {
    assert.throws(()=>cameraMove(T,camera,subject,options));
  }
  const sphere = new T.Box3().setFromObject(subject).getBoundingSphere(new T.Sphere());
  cameraMove(T,camera,subject,{move:'macro',focal:8})(1.5);
  assert.ok(camera.position.distanceTo(sphere.center)>sphere.radius+camera.near);
  for (const move of ['orbit','push','pull','reveal','rise','macro','follow','rack']) {
    for (const elevation of [-2,2]) {
      const pose = cameraMove(T,camera,subject,{move,elevation,yaw:0,arc:0,focus,endFocus,fStop:4});
      for (const t of [0,1.5,3]) {
        pose(t);
        assert.ok(camera.position.z>sphere.center.z,move);
      }
    }
  }
});
