import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile, readdir} from 'node:fs/promises';
import * as T from 'three';
import * as swatches from '../skills/mutracer-render/assets/studio/swatches.mjs';
import {finish, finishes, scanned, scans, surface, surfaces, textured, tiles} from '../skills/mutracer-render/assets/studio/materials.mjs';
import {lightRig} from '../skills/mutracer-render/assets/studio/lights.mjs';
import {cameraMove} from '../skills/mutracer-render/assets/studio/motion.mjs';

test('studio ships all helpers and only the supported MaterialX catalog', async () => {
  const {files} = JSON.parse(await readFile(new URL('../package.json',import.meta.url)));
  const folder = 'skills/mutracer-render/assets/studio/';
  const entries = await readdir(new URL('../'+folder,import.meta.url),{recursive:true});
  assert.ok(!entries.some(path=>/\.(jpg|jpeg|png|exr)$/i.test(path)));
  const helpers = entries.filter(path=>/\.(mjs|json)$/.test(path))
    .map(path=>folder+path.replaceAll('\\','/'));
  const catalog = surfaces.map(id=>folder+'materials/'+id+'.mtlx');
  assert.deepEqual(files.filter(f=>f.startsWith(folder)).sort(),[...helpers,...catalog].sort());
});

test('finish instances are independent and graph import errors propagate', async () => {
  for (const {id} of finishes) assert.ok(finish(T,id).isMeshPhysicalMaterial);
  assert.equal(finish(T,'bottle').attenuationDistance,.5);
  assert.equal(finish(T,'brushed').userData.mutracerOpenPBR.specularAnisotropy,.8);
  const a = finish(T,'cotton');
  a.userData.mutracerOpenPBR.fuzzColor[0] = 0;
  assert.equal(finish(T,'cotton').userData.mutracerOpenPBR.fuzzColor[0],1);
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
  await select('forest');
  assert.equal(loaded.length,0);
  await select('home');
  await select('home');
  assert.equal(loaded.length,6);
  await select('overview');
  assert.equal(loaded.length,12);
  const names=[];
  shot.scene.traverseVisible(o=>{if(o.isMesh) names.push(o.material.name);});
  assert.ok(names.includes('varnished-wood'));
  assert.ok(names.includes('brushed'));
  assert.ok(!names.includes('bark'));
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
      for (const t of [3,1.5,0]) {
        pose(t);
        if (move === 'rack') {
          const distance = camera.position.z - subject.position.z + .1*(1-2*t/3);
          assert.ok(Math.abs(distance-camera.userData.mutracerLens.focusDistance)<1e-9);
        }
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
