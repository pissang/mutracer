import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DescriptorReplica, deltaPacketParts, fullPacketParts} from '../../native/src/descriptor-transport.ts';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {before, after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {readFrame} from '../src/frame-cache.mjs';

const root = await mkdtemp(join(tmpdir(),'mutracer-fingerprint-'));
let prepare, runJob;
before(async () => {
  const outfile = join(root,'runtime.mjs');
  await build({stdin:{contents:"export {prepare} from './shot.mjs'; export {runJob} from './job.mjs';",
    resolveDir:fileURLToPath(new URL('../src/',import.meta.url))}, outfile, bundle:true, platform:'node', format:'esm',
    define:{'import.meta.url':JSON.stringify(new URL('../src/job.mjs',import.meta.url).href)}});
  ({prepare,runJob} = await import(pathToFileURL(outfile)));
});
after(() => rm(root,{recursive:true,force:true}));

function animation(segments) {
  return {
    output:{size:[64,64],duration:4/24,fps:24,spp:1,denoise:'none'},
    setup({THREE}) {
      const scene = new THREE.Scene();
      scene.add(new THREE.Mesh(new THREE.PlaneGeometry(1,1,segments,segments),new THREE.MeshStandardMaterial()));
      return {scene,camera:new THREE.PerspectiveCamera()};
    },
    frame({frame,camera}) { camera.position.z = 2 + frame; },
  };
}

test('replica updates crossing block and tree boundaries match fresh full packets', () => {
  const words = new Uint32Array(4*1024*1024 + 7);
  let bytes = 0;
  const sha256 = data => {
    bytes += data.byteLength;
    return createHash('sha256').update(data).digest();
  };
  const replica = new DescriptorReplica(sha256);
  replica.apply(fullPacketParts(words.length,[words]));
  const initial = replica.fingerprint();
  bytes = 0;
  const spans = [1024*1024 - 1,words.length-2].map(at => ({at,data:new Uint32Array([1,2])}));
  for (const {at,data} of spans) words.set(data,at);
  replica.apply(deltaPacketParts(words.length,spans));
  const edited = replica.fingerprint();
  assert.notEqual(edited,initial);
  assert.ok(bytes < 256*1024);
  bytes = 0;
  replica.apply(deltaPacketParts(words.length,[]));
  assert.equal(replica.fingerprint(),edited);
  assert.equal(bytes,0);
  replica.reset();
  assert.throws(() => replica.fingerprint(),/Missing descriptor/);
  replica.apply(fullPacketParts(words.length,[words]));
  assert.equal(replica.fingerprint(),edited);
});

test('hash cost follows changed blocks, including skipped changes and full resets', async t => {
  for (const segments of [64,512]) {
    let bytes = 0;
    const module = animation(segments);
    const pose = module.frame;
    module.frame = context => {
      pose(context);
      const mesh = context.scene.children[0];
      mesh.position.x = context.frame >= 4 ? 1 : 0;
      mesh.material.roughness = context.frame >= 5 ? .25 : .75;
    };
    const shot = await prepare(module,undefined,{},module.output,{},{observeHash:length => bytes += length});
    t.after(() => shot.dispose());
    const frame = (i,full) => shot.frame(i/24,i,full);
    const initial = await frame(0);
    assert.equal(bytes,0);
    const key = initial.source;
    assert.ok(bytes >= initial.descriptor.length);
    if (segments === 512) assert.ok(bytes > 8*1024*1024);
    bytes = 0;
    const next = await frame(1);
    assert.ok(next.cameraOnly);
    const snapshot = Promise.resolve(next.source);
    const skipped = await frame(2);
    const back = await frame(0);
    assert.notEqual(await snapshot,key);
    assert.equal(next.source,await snapshot);
    assert.throws(() => skipped.source,/next pose/);
    assert.equal(back.source,key);
    assert.ok(bytes > 0 && bytes < 160*1024, String(bytes));
    bytes = 0;
    await frame(4);
    const changed = (await frame(5)).source;
    assert.ok(bytes > 0 && bytes < 512*1024, String(bytes));
    assert.equal((await frame(5,true)).source,changed);
    assert.equal((await frame(0,true)).source,key);
  }
});

test('absent image or invalid record never requests scene verification', async () => {
  const path = join(root,'missing.png');
  const identify = () => assert.fail('unexpected verification');
  await writeFile(path+'.json',JSON.stringify({source:'old',png:'invalid'}));
  assert.equal(await readFrame(path,identify,0),undefined);
  await writeFile(path,'pixels');
  await writeFile(path+'.json','{');
  assert.equal(await readFrame(path,identify),undefined);
});

// Exercise the actual encoder, scheduler and filesystem with only native I/O replaced.
async function harness() {
  const dir = await mkdtemp(join(root,'job-'));
  const module = animation(192);
  const pose = module.frame;
  const worker = {
    info:{build:'test',capabilities:['async-png','check-settings']},
    close(){}, scene(){},
    request:() => ({header:{},bytes:Buffer.from('still')}),
    async *temporalFrames(inputs,settings,submitted) {
      for await (const {frame} of inputs) {
        submitted(frame,{plan:{temporal:{selected:{}}}},{});
        yield {frame,bytes:Buffer.from(String(frame))};
      }
    },
  };
  return async (command,denoise,cache = false,refresh = false,change = -1) => {
    const hashed = [], events = [];
    module.frame = context => {
      hashed.push(0);
      pose(context);
      context.camera.position.x = Number(context.frame === change);
    };
    const values = {denoise,output:join(dir,command === 'still' ? 'out.png' : command+'.mp4'),
      'cache-dir':cache ? dir : undefined,'refresh-cache':refresh};
    await runJob({command,module,values,report:{emit:event => events.push(event)}},{
      observeHash:length => hashed[hashed.length-1] += length,
      workerFactory:() => worker,encodeVideo:()=>{},runtime:()=> 'runtime',
    });
    const rendered = events.filter(e => e.event === 'frame');
    const reused = events.filter(e => e.event === 'reused');
    return {hashed,rendered:rendered.map(e=>e.frame),hits:reused.length,path:rendered[0]?.path};
  };
}

test('no scene hashing for uncached stills, validation or non-resumable temporal output', async () => {
  const run = await harness();
  for (const [command,mode] of [['still','oidn'],['validate','none'],['render','temporal'],['preview','none']]) {
    const {hashed} = await run(command,mode);
    if (command === 'preview') {
      assert.equal(hashed.filter(n=>n>100000).length,1);
      assert.equal((await run(command,mode)).hits,2);
    } else assert.ok(hashed.every(n=>!n),String(hashed));
  }
});

test('cache write, hit, refresh and invalidation hash at most one static base per pass', async () => {
  for (const [command,mode,count] of [['still','none',1],['render','oidn',4],['render','temporal',4]]) {
    const run = await harness();
    const check = async (hits,refresh=false,change=-1) => {
      const result = await run(command,mode,true,refresh,change);
      assert.equal(result.hits,hits);
      assert.equal(result.rendered.length,count-hits);
      const passes = mode === 'temporal' && change >= 0 && !hits ? 2 : 1;
      assert.equal(result.hashed.filter(n=>n>100000).length,passes,String(result.hashed));
      return result;
    };
    await check(0);
    await check(count);
    const {path} = await check(0,true);
    if (command === 'render') {
      await writeFile(path,'bad bytes');
      await check(mode === 'temporal' ? 0 : 3);
      await rm(path);
      await check(mode === 'temporal' ? 0 : 3);
    }
    await check(mode === 'temporal' ? 0 : count-1,false,count-1);
    await check(count,false,count-1);
  }
});

test('strict resume rejects a changed pose even with an unchanged manifest', async () => {
  const run = await harness();
  await run('render','none');
  assert.equal((await run('render','none')).hits,4);
  await assert.rejects(run('render','none',false,false,2),/Frame 2 changed/);
});

test('asset identities are captured at load time only when requested', async () => {
  const module = animation(1);
  const setup = module.setup;
  const path = join(root,'asset.bin');
  module.setup = async context => {
    const bytes = await context.load.bytes('./asset.bin');
    bytes.fill(0);
    return setup(context);
  };
  const assets = async (content,trackAssets) => {
    await writeFile(path,content);
    const shot = await prepare(module,pathToFileURL(path),{},module.output,{},{trackAssets});
    try { return shot.assets; } finally { shot.dispose(); }
  };
  assert.deepEqual(await assets('one',false),[]);
  assert.notDeepEqual(await assets('one',true),await assets('two',true));
});

function mixedShot(backgroundTriangles, triangles, instances) {
  let mesh, batch, geometry, makeGeometry;
  return {
    async setup({mutracer:m}) {
      const attr = (array, size) => new m.GeometryAttribute(array,size);
      makeGeometry = count => new m.Geometry({
        position:attr(new Float32Array(count*9),3),
        normal:attr(new Float32Array(count*9),3),
      });
      const material = new m.OpenPBRMaterial();
      const background = new m.Mesh(makeGeometry(backgroundTriangles),material);
      geometry = makeGeometry(triangles);
      mesh = new m.Mesh(geometry,material);
      batch = new m.InstancedMesh(geometry,material,{count:instances});
      return {scene:{meshes:[background,mesh,batch],lights:[]},camera:new m.Camera({projection:'perspective'})};
    },
    frame({camera,frame}) {
      if (frame === 1 || frame === 4) {
        mesh.position = [frame,0,0];
        mesh.lookAt([0,frame,1]);
        batch.position = [frame,0,0];
      }
      if (frame === 2 || frame === 4) {
        // The range is a hint. The second changed matrix must also reach the worker.
        batch.transforms[12] = frame;
        batch.transforms[(instances-1)*16+13] = -frame;
        batch.markTransformsUpdated(0,1);
      }
      if (frame === 3 || frame === 4) {
        geometry.position.array[0] = frame;
        geometry.markVerticesUpdated();
      }
      if (frame === 4) camera.position = [frame,1,3];
      if (frame === 6) {
        geometry.indices.array.set([1,0,2]);
        geometry.markUpdated();
      }
      if (frame === 7 || frame === 8) {
        geometry = makeGeometry(triangles + Number(frame === 8));
        mesh.geometry = batch.geometry = geometry;
      }
      if (frame === 9) {
        geometry.position.array.fill(1);
        geometry.markVerticesUpdated();
      }
    },
  };
}

async function motionCosts(t, background, triangles, instances) {
  let hashed, compared;
  const module = mixedShot(background,triangles,instances);
  const prepareShot = options => prepare(module,undefined,{}, {size:[64,64]}, {},options);
  const shot = await prepareShot({observeHash:n=>hashed+=n,observeCompare:n=>compared+=n});
  // Separate authored state, forced full packets, and independent hash trees.
  const reference = await prepare(mixedShot(background,triangles,instances),undefined,{}, {size:[64,64]}, {});
  t.after(()=>{shot.dispose(); reference.dispose();});
  const costs = [];
  let previous;
  for (const index of [0,1,2,3,4,5,6,7,8,9]) {
    hashed = compared = 0;
    const start = performance.now();
    const scene = await shot.frame(index/24,index);
    const source = scene.source;
    const ms = performance.now()-start;
    const packet = scene.parts.reduce((n,p)=>n+p.byteLength,0);
    const fresh = await reference.frame(index/24,index,true);
    assert.ok(scene.descriptor.equals(fresh.descriptor), 'descriptor '+index);
    assert.equal(source,fresh.source);
    assert.equal(source === previous,index === 5);
    previous = source;
    assert.equal(scene.full,index === 0 || index === 8);
    costs.push({packet,hashed,compared,ms});
  }
  t.diagnostic(JSON.stringify({background,triangles,instances,costs}));
  return costs;
}

test('rigid, instance, deformation, mixed and stopped poses scale with affected data', async t => {
  const small = await motionCosts(t,64,2048,4096);
  const large = await motionCosts(t,200000,2048,4096);
  const dense = await motionCosts(t,64,8192,16384);
  for (const i of [1,2,3,4,5,6,7,9]) {
    assert.equal(large[i].compared,small[i].compared);
    assert.equal(large[i].packet,small[i].packet);
    assert.ok(large[i].hashed < 512*1024);
  }
  assert.equal(large[1].compared,0);
  assert.equal(large[2].compared,4096*16*4);
  assert.equal(large[3].compared,2048*9*4*2);
  assert.equal(large[4].compared,large[2].compared+large[3].compared);
  assert.equal(large[5].compared+large[5].hashed,0);
  assert.equal(large[5].packet,16);
  for (const i of [1,2,3,4,6,7]) assert.ok(large[i].packet < 512);
  for (const i of [2,3,4,6,7]) assert.equal(dense[i].compared,small[i].compared*4);
  // Frame 8 added a triangle to both meshes.
  assert.equal(dense[9].compared,(8192+1)*9*4*2);
  assert.ok(dense[9].packet > small[9].packet*3);
});
