import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile, spawnSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {build} from 'esbuild';
import {Worker} from '../src/worker.mjs';

const file = name => fileURLToPath(new URL(name, import.meta.url));
const assets = file('../skills/mutracer-render/assets/blender/');
const run = promisify(execFile);
const blender = [process.env.BLENDER_BIN, 'blender', '/Applications/Blender.app/Contents/MacOS/Blender']
  .find(path => path && spawnSync(path,['--version']).status === 0);
const native = process.env.MUTRACER_BIN;

async function project(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'mutracer-blender-'));
  t.after(() => rm(cwd, {recursive:true, force:true}));
  await copyFile(join(assets,'scene.mjs'),join(cwd,'scene.mjs'));
  return cwd;
}

test('native shot tracks binary dependencies and replays deformations at absolute times', async t => {
  const cwd = await project(t);
  // Bundle the same TS entry points as the CLI, without opening a worker.
  const runtime = join(cwd,'runtime.mjs');
  await build({stdin:{contents:"export * as mutracer from '../../src/main.ts'; export {loaders} from './load.mjs';",
    resolveDir:file('../src')}, outfile:runtime, bundle:true, platform:'node', format:'esm',
    define:{'import.meta.url':JSON.stringify(new URL('../src/load.mjs', import.meta.url).href)}});
  const {loaders,mutracer} = await import(pathToFileURL(runtime));
  const path = join(cwd, 'exported');
  await mkdir(path);
  const url = pathToFileURL(join(cwd,'scene.mjs'));
  const tri = new Float32Array([0,0,0,1,0,0,0,1,0]);
  await writeFile(join(path,'base.bin'),tri);
  tri[8] = 1;
  await writeFile(join(path,'pose.bin'),tri);
  const transform = [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
  const mesh = {name:'panel', geometry:0, materials:[0], visible:true, transform};
  const data = {version:1, source:{frameStart:3,frameEnd:5}, output:{fps:24},
    world:{filmTransparent:true}, camera:{projection:'perspective', tracks:{fov:[35,40,45]}},
    lights:[{type:'directional',transform,visible:true,intensity:1,tracks:{intensity:[1,2,3]}}],
    materials:[{maps:{},openPbr:{baseMetalness:0}}, {maps:{},openPbr:{baseMetalness:1}}],
    geometries:[{file:'base.bin',attributes:{position:{offset:0,size:3,length:9}}}],
    meshes:[{...mesh,tracks:{deform:[null,'pose.bin',null],visible:[true,true,false],materials:[[0],[1],[0]]}},
      {...mesh,instances:[transform,transform]}]};
  await writeFile(join(path,'blender-scene.json'),JSON.stringify(data));
  const shot = await import(url);
  const deps = new Map();
  const load = loaders(null,url,deps);
  const {scene,camera} = await shot.setup({mutracer,load});
  assert.deepEqual(scene.background,[0,0,0,0]);
  assert.ok(scene.meshes[1] instanceof mutracer.InstancedMesh);
  assert.equal(deps.size,3);
  assert.equal(deps.get(await realpath(join(path,'pose.bin'))),createHash('sha256').update(tri).digest('hex'));
  await assert.rejects(load.bytes('https://example.com/x'),/Only local/);
  for (const index of [1,2,0,1]) {
    shot.frame({scene,t:index/24,frame:0});
    const [a,b] = scene.meshes;
    assert.equal(a.geometry.position.array[8], Number(index===1));
    assert.equal(a.materials[0].baseMetalness, Number(index===1));
    assert.equal(a.visible,index!==2);
    assert.equal(b.geometry.position.array[8],0);
    assert.equal(camera.fov,35+5*index);
    assert.equal(scene.lights[0].intensity,1+index);
  }
});

const fixture = `
import bpy
s=bpy.context.scene
s.render.engine="CYCLES"
s.render.resolution_x=s.render.resolution_y=96
s.render.resolution_percentage=100
s.view_settings.view_transform="Standard"
s.world.node_tree.nodes["Background"].inputs[1].default_value=0
bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.delete()
bpy.ops.object.camera_add(location=(0,0,2))
s.camera=bpy.context.object
bpy.ops.mesh.primitive_plane_add(size=1)
p=bpy.context.object
p.scale.x=-1
p.hide_viewport=True
m=bpy.data.materials.new("Panel")
m.use_nodes=True
p.data.materials.append(m)
t=m.node_tree
n=t.nodes["Principled BSDF"]
n.inputs["Specular IOR Level"].default_value=0
bpy.ops.object.light_add(type="AREA",location=(0,0,3))
l=bpy.context.object.data
l.size=.5
l.energy=3
l.spread=1.04719755
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`;

async function generate(cwd, extra='') {
  await writeFile(join(cwd,'fixture.py'),fixture+extra);
  await run(blender,['-b','--factory-startup','--python-exit-code','1','-P','fixture.py'],{cwd});
}

async function exportScene(cwd, ...options) {
  await run(blender,['-b','panel.blend','--python-exit-code','1','-P',join(assets,'export.py'),
    '--','--out','exported','--world-size','64','--bake-res','64',...options],{cwd});
  const json = async name => JSON.parse(await readFile(join(cwd,'exported',name+'.json')));
  return {data:await json('blender-scene'),report:await json('report')};
}

test('render graph exports procedural, normal and HDR channels and guards deformation size',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
noise=t.nodes.new("ShaderNodeTexNoise")
bump=t.nodes.new("ShaderNodeBump")
t.links.new(noise.outputs[0],bump.inputs["Height"])
t.links.new(bump.outputs[0],n.inputs["Normal"])
t.links.new(noise.outputs[0],n.inputs["Base Color"])
t.links.new(noise.outputs[0],n.inputs["Emission Color"])
n.inputs["Emission Strength"].default_value=8
p.shape_key_add(name="Basis")
k=p.shape_key_add(name="Move")
k.data[0].co.z+=.25
for f in [1,2]:
    k.value=f-1
    k.keyframe_insert("value",frame=f)
    l.energy=f
    l.keyframe_insert("energy",frame=f)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd,'--frames','1-2','--max-deform-mb','0');
    assert.equal(report.stats.deformBytes,0);
    assert.ok(report.warnings.some(w=>w.code==='LARGE_DEFORM_CACHE'));
    assert.deepEqual(data.lights[0].tracks.intensity.map(x=>Math.round(x/data.lights[0].intensity)),[1,2]);
    const {maps,tier} = data.materials[0];
    assert.equal(tier,3);
    assert.ok(maps.map.file.endsWith('.png'));
    for (const key of ['normalMap','emissiveMap']) {
      const bytes = await readFile(join(cwd,'exported',maps[key].file));
      assert.equal(bytes.length,64*64*16);
      if (key==='emissiveMap') assert.ok(bytes.readFloatLE(32*65*16)>1);
    }
  });

test('mirrored 60-degree area-lit panel matches the Cycles linear center within 5%',
  {skip:!blender || !native}, async t => {
    const cwd = await project(t);
    await generate(cwd);
    const {data} = await exportScene(cwd);
    assert.equal(data.meshes.length,1);
    assert.equal(data.geometries[0].indexCount,6);
    await run(blender,['-b','panel.blend','--python-exit-code','1','-P',join(assets,'render_cycles_ref.py'),
      '--','--frame','auto','--spp','32','-o','cycles.png'],{cwd});
    const worker = await Worker.open({quiet:true});
    t.after(()=>worker.close());
    async function center(name) {
      const {bytes,header} = await worker.request('decode',{format:'image'},await readFile(join(cwd,name)));
      assert.equal(header.width,96);
      let sum = 0;
      for (let y=42;y<54;y++) for (let x=42;x<54;x++) {
        const color = bytes[(96*y+x)*4]/255;
        sum += ((color+.055)/1.055)**2.4;
      }
      return sum/144;
    }
    const reference = await center('cycles.png');
    assert.ok(reference>.1);
    for (const tracer of ['hardware','software']) {
      await run(process.execPath,[file('../dist/main.mjs'),'still','scene.mjs','--denoise','none',
        '--spp','32','--tracer',tracer,'-o','actual.png'],{cwd});
      const actual = await center('actual.png');
      assert.ok(Math.abs(actual/reference-1)<=.05, `${tracer}: ${actual} vs ${reference}`);
    }
  });

test('static instances, volume bounds, camera-ray world separation and orthographic framing',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.is_shadow_catcher=True
if hasattr(l,"normalize"):
    l.normalize=False
    l.spread=3.14159265
    l.energy=3.14159265
    l.shape="DISK"
q=p.copy()
s.collection.objects.link(q)
q.location.x=2
s.camera.data.type="ORTHO"
s.camera.data.ortho_scale=4
s.render.resolution_y=48
s.view_settings.view_transform="AgX"
s.view_settings.look="AgX - Medium High Contrast"
s.view_settings.exposure=-1
t=s.world.node_tree
mix=t.nodes.new("ShaderNodeMixShader")
path=t.nodes.new("ShaderNodeLightPath")
camera=t.nodes.new("ShaderNodeBackground")
camera.inputs[0].default_value=(.5,.25,.125,1)
t.links.new(path.outputs["Is Camera Ray"],mix.inputs[0])
t.links.new(t.nodes["Background"].outputs[0],mix.inputs[1])
t.links.new(camera.outputs[0],mix.inputs[2])
t.links.new(mix.outputs[0],t.get_output_node("CYCLES").inputs["Surface"])
bpy.ops.mesh.primitive_cube_add(size=2)
fog=bpy.data.materials.new("fog")
fog.use_nodes=True
t=fog.node_tree
t.nodes.remove(t.nodes["Principled BSDF"])
vol=t.nodes.new("ShaderNodeVolumeScatter")
t.links.new(vol.outputs[0],t.get_output_node("CYCLES").inputs["Volume"])
bpy.context.object.data.materials.append(fog)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data} = await exportScene(cwd);
    assert.equal(data.meshes.length,1);
    assert.equal(data.meshes[0].instances.length,2);
    assert.equal(data.materials[0].openPbr.shadowCatcher,true);
    if (data.lights[0].type==='disk') assert.ok(Math.abs(data.lights[0].intensity-1)<1e-6);
    assert.equal(data.volumes[0].shape,'box');
    assert.deepEqual(data.volumes[0].bounds,{min:[-1,-1,-1],max:[1,1,1]});
    assert.equal(data.camera.projection,'orthographic');
    assert.equal(data.camera.top,1);
    assert.equal(data.camera.right,2);
    assert.equal(data.output.display.agxContrast,1.2);
    assert.equal(data.output.display.toneMappingExposure,.5);
    const pixel = async spec => (await readFile(join(cwd,'exported',spec.file))).readFloatLE(0);
    assert.equal(await pixel(data.world.environment),0);
    assert.ok(Math.abs(await pixel(data.world.background)-.5)<.001);
  });

test('packed sRGB and data images retain their source bytes and encoding without external files',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
from pathlib import Path
for filename,space,socket,fmt in [("color.png","sRGB","Base Color","PNG"),
                                 ("data.jpg","Non-Color","Roughness","JPEG")]:
    img=bpy.data.images.new(filename,16,16,alpha=False)
    img.pixels[:]=[.5,.25,.75,1]*256
    path=Path(filename).resolve()
    img.filepath_raw=str(path)
    img.file_format=fmt
    img.save()
    image=bpy.data.images.load(str(path))
    image.colorspace_settings.name=space
    image.pack()
    path.rename("original-"+filename)
    tex=t.nodes.new("ShaderNodeTexImage")
    tex.image=image
    t.links.new(tex.outputs["Color"],n.inputs[socket])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    assert.ok(!report.warnings.some(w=>w.code==='MISSING_IMAGE_FILE'));
    const {maps} = data.materials[0];
    for (const [slot,filename,encoding] of [['map','color.png','srgb'],['roughnessMap','data.jpg','linear']]) {
      const spec = maps[slot];
      assert.equal(spec.colorSpace,encoding);
      assert.equal(spec.flipY,true);
      assert.deepEqual(await readFile(join(cwd,'exported',spec.file)),await readFile(join(cwd,'original-'+filename)));
    }
  });

test('AO baking ignores the saved edit selection and retains occlusion by nearby objects',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.scale.x=1
ao=t.nodes.new("ShaderNodeAmbientOcclusion")
ao.inputs["Distance"].default_value=.2
t.links.new(ao.outputs["AO"],n.inputs["Emission Color"])
n.inputs["Emission Strength"].default_value=1
bpy.ops.mesh.primitive_cube_add(size=.4, location=(-.25,0,.21))
p.select_set(True)
bpy.ops.object.mode_set(mode="EDIT")
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data} = await exportScene(cwd,'--keep-uv');
    const panel = data.materials.find(mat=>mat.name==='Panel');
    const bytes = await readFile(join(cwd,'exported',panel.maps.emissiveMap.file));
    const sample = x => bytes.readFloatLE((32*64+x)*16);
    assert.ok(sample(16)<.15, 'covered side should be dark');
    assert.ok(sample(48)>.95, 'exposed side should be bright');
  });

test('mixed direct and baked slots retain face assignments and independent image targets',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.data.clear_geometry()
p.data.from_pydata([(x,y,0) for x in range(4) for y in range(2)],[],
                   [(i,i+2,i+3,i+1) for i in (0,2,4)])
for i in (1,2):
    mat=m.copy()
    graph=mat.node_tree
    value=graph.nodes.new("ShaderNodeValue")
    value.outputs[0].default_value=i*2
    graph.links.new(value.outputs[0],graph.nodes["Principled BSDF"].inputs["Emission Strength"])
    p.data.materials.append(mat)
    p.data.polygons[i].material_index=i
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data} = await exportScene(cwd);
    const mesh = data.meshes[0];
    const mats = mesh.materials.map(id=>data.materials[id]);
    assert.deepEqual(mats.map(m=>m.tier),[1,3,3]);
    const geo = data.geometries[mesh.geometry];
    const bytes = await readFile(join(cwd,'exported',geo.file));
    const {indices,materialIndex} = geo.attributes;
    const slots = Array.from({length:indices.length}, (_,i) =>
      bytes.readInt32LE(materialIndex.offset+4*bytes.readUInt32LE(indices.offset+4*i)));
    assert.deepEqual(slots,[0,1,2].flatMap(index=>Array(6).fill(index)));
    for (const index of [1,2]) {
      const pixels = await readFile(join(cwd,'exported',mats[index].maps.emissiveMap.file));
      let peak = 0;
      for (let offset=0;offset<pixels.length;offset+=16) peak = Math.max(peak,pixels.readFloatLE(offset));
      assert.ok(Math.abs(peak-index*2)<.001);
    }
  });

test('baked displacement retains signed heights and values above one', {skip:!blender}, async t => {
  const cwd = await project(t);
  await generate(cwd,`
uv=t.nodes.new("ShaderNodeTexCoord")
sep=t.nodes.new("ShaderNodeSeparateXYZ")
height=t.nodes.new("ShaderNodeMath")
height.operation="MULTIPLY_ADD"
height.inputs[1].default_value=2
height.inputs[2].default_value=-.25
disp=t.nodes.new("ShaderNodeDisplacement")
t.links.new(uv.outputs["UV"],sep.inputs[0])
t.links.new(sep.outputs["X"],height.inputs[0])
t.links.new(height.outputs[0],disp.inputs["Height"])
t.links.new(disp.outputs[0],t.get_output_node("CYCLES").inputs["Displacement"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
  const {data} = await exportScene(cwd,'--keep-uv');
  const map = data.materials[0].maps.displacementMap;
  assert.equal(map.colorSpace,'linear');
  const pixels = await readFile(join(cwd,'exported',map.file));
  assert.equal(pixels.length,64*64*16);
  for (const x of [2,32,60]) {
    const sample = pixels.readFloatLE((32*64+x)*16);
    assert.ok(Math.abs(sample-((x+.5)/32-.25))<.001, `height at ${x} was ${sample}`);
  }
});
