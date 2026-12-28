import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import * as THREE from 'three';
import {modelShot} from '../src/model.mjs';

const file = path => fileURLToPath(new URL(path,import.meta.url));
const cli = (...args) => promisify(execFile)(process.execPath,[file('../dist/main.mjs'),...args],{
  env:{...process.env,MUTRACER_BIN:file('absent-worker')},
});

test('help and bundled guides work offline without a worker', async () => {
  for (const [args,pattern] of [
    [['--help'],/doctor.*--json/], [['guide'],/demo -o demo.png/],
    [['guide','skill'],/--motion turntable/], [['guide','simulation'],/domino.mp4/],
  ]) assert.match((await cli(...args)).stdout,pattern);
  for (const name of ['materials','lighting','motion']) {
    const expected = await readFile(file('../skills/mutracer-render/references/'+name+'.md'),'utf8');
    assert.equal((await cli('guide',name)).stdout,expected);
  }
  await assert.rejects(cli('guide','../../package.json'),{code:2});
});

test('doctor reports missing worker with independent disk and Node checks', async () => {
  await assert.rejects(cli('doctor','--json'),error => {
    const {exitCode,checks} = JSON.parse(error.stdout);
    assert.equal(error.code,3);
    assert.equal(exitCode,error.code);
    assert.equal(checks.node.status,'ok');
    assert.ok(checks.disk.bytes > 0);
    assert.match(checks.native.hint,/MUTRACER_BIN/);
    for (const key of ['gpu','hardwareRayQuery','vram','weights','video']) assert.equal(checks[key].status,'unknown');
    return true;
  });
  await assert.rejects(cli('doctor'),error => /Exit code 3/.test(error.stdout));
});

test('doctor distinguishes inaccessible temporary storage from a GPU failure', {skip:!process.env.MUTRACER_BIN}, async () => {
  const missing = file('absent-directory');
  await assert.rejects(promisify(execFile)(process.execPath,[file('../dist/main.mjs'),'doctor','--json'],{
    env:{...process.env,TMPDIR:missing,TEMP:missing,TMP:missing},
  }),error => {
    const {exitCode,checks} = JSON.parse(error.stdout);
    assert.equal(exitCode,3);
    assert.equal(checks.temporaryStorage.status,'error');
    assert.equal(checks.gpu.status,'unknown');
    return true;
  });
});

test('init isolates optional dependencies and refuses existing projects', async t => {
  const root = await mkdtemp(join(tmpdir(),'mutracer-init-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  for (const name of ['default','product','studio','interior','outdoor','animation','sculta','rapier','cloth','liquid']) {
    const dir = join(root,name);
    const {stdout} = await cli('init',dir,...(name === 'default' ? [] : ['--template',name]));
    assert.match(stdout,/npm run draft/);
    const {scripts,dependencies} = JSON.parse(await readFile(join(dir,'package.json')));
    assert.ok(scripts.still && scripts.draft);
    assert.equal(!!scripts.model,name === 'sculta');
    assert.equal(!!dependencies['@dimforge/rapier3d-compat'],name === 'rapier');
    const scene = scripts.still.includes('scene.mjs') ? 'scene.mjs' : 'render.mjs';
    assert.ok((await readFile(join(dir,scene))).length);
  }
  const assets = file('../skills/mutracer-render/assets/studio/');
  const {files} = JSON.parse(await readFile(file('../package.json')));
  const prefix = 'skills/mutracer-render/assets/studio/materials/';
  const expected = files.filter(path=>path.startsWith(prefix)).map(path=>path.slice(prefix.length)).sort();
  assert.equal(expected.filter(name=>name.endsWith('.mtlx')).length,45);
  for (const name of ['default','studio','sculta','interior','outdoor']) {
    const dir = join(root,name);
    const camera = ['default','studio','sculta'].includes(name);
    const entries = ['scene.mjs','materials','materials.mjs','package.json'];
    if (camera) entries.push('motion.mjs',name === 'sculta' ? 'camera.sculta' : 'model.glb');
    assert.deepEqual((await readdir(dir)).sort(),entries.sort());
    assert.deepEqual((await readdir(join(dir,'materials'))).sort(),expected);
    const source = camera ? 'scene.mjs' : name+'.mjs';
    assert.deepEqual(await readFile(join(dir,'scene.mjs')),await readFile(join(assets,source)));
  }
  for (const name of expected) {
    assert.deepEqual(await readFile(join(root,'studio','materials',name)),await readFile(join(assets,'materials',name)));
  }
  const scene = join(root,'product','scene.mjs');
  await writeFile(scene,'edited');
  await assert.rejects(cli('init',join(root,'product')),{code:3});
  assert.equal(await readFile(scene,'utf8'),'edited');
  await assert.rejects(cli('init',join(root,'invalid'),'--template','constructor'),{code:2});
});

test('turntable fits translated, scaled hierarchies throughout the orbit', async () => {
  for (const size of [[360,640],[640,360]]) {
    const model = new THREE.Group();
    model.position.set(13,21,-17);
    model.rotation.y = .42;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(8,1,2),new THREE.MeshStandardMaterial());
    const material = mesh.material;
    mesh.scale.set(.001,.002,.001);
    model.add(mesh);
    const shot = modelShot(new URL('file:///test.glb'),{duration:'2.5'});
    const {camera} = await shot.setup({THREE,size,load:{gltf:async () => ({scene:model})}});
    assert.equal(mesh.parent,model);
    assert.equal(mesh.material,material);
    assert.deepEqual(model.position.toArray(),[13,21,-17]);
    camera.aspect = size[0] / size[1];
    camera.updateProjectionMatrix();
    model.updateWorldMatrix(true,true);
    const bounds = new THREE.Box3().setFromObject(model,true);
    assert.ok(Math.abs(bounds.min.y) < 1e-8);
    const positions = [];
    for (let i = 0; i <= 24; i++) {
      shot.frame({camera,t:2.5 * i / 24});
      camera.updateMatrixWorld();
      positions.push(camera.position.clone());
      for (const x of [bounds.min.x,bounds.max.x]) for (const y of [bounds.min.y,bounds.max.y]) {
        for (const z of [bounds.min.z,bounds.max.z]) {
          const point = new THREE.Vector3(x,y,z).project(camera);
          assert.ok(point.toArray().every(v => Math.abs(v) < 1));
        }
      }
    }
    assert.ok(positions[0].distanceTo(positions[12]) > 1);
    assert.ok(positions[0].distanceTo(positions[24]) < 1e-8);
  }
});

test('invalid motion and duration keep render error summaries', async () => {
  for (const args of [['--duration','0'],['--motion','pan']]) {
    await assert.rejects(cli('render','model.glb',...args,'-o','movie.mp4'),error => {
      assert.equal(error.code,2);
      const summary = JSON.parse(error.stdout.trim().split('\n').at(-1));
      assert.equal(summary.error.code,2);
      assert.ok(summary.error.message.includes(args[0]));
      return true;
    });
  }
});

test('direct textured glTF validation respects fractional duration and fps', {skip:!process.env.MUTRACER_BIN}, async () => {
  const {stdout} = await promisify(execFile)(process.execPath,[file('../dist/main.mjs'),'validate',
    file('../examples/animated-triangle.gltf'),'--duration','.25','--fps','24','--preset','balanced']);
  const plan = stdout.trim().split('\n').map(line => JSON.parse(line)).find(event => event.event === 'validated');
  assert.equal(plan.frames,6);
  assert.equal(plan.preset,'balanced');
});
