import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);
const binary = fileURLToPath(new URL('../dist/main.mjs',import.meta.url));
const native = process.env.MUTRACER_BIN;
async function validate(file) {
  return run(process.execPath,[binary,'validate',file]);
}

test('native-backed glTF loader decodes the texture and validates a repeatable pose', {skip: !native}, async () => {
  const file = fileURLToPath(new URL('../examples/gltf-animation.js',import.meta.url));
  const {stdout} = await validate(file);
  assert.equal(JSON.parse(stdout).event,'validated');
});

test('a single frame index selects the same work as an inclusive one-frame range', {skip: !native}, async () => {
  const file = fileURLToPath(new URL('../examples/gltf-animation.js',import.meta.url));
  const args = [binary,'validate',file,'--size','64x48','--spp','2','--frames'];
  const single = JSON.parse((await run(process.execPath,[...args,'10'])).stdout);
  const range = JSON.parse((await run(process.execPath,[...args,'10-10'])).stdout);
  assert.equal(single.pixelSamples,64*48*2);
  assert.equal(range.pixelSamples,single.pixelSamples);
});

test('OIDN 3 warmup is included in the estimated tracing cost and can be disabled', {skip: !native}, async () => {
  const file = fileURLToPath(new URL('../examples/gltf-animation.js',import.meta.url));
  for (const spp of [1, 4]) {
    const args = [binary,'validate',file,'--size','64x48','--spp',String(spp),'--denoise','oidn3-temporal','--frames','0'];
    const defaults = JSON.parse((await run(process.execPath,args)).stdout);
    const cold = JSON.parse((await run(process.execPath,[...args,'--warmup-frames','0'])).stdout);
    const custom = JSON.parse((await run(process.execPath,[...args,'--warmup-frames','2'])).stdout);
    assert.equal(defaults.pixelSamples,64*48*9*spp);
    assert.equal(cold.pixelSamples,64*48*spp);
    assert.equal(custom.pixelSamples,64*48*3*spp);
    await assert.rejects(run(process.execPath,[...args,'--warmup-frames','65']), /warmup frames must be an integer/);
  }
});

test('capture rejects malformed and out-of-frame regions', async () => {
  const file = fileURLToPath(new URL('../examples/gltf-animation.js',import.meta.url));
  const args = [binary,'capture',file,'-o',join(tmpdir(),'mutracer-invalid-region'),'--size','64x48','--region'];
  await assert.rejects(run(process.execPath,[...args,'12,6,4']), /Use --region x,y,width,height/);
  await assert.rejects(run(process.execPath,[...args,'60,6,5,4']), /capture region must fit/);
});

test('a shot without a duration renders only stills and checks control assignments', async () => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-node-'));
  try {
    const file = join(dir,'still.mjs');
    await writeFile(file,`
      export const output = {};
      export const controls = {view: {type: 'choice', label: 'View', options: ['A', 'B'], default: 'A'}};
      export function setup({THREE}) { return {scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera()}; }
      export function frame() {}
    `);
    await assert.rejects(run(process.execPath,[binary,'render',file,'-o',join(dir,'x.mp4')]), /duration to render video/);
    await assert.rejects(run(process.execPath,[binary,'still',file,'-o',join(dir,'x.png'),'--t','1']), /Still time/);
    await assert.rejects(run(process.execPath,[binary,'validate',file,'--set','view=C']), /Invalid control assignment: view=C/);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('Three.js volumes render through the worker and conversion warnings remain fatal', {skip: !native}, async () => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-node-'));
  try {
    const file = join(dir,'volume.mjs');
    const shot = (edit = '') => writeFile(file,`
      import {VolumeNodeMaterial} from '${import.meta.resolve('three/webgpu')}';
      import {float} from '${import.meta.resolve('three/tsl')}';
      export const output = {duration:1, size:[64,48], spp:1};
      export function setup({THREE}) {
        const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40);
        camera.position.z = 3;
        scene.add(new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial()));
        const node = float(1);
        const material = new THREE.MeshBasicMaterial();
        material.userData.mutracerVolume = {density:0.2};
        const fog = new THREE.Mesh(new THREE.BoxGeometry(), material);
        fog.name = 'Mist';
        ${edit}
        scene.add(fog);
        return {scene, camera};
      }
      export function frame() {}
    `);
    await shot();
    assert.equal(JSON.parse((await validate(file)).stdout).event,'validated');
    await shot('fog.material = new VolumeNodeMaterial({scatteringNode: () => node}); fog.material.userData.mutracerVolume = {density:0.2};');
    assert.equal(JSON.parse((await validate(file)).stdout).event,'validated');
    for (const [edit, error] of [
      ['fog.material = new VolumeNodeMaterial();', /Mist.*MuTracer: .*mutracerVolume.*THREEVolumeOverride/],
      ['fog.material = [material];', /Mist.*MuTracer: .*multiple materials/],
      ['fog.geometry = new THREE.PlaneGeometry();', /Mist.*MuTracer: .*BoxGeometry/],
      ['fog.geometry = new THREE.SphereGeometry(1, 8, 4, 0, Math.PI);', /Mist.*MuTracer: .*complete SphereGeometry/],
      ['scene.userData.mutracerVolumes = [{density:-1}];', /mutracerVolumes.*density/],
      ['scene.fogNode = node;', /Scene.*MuTracer: .*fogNode/],
    ]) {
      await shot(edit);
      await assert.rejects(validate(file), error);
    }
    const renderFog = async edit => {
      await shot(edit + 'scene.background = new THREE.Color(.5,.6,.7);');
      const output = join(dir, 'fog.png');
      await run(process.execPath, [binary, 'still', file, '-o', output]);
      return readFile(output);
    };
    const mesh = await renderFog('');
    const clear = await renderFog('fog.visible = false;');
    const direct = await renderFog('fog.visible = false; scene.userData.mutracerVolumes = [{density:.2,bounds:{min:[-.5,-.5,-.5],max:[.5,.5,.5]}}];');
    assert.notDeepEqual(direct, clear);
    assert.deepEqual(direct, mesh);
    for (const [name, edit] of [
      ['rotated', 'fog.rotation.y = .5;'],
      ['sphere', 'fog.geometry = new THREE.SphereGeometry();'],
      ['noise', 'material.userData.mutracerVolume = {density:.4, heightFalloff:.2, edgeFade:.25, noise:{size:[1,2,1],warp:.75}};']
    ]) {
      await shot(edit + 'scene.background = new THREE.Color(.5,.6,.7);');
      const output = join(dir, name + '.png');
      await run(process.execPath, [binary, 'still', file, '-o', output]);
      assert.deepEqual((await readFile(output)).subarray(1,4).toString(), 'PNG');
    }
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('unsupported materials report the originating object', {skip: !native}, async () => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-node-'));
  try {
    const file = join(dir,'unsupported.mjs');
    await writeFile(file,`
      export const output={duration:1,size:[64,48],spp:1};
      export function setup({THREE}) {
        const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(30);
        camera.position.z=3;
        const mesh=new THREE.Mesh(new THREE.PlaneGeometry(),new THREE.MeshToonMaterial());
        mesh.name='Toon panel';
        scene.add(mesh);
        return {scene,camera};
      }
      export function frame() {}
    `);
    await assert.rejects(validate(file), error => error.code === 2 && /Toon panel.*MeshToonMaterial/.test(error.stderr));
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('authored frame updates must be deterministic', {skip: !native}, async () => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-node-'));
  try {
    const file = join(dir,'drift.mjs');
    await writeFile(file,`
      export const output={duration:1,size:[64,48],spp:1};
      export function setup({THREE}) {
        const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(30);
        camera.position.z=3;
        scene.add(new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshPhongMaterial()));
        return {scene,camera};
      }
      export function frame({scene}) { scene.children[0].rotation.y += 0.2; }
    `);
    await assert.rejects(validate(file), error => error.code === 2 && /not deterministic/.test(error.stderr));
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('MaterialX can decorate a legacy Three.js material with a named-focus lens', {skip: !native}, async () => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-node-'));
  try {
    const file = join(dir,'materialx.mjs');
    await writeFile(file,`
      export const output = {duration: 1, render: {bounces: 3, directLightCandidates: 'auto'}, display: {toneMapping: 'linear'},
        sampleSequence: 'frame', size: [64, 48], spp: 1};
      export async function setup({THREE, load}) {
        const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40);
        camera.position.set(0, 0, 3);
        const material = new THREE.MeshLambertMaterial();
        material.userData.mutracerMaterialX = await load.materialX({source: \`
          <materialx version="1.39"><floor name="steps" type="float"/>
            <open_pbr_surface name="shader" type="surfaceshader">
              <input name="specular_roughness" type="float" nodename="steps"/>
            </open_pbr_surface>
            <surfacematerial name="material" type="material">
              <input name="surfaceshader" type="surfaceshader" nodename="shader"/>
            </surfacematerial>
          </materialx>\`});
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
        mesh.name = 'Subject';
        scene.add(mesh);
        camera.userData.mutracerLens = {fStop: 2, focusDistance: 'Subject', sensorHeight: 30};
        return {scene, camera};
      }
      export function frame() {}
    `);
    assert.equal(JSON.parse((await validate(file)).stdout).directLightCandidates, 'auto');
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('MaterialX distinguishes located validation errors from file failures', {skip: !native}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mutracer-node-'));
  try {
    const file = join(dir, 'shot.mjs');
    const path = join(dir, 'surface.mtlx');
    await writeFile(file, `
      export const output = {duration: 1};
      export async function setup({load}) { await load.materialX('./surface.mtlx'); }
      export function frame() {}
    `);
    await assert.rejects(validate(file), error => error.code === 3 && /surface.mtlx/.test(error.stderr));
    await writeFile(path, Buffer.from([0xff]));
    await assert.rejects(validate(file), error => error.code === 3 && /Expected UTF-8/.test(error.stderr));
    const xml = (shader, nodes, inputs) => `<materialx>
  ${nodes}
  <${shader} name="shader" type="surfaceshader">${inputs}</${shader}>
  <surfacematerial name="material" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="shader"/>
  </surfacematerial>
</materialx>`;
    await writeFile(path, xml('unsupported_shader', '', ''));
    await assert.rejects(validate(file), error => error.code === 2 &&
      /surface.mtlx:3:3: shader.*Unsupported MaterialX surface unsupported_shader/.test(error.stderr) &&
      /open_pbr_surface/.test(error.stderr));
    await writeFile(path, xml('open_pbr_surface', '<future_node name="mystery" type="float"/>',
      '<input name="specular_roughness" type="float" nodename="mystery"/>'));
    await assert.rejects(validate(file), error => error.code === 2 &&
      /surface.mtlx:2:3: mystery.*Unsupported MaterialX category future_node/.test(error.stderr));
    await writeFile(path, xml('open_pbr_surface', '',
      '<input name="future_input" type="float" value="1"/>'));
    await assert.rejects(validate(file), error => error.code === 2 &&
      /surface.mtlx:3:\d+: shader\/future_input.*Unsupported OpenPBR graph input futureInput/.test(error.stderr));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

for (const [auto, tracking] of [[false, true], [true, true], [false, undefined]]) test(`temporal retry publishes each frame once (autoExposure=${auto}, tracking=${tracking ?? 'auto'})`, {
  skip: !native || process.platform === 'win32',
  timeout: 120_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mutracer-temporal-retry-'));
  try {
    const file = join(dir, 'shot.mjs');
    await writeFile(file, `
      import {readFileSync} from 'node:fs';
      export const output = {size:[32,24],fps:10,duration:5.4,spp:2,denoise:'temporal',
        display:{${auto ? 'autoExposure:{},' : ''}toneMappingExposure:{keys:[[0,1],[5,2]]}},
        sampleSequence:'frame',temporal:{reflectionMotion:${tracking},${auto ? 'motionBlur:{shutterAngle:120},' : ''}cuts:[16,{time:3.6}]}};
      let retry = false;
      export function setup({THREE}) {
        const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40);
        camera.position.z = 3;
        scene.background = new THREE.Color(0.5,0.6,0.7);
        scene.add(new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial()));
        return {scene,camera};
      }
      export function frame({scene,camera,t,frame}) {
        if (retry) {
          console.warn('Temporal replay input ' + frame);
          retry = false;
        } else if (process.env.MT_TEST_PID && frame === 49) {
          const pid = Number(readFileSync(process.env.MT_TEST_PID,'utf8'));
          delete process.env.MT_TEST_PID;
          process.kill(pid, 'SIGKILL');
          retry = true;
        }
        camera.position.x = 0.1*Math.sin(t);
        // Auto tracking must revisit the initial smooth pose on retry.
        scene.children[0].material.roughness = frame === 0 ? 0.01 : 0.8;
        scene.children[0].rotation.y = t;
      }
    `);
    const render = (name, env) => run(process.execPath, [binary,'render',file,'-o',join(dir,name+'.mp4')], {env});
    await render('reference', {...process.env, MT_TEST_PID:undefined});
    const wrapper = join(dir, 'worker');
    await writeFile(wrapper, '#!/bin/sh\nif [ "$1" = serve ] && [ -n "$MT_TEST_PID" ]; then echo $$ > "$MT_TEST_PID"; fi\nexec "$MT_TEST_NATIVE" "$@"\n', {mode:0o755});
    const pid = join(dir,'pid');
    const replay = render('replay', {...process.env, MUTRACER_BIN:wrapper, MT_TEST_NATIVE:native, MT_TEST_PID:pid});
    const {stdout,stderr} = await replay;
    const events = stdout.trim().split('\n').map(line => JSON.parse(line));
    const plan = events.find(e => e.event === 'temporal');
    assert.equal(plan.latency, 23);
    assert.equal(plan.temporal.selected.stabilizationRadius, 4);
    assert.deepEqual(plan.temporal.selected.motionBlur, auto ? {shutterAngle:120} : undefined);
    const retries = events.filter(e => e.event === 'retry');
    assert.equal(retries.length,1);
    const next = retries[0].frame;
    // Prefetch and pending encoders may leave up to three additional frames
    // unpublished when the worker is killed. Rebuild from the first missing output.
    assert.ok(next >= 23 && next <= 26);
    assert.equal(events.slice(0,events.indexOf(retries[0])).filter(e=>e.event==='frame').length,next);
    const replayStart = auto || tracking === undefined ? 0 : next - plan.latency - 1;
    assert.match(stderr,new RegExp('Temporal replay input '+replayStart+'(?:\\n|$)'));
    const published = events.filter(e => e.event === 'frame').map(e => e.frame);
    assert.deepEqual(published, Array.from({length:54}, (_,i) => i));
    for (const i of published) {
      const name = 'frame_'+String(i).padStart(6,'0')+'.png';
      assert.deepEqual(await readFile(join(dir,'replay.mp4.frames',name)),
        await readFile(join(dir,'reference.mp4.frames',name)));
    }
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('every CLI frame gets fresh numeric control defaults without running behavior', {skip: !native}, async () => {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-controls-'));
  try {
    const file = join(dir,'controls.mjs');
    const shot = view => writeFile(file,`
      export const output = {duration:1, size:[64,48], spp:1};
      export const controls = {
        lamp: {type:'toggle', label:'Lamp', default:false},
        dim: {type:'number', label:'Dim', min:0, max:1, default:0.4},
        view: {type:'choice', label:'View', options:['A','B'], default:'${view}', camera:true}
      };
      export function setup({THREE}) {
        const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40);
        camera.position.z = 3;
        scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
        return {scene, camera};
      }
      export function behavior() { throw Error('Unexpected behavior'); }
      export function frame({state}) {
        if (state.lamp !== 0 || state.dim !== 0.4 || state.view !== 1) throw Error('Wrong defaults');
        state.lamp = 1;
      }
    `);
    await shot('B');
    assert.equal(JSON.parse((await validate(file)).stdout).event,'validated');
    await shot('C');
    await assert.rejects(validate(file), /Invalid sketch control: view/);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});
