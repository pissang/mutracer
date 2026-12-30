import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile, spawnSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from 'node:fs/promises';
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

async function runtimeFor(cwd) {
  // Bundle the same TS entry points as the CLI, without opening a worker.
  const runtime = join(cwd,'runtime.mjs');
  await build({stdin:{contents:`export * as mutracer from '../../src/main.ts';
    export {loaders} from './load.mjs';
    export {normalizeGraph} from '../../src/renderer/materialGraph/normalize.ts';
    export {evaluateGraph} from '../../src/renderer/materialGraph/evaluate.ts';`,
    resolveDir:file('../src')}, outfile:runtime, bundle:true, platform:'node', format:'esm',
    define:{'import.meta.url':JSON.stringify(new URL('../src/load.mjs', import.meta.url).href)}});
  return import(pathToFileURL(runtime));
}

test('native shot tracks binary dependencies and replays deformations at absolute times', async t => {
  const cwd = await project(t);
  const {loaders,mutracer} = await runtimeFor(cwd);
  const path = join(cwd, 'exported');
  await mkdir(path);
  const url = pathToFileURL(join(cwd,'scene.mjs'));
  await writeFile(join(path,'surface.mtlx'),`<materialx version="1.39">
    <texcoord name="uv" type="vector2" />
    <extract name="x" type="float"><input name="in" type="vector2" nodename="uv" /></extract>
    <open_pbr_surface name="p" type="surfaceshader">
      <input name="base_metalness" type="float" value="1" />
      <input name="specular_roughness" type="float" nodename="x" />
    </open_pbr_surface>
    <surfacematerial name="m" type="material">
      <input name="surfaceshader" type="surfaceshader" nodename="p" />
    </surfacematerial>
  </materialx>`);
  const tri = new Float32Array([0,0,0,1,0,0,0,1,0]);
  await writeFile(join(path,'base.bin'),tri);
  tri[8] = 1;
  await writeFile(join(path,'pose.bin'),tri);
  const transform = [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
  const mesh = {name:'panel', geometry:0, materials:[0], visible:true, transform};
  const data = {version:1, source:{frameStart:3,frameEnd:5}, output:{fps:24},
    world:{filmTransparent:true}, camera:{projection:'perspective', tracks:{fov:[35,40,45]}},
    lights:[{type:'directional',transform,visible:true,intensity:1,tracks:{intensity:[1,2,3]}}],
    materials:[{maps:{},openPbr:{baseMetalness:0}}, {maps:{},mtlx:'surface.mtlx',
      openPbr:{baseMetalness:0,shadowCatcher:true,bevelSize:.02}}],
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
  assert.equal(deps.size,4);
  assert.ok(deps.has(await realpath(join(path,'surface.mtlx'))));
  assert.equal(deps.get(await realpath(join(path,'pose.bin'))),createHash('sha256').update(tri).digest('hex'));
  await assert.rejects(load.bytes('https://example.com/x'),/Only local/);
  for (const index of [1,2,0,1]) {
    shot.frame({scene,t:index/24,frame:0});
    const [a,b] = scene.meshes;
    assert.equal(a.geometry.position.array[8], Number(index===1));
    assert.equal(a.materials[0].baseMetalness, Number(index===1));
    if (index===1) {
      assert.ok(a.materials[0].graph.terminal.specularRoughness);
      assert.equal(a.materials[0].shadowCatcher,true);
      assert.equal(a.materials[0].bevelSize,.02);
    }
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
  const state = 'from bpy import context as c; print("Selection",c.mode,c.object,sorted(o.name for o in c.selected_objects))';
  const {stdout} = await run(blender,['-b','--disable-autoexec','panel.blend','--python-exit-code','1',
    '--python-expr',state,'-P',join(assets,'export.py'),'--python-expr',state,
    '--','--out','exported','--world-size','64','--bake-res','64',...options],{cwd});
  const selection = stdout.match(/^Selection .*/gm);
  assert.equal(selection?.length,2);
  assert.equal(selection[0],selection[1]);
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

async function compareCycles(t, cwd, points=[[48,48]]) {
  await run(blender,['-b','--disable-autoexec','panel.blend','--python-exit-code','1','-P',join(assets,'render_cycles_ref.py'),
    '--','--frame','auto','--spp','32','-o','cycles.png'],{cwd});
  const worker = await Worker.open({quiet:true});
  t.after(()=>worker.close());
  async function samples(name) {
    const {bytes,header} = await worker.request('decode',{format:'image'},await readFile(join(cwd,name)));
    assert.equal(header.width,96);
    const linear = c => c<=.04045 ? c/12.92 : ((c+.055)/1.055)**2.4;
    return points.map(([cx,cy]) => {
      let sum = 0;
      for (let y=cy-6;y<cy+6;y++) for (let x=cx-6;x<cx+6;x++) {
        const i = (96*y+x)*4;
        sum += .2126*linear(bytes[i]/255)+.7152*linear(bytes[i+1]/255)+.0722*linear(bytes[i+2]/255);
      }
      return sum/144;
    });
  }
  const reference = await samples('cycles.png');
  assert.ok(reference.every(v=>v>.05));
  if (points.length>1) assert.equal(new Set(reference.map(v=>v.toFixed(1))).size,points.length);
  for (const tracer of ['hardware','software']) {
    await run(process.execPath,[file('../dist/main.mjs'),'still','scene.mjs','--denoise','none',
      '--spp','32','--tracer',tracer,'-o','actual.png'],{cwd});
    const actual = await samples('actual.png');
    t.diagnostic(JSON.stringify({tracer,reference,actual}));
    actual.forEach((value,i)=>assert.ok(Math.abs(value/reference[i]-1)<=.05,
      `${tracer} at ${points[i]}: ${value} vs ${reference[i]}`));
  }
}

test('mirrored 60-degree area-lit panel matches the Cycles linear center within 5%',
  {skip:!blender || !native}, async t => {
    const cwd = await project(t);
    await generate(cwd);
    const {data} = await exportScene(cwd);
    assert.equal(data.meshes.length,1);
    assert.equal(data.geometries[0].indexCount,6);
    await compareCycles(t,cwd);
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
l.type="SUN"
l.energy=3.14159265
for filename,space,socket,fmt in [("color.png","sRGB","Base Color","PNG"),
                                 ("tint.jpg","sRGB","Specular Tint","JPEG"),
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
    image.filepath="//no-extension"
    path.rename("original-"+filename)
    tex=t.nodes.new("ShaderNodeTexImage")
    tex.image=image
    t.links.new(tex.outputs["Color"],n.inputs[socket])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    assert.ok(!report.warnings.some(w=>w.code==='MISSING_IMAGE_FILE'));
    const {maps} = data.materials[0];
    for (const [slot,filename,encoding] of [
      ['map','color.png','srgb'],['specularColorMap','tint.jpg','srgb'],['roughnessMap','data.jpg','linear'],
    ]) {
      const spec = maps[slot];
      assert.equal(spec.colorSpace,encoding);
      assert.equal(spec.flipY,true);
      assert.match(spec.file,/\.(png|jpg)$/);
      assert.deepEqual(await readFile(join(cwd,'exported',spec.file)),await readFile(join(cwd,'original-'+filename)));
    }
    if (native) await compareCycles(t,cwd);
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
    const {data} = await exportScene(cwd,'--mtlx-mode','off');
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

test('MaterialX keeps rotated UVs, packed ORM channels and Mix Color aligned with Cycles',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
from pathlib import Path
l.type="SUN"
l.energy=3.14159265
img=bpy.data.images.new("ORM",32,32,alpha=False,is_data=True)
img.pixels[:]=[v for y in range(32) for x in range(32)
              for v in (.1+.2*(x>=16)+.5*(y>=16), .25+.5*(x>=16), 0, 1)]
img.filepath_raw=str(Path("orm.png").resolve())
img.file_format="PNG"
img.save()
tex=t.nodes.new("ShaderNodeTexImage")
tex.image=bpy.data.images.load(img.filepath_raw)
tex.image.colorspace_settings.name="Non-Color"
tex.image.pack()
uv=t.nodes.new("ShaderNodeTexCoord")
mapping=t.nodes.new("ShaderNodeMapping")
mapping.inputs["Location"].default_value=(1,0,0)
mapping.inputs["Rotation"].default_value[2]=1.570796327
sep=t.nodes.new("ShaderNodeSeparateColor")
remap=t.nodes.new("ShaderNodeMapRange")
remap.inputs[3].default_value=.08
mix=t.nodes.new("ShaderNodeMix")
mix.data_type="RGBA"
mix.inputs[0].default_value=.2
mix.inputs[7].default_value=(.3,.25,.1,1)
t.links.new(uv.outputs["UV"],mapping.inputs[0])
t.links.new(mapping.outputs[0],tex.inputs[0])
t.links.new(tex.outputs["Color"],sep.inputs[0])
t.links.new(sep.outputs[0],remap.inputs[0])
t.links.new(remap.outputs[0],mix.inputs[6])
t.links.new(mix.outputs[2],n.inputs["Base Color"])
t.links.new(sep.outputs[1],n.inputs["Roughness"])
t.links.new(sep.outputs[2],n.inputs["Metallic"])
t.links.new(tex.outputs["Alpha"],n.inputs["Alpha"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    const item = data.materials[0];
    assert.equal(item.tier,2,JSON.stringify(report.warnings));
    assert.equal(report.stats.tier2Count,1);
    assert.match(item.mtlx,/^mtlx\/[a-f0-9]{64}\.mtlx$/);
    assert.equal(data.geometries[0].attributes.uv1,undefined);
    const {loaders,mutracer} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const worker = native ? await Worker.open({quiet:true}) : {
      request:async () => ({header:{width:1,height:1},bytes:Buffer.alloc(4)})};
    if (native) t.after(()=>worker.close());
    const deps = new Map();
    const load = loaders(worker,url,deps);
    const parsed = await load.materialX(new URL('exported/'+item.mtlx,url));
    assert.deepEqual(parsed.warnings,[]);
    assert.equal(parsed.images.size,1);
    const {scene} = await (await import(url)).setup({mutracer,load});
    const material = scene.meshes[0].materials[0];
    assert.ok(material.graph.terminal.opacity);
    assert.equal(material.alphaMode,'blend');
    assert.equal(material.doubleSided,true);
    assert.equal(material.specularWeight,0);
    if (native) await compareCycles(t,cwd,[[32,32],[64,32],[32,64],[64,64]]);
    for (const flags of [['--mtlx-mode','off'],['--force-bake-materials','Panel']]) {
      const baked = await exportScene(cwd,...flags);
      assert.equal(baked.data.materials[0].tier,3);
      assert.equal(baked.report.stats.tier2Count,0);
    }
  });

// The exporter plans only slots referenced by evaluated faces.
const useAllSlots = `
count=len(p.data.materials)
p.data.clear_geometry()
p.data.from_pydata([(x,y,0) for x in range(count+1) for y in range(2)],[],
                   [(i,i+2,i+3,i+1) for i in range(0,2*count,2)])
p.data.uv_layers.new()
for i,face in enumerate(p.data.polygons):
    face.material_index=i
`;

const python = ['python3','python'].find(cmd => spawnSync(cmd,['-V']).status===0);

test('Noise Factor graphs match Cycles samples without Blender or a GPU', {skip:!python}, async t => {
  const cwd = await project(t);
  const {loaders,normalizeGraph,evaluateGraph} = await runtimeFor(cwd);
  const load = loaders(null,pathToFileURL(join(cwd,'scene.mjs')),new Map());
  const {stdout} = await run(python,['-B','-c',`
import sys, json, xml.etree.ElementTree as ET
from types import SimpleNamespace as Record
sys.path.insert(0,sys.argv[1])
sys.modules["surfaces"]=Record()  # The socket graph needs no bpy image or material services.
from mtlx import Graph
class Inputs(dict):
    def __iter__(self):
        return iter(self.values())
link=Record(from_node=Record(type="NEW_GEOMETRY",mute=False),from_socket=Record(name="Position"),
            is_muted=False,is_valid=True)
def document(detail,roughness,scale,lacunarity,normalize):
    sockets=Inputs(Vector=Record(is_linked=True,links=[link]))
    for k,v in zip(("Scale","Detail","Roughness","Lacunarity","Distortion"),
                   (scale,detail,roughness,lacunarity,0)):
        sockets[k]=Record(is_linked=False,default_value=v)
    node=Record(inputs=sockets,noise_dimensions="3D",noise_type="FBM",normalize=normalize,type="TEX_NOISE")
    graph=Graph(Record(scale=.25),12)
    factor=graph.translate(node,Record(type="VALUE",identifier="Fac"))
    return ET.tostring(graph.surface({"specular_roughness":factor},{}),encoding="unicode")
print(json.dumps([document(2,.56,1,2,True),document(3,.69,1,2,True),
                  document(2.5,.56,-1.1,1.75,True),document(2.5,.56,-1.1,1.75,False),
                  document(3,1,1,2,True)]))
`,assets],{cwd});
  // Cycles EMIT at this Blender XYZ point, with the exported Y-up scene in metres.
  const [x,y,z] = [3.316688060760498,11.795034408569336,-9.67849349975586];
  const expected = [.59449810,.57534295,.51148331,.04296140,.56222713];
  for (const [i,source] of JSON.parse(stdout).entries()) {
    const {graph,warnings} = await load.materialX({source});
    assert.deepEqual(warnings,[]);
    const values = evaluateGraph(normalizeGraph(graph),{position:[x/4,z/4,-y/4],objectPosition:[0,0,0]});
    assert.ok(Math.abs(values.specularRoughness[0]-expected[i])<1e-5,JSON.stringify(values));
  }
});

const worldNoise = `
s.unit_settings.scale_length=.25
p.hide_viewport=False
tex=t.nodes.new("ShaderNodeTexNoise")
tex.inputs["Scale"].default_value=3
tex.inputs["Detail"].default_value=2.5
tex.inputs["Roughness"].default_value=.56
geo=t.nodes.new("ShaderNodeNewGeometry")
t.links.new(geo.outputs["Position"],tex.inputs["Vector"])
ramp=t.nodes.new("ShaderNodeValToRGB")
ramp.color_ramp.elements[0].color=(.1,.23,.35,1)
ramp.color_ramp.elements[1].color=(.8,.64,.1,1)
t.links.new(tex.outputs[0],ramp.inputs[0])
t.links.new(ramp.outputs[0],n.inputs["Base Color"])
`;

test('world Noise survives shared transforms and matches Cycles with non-unit scale',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,worldNoise+`
l.type="SUN"
l.energy=3.14159265
p.location=(.08,-.04,.12)
p.rotation_euler.z=.25
copy=p.copy()
copy.location.x=2
s.collection.objects.link(copy)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    assert.equal(report.stats.bakedChannels,0);
    assert.equal(report.stats.instanceCount,2);
    assert.equal(data.materials[0].tier,2,JSON.stringify(report.warnings));
    const {loaders} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const parsed = await loaders(null,url,new Map()).materialX(new URL('exported/'+data.materials[0].mtlx,url));
    assert.deepEqual(parsed.warnings,[]);
    assert.deepEqual(parsed.graph.nodes.filter(n=>n.category==='fractal3d').map(n=>n.inputs.octaves.value).sort(),[3,4]);
    if (native) await compareCycles(t,cwd);
    await generate(cwd,worldNoise+`
copy=p.copy()
copy.location.x=100000
s.collection.objects.link(copy)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const far = await exportScene(cwd);
    assert.ok(far.data.materials.every(m=>m.maps.map && !m.mtlx));
    assert.ok(far.report.warnings.some(w=>w.message.includes('Noise coordinate range')));
  });

test('a shared Mix Shader color keeps its Noise ramp while Cycles bakes Bump',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,worldNoise+`
bump=t.nodes.new("ShaderNodeBump")
t.links.new(tex.outputs[0],bump.inputs["Height"])
t.links.new(bump.outputs[0],n.inputs["Normal"])
leaf=t.nodes.new("ShaderNodeBsdfTranslucent")
t.links.new(ramp.outputs[0],leaf.inputs["Color"])
mix=t.nodes.new("ShaderNodeMixShader")
t.links.new(n.outputs[0],mix.inputs[1])
t.links.new(leaf.outputs[0],mix.inputs[2])
t.links.new(mix.outputs[0],t.nodes["Material Output"].inputs["Surface"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    const item = data.materials[0];
    assert.equal(item.tier,3);
    assert.deepEqual(Object.keys(item.maps),['normalMap']);
    assert.equal(report.stats.bakedChannels,1);
    assert.ok(report.warnings.some(w=>w.code==='MIX_APPROXIMATION'));
    const {loaders,mutracer} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const {scene} = await (await import(url)).setup({mutracer,load:loaders(null,url,new Map())});
    const mat = scene.meshes[0].materials[0];
    assert.ok(mat.graph.terminal.baseColor && mat.normalMap);
    for (const flags of [['--mtlx-mode','off'],['--force-bake-materials','Panel'],['--bake-mode','always']]) {
      const baked = await exportScene(cwd,'--no-cache',...flags);
      assert.equal(baked.data.materials[0].mtlx,undefined);
      assert.equal(baked.report.stats.bakedChannels,2);
      assert.equal(baked.report.stats.bakeBytes-report.stats.bakeBytes,64*64*4);
    }
  });

test('preview evaluates nested Bump on the base and coat with procedural color per hit',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    const setup = worldNoise+`
tex.inputs["Distortion"].default_value=.2
ramp.color_ramp.interpolation="EASE"
for x in (.2,.3,.4,.7): ramp.color_ramp.elements.new(x)
split=t.nodes.new("ShaderNodeSeparateXYZ")
t.links.new(geo.outputs["Position"],split.inputs[0])
group=bpy.data.node_groups.new("Bump layer","ShaderNodeTree")
group.interface.new_socket(name="H",in_out="INPUT",socket_type="NodeSocketFloat")
group.interface.new_socket(name="Amount",in_out="INPUT",socket_type="NodeSocketFloat")
group.interface.new_socket(name="Result",in_out="OUTPUT",socket_type="NodeSocketFloat")
a=group.nodes.new("NodeGroupInput")
b=group.nodes.new("NodeGroupOutput")
mul=group.nodes.new("ShaderNodeMath")
mul.operation="MULTIPLY"
group.links.new(a.outputs[0],mul.inputs[0])
group.links.new(a.outputs[1],mul.inputs[1])
group.links.new(mul.outputs[0],b.inputs[0])
prev=None
for i in range(2):
    instance=t.nodes.new("ShaderNodeGroup")
    instance.node_tree=group
    instance.inputs[1].default_value=i+1
    t.links.new(split.outputs[i],instance.inputs[0])
    bump=t.nodes.new("ShaderNodeBump")
    bump.inputs["Distance"].default_value=.2
    bump.inputs["Strength"].default_value=.5
    bump.invert=i==1
    t.links.new(instance.outputs[0],bump.inputs["Height"])
    if prev: t.links.new(prev,bump.inputs["Normal"])
    prev=bump.outputs[0]
t.links.new(prev,n.inputs["Normal"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`;
    const {loaders,normalizeGraph,evaluateGraph} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const load = loaders(null,url,new Map());
    for (const coat of [false,true]) {
      await generate(cwd,setup+(coat?`
n.inputs["Coat Weight"].default_value=.5
t.links.new(prev,n.inputs["Coat Normal"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`:''));
      const {data,report} = await exportScene(cwd,'--bake-preview');
      const item = data.materials[0];
      assert.equal(report.stats.bakedChannels,0);
      assert.equal(report.stats.bakePasses,0);
      assert.deepEqual(Object.keys(item.maps),[]);
      assert.ok(report.warnings.some(w=>w.code==='PREVIEW_MATERIAL'));
      const {graph} = await load.materialX(new URL('exported/'+item.mtlx,url));
      const sample = x=>evaluateGraph(normalizeGraph(graph),{position:[x,0,0],normal:[0,1,0]});
      const {normal,coatNormal,baseColor} = sample(.012);
      assert.deepEqual(coatNormal,coat?normal:undefined);
      assert.ok(Math.abs(normal[0]/normal[1]+.1)<.001);
      assert.ok(Math.abs(normal[2]/normal[1]+.2)<.003);
      assert.notDeepEqual(sample(.052).baseColor,baseColor);
    }
  });

test('preview keeps image coordinates distinct between instances of one node group',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
from pathlib import Path
img=bpy.data.images.new("Pattern",4,4)
img.filepath_raw=str(Path("pattern.png").resolve())
img.file_format="PNG"
img.save()
group=bpy.data.node_groups.new("Sample","ShaderNodeTree")
group.interface.new_socket(name="UV",in_out="INPUT",socket_type="NodeSocketVector")
group.interface.new_socket(name="Color",in_out="OUTPUT",socket_type="NodeSocketColor")
a=group.nodes.new("NodeGroupInput")
b=group.nodes.new("NodeGroupOutput")
tex=group.nodes.new("ShaderNodeTexImage")
tex.image=bpy.data.images.load(img.filepath_raw)
group.links.new(a.outputs[0],tex.inputs[0])
group.links.new(tex.outputs[0],b.inputs[0])
mix=t.nodes.new("ShaderNodeMixRGB")
mix.inputs[0].default_value=.5
for i,x in enumerate((.25,.75)):
    instance=t.nodes.new("ShaderNodeGroup")
    instance.node_tree=group
    instance.inputs[0].default_value=(x,.5,0)
    t.links.new(instance.outputs[0],mix.inputs[i+1])
t.links.new(mix.outputs[0],n.inputs["Base Color"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd,'--bake-preview');
    assert.equal(report.stats.bakePasses,0);
    const {loaders,normalizeGraph,evaluateGraph} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const loader = loaders({request:async () => ({header:{width:1,height:1},bytes:Buffer.alloc(4)})},url,new Map());
    const {graph} = await loader.materialX(new URL('exported/'+data.materials[0].mtlx,url));
    const {baseColor} = evaluateGraph(normalizeGraph(graph),{sample:(_,uv)=>[uv[0],0,0,1]});
    assert.equal(baseColor[0],.5);
  });

test('preview preserves the island and attribute inputs of a shared translucent color and a bump',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.data.uv_layers.remove(p.data.uv_layers.active)
layer=p.data.attributes.new("pattern","FLOAT_VECTOR","POINT")
for i,v in enumerate(p.data.vertices):
    layer.data[i].vector=(v.co.x,v.co.y,.25)
a=t.nodes.new("ShaderNodeAttribute")
a.attribute_name=layer.name
geo=t.nodes.new("ShaderNodeNewGeometry")
mix=t.nodes.new("ShaderNodeMixRGB")
t.links.new(geo.outputs["Random Per Island"],mix.inputs[0])
t.links.new(a.outputs["Vector"],mix.inputs[1])
t.links.new(mix.outputs[0],n.inputs["Base Color"])
split=t.nodes.new("ShaderNodeSeparateXYZ")
t.links.new(a.outputs["Vector"],split.inputs[0])
bump=t.nodes.new("ShaderNodeBump")
bump.inputs["Distance"].default_value=.2
t.links.new(split.outputs[0],bump.inputs["Height"])
t.links.new(bump.outputs[0],n.inputs["Normal"])
leaf=t.nodes.new("ShaderNodeBsdfTranslucent")
t.links.new(mix.outputs[0],leaf.inputs["Color"])
bsdf=t.nodes.new("ShaderNodeMixShader")
t.links.new(n.outputs[0],bsdf.inputs[1])
t.links.new(leaf.outputs[0],bsdf.inputs[2])
t.links.new(bsdf.outputs[0],t.nodes["Material Output"].inputs["Surface"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {report} = await exportScene(cwd,'--bake-preview');
    assert.equal(report.stats.bakeBytes,0);
    assert.equal(report.stats.bakePasses,0);
    const {mutracer,loaders,normalizeGraph,evaluateGraph} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const {scene} = await (await import(url)).setup({mutracer,load:loaders(null,url,new Map())});
    const {materials,geometry} = scene.meshes[0];
    const uv1 = geometry.uv1.array;
    assert.ok(uv1[0]>0 && uv1[0]<1);
    for (let i=0;i<uv1.length;i+=2) {
      assert.equal(uv1[i],uv1[0]);
      assert.equal(uv1[i+1],.25);
    }
    const evalAt = u=>evaluateGraph(normalizeGraph(materials[0].graph),{
      uv:[u,0],uv1:[uv1[0],.25],normal:[0,0,1],tangent:[1,0,0],bitangent:[0,1,0]
    });
    assert.ok(Math.abs(evalAt(.4).normal[0]+.09854)<.001);
    assert.ok(Math.abs(evalAt(.4).baseColor[0]-evalAt(.2).baseColor[0]-.2*(1-uv1[0]))<1e-5);
    for (const flags of [['--mtlx-mode','off'],['--force-bake-materials','Panel'],['--bake-mode','always']]) {
      const baked = await exportScene(cwd,'--bake-preview',...flags);
      assert.equal(baked.report.stats.bakedChannels,2);
      assert.equal(baked.data.materials[0].mtlx,undefined);
    }
  });

test('preview evaluates brick, Voronoi and constant mixed emission without flattening the surface',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
geo=t.nodes.new("ShaderNodeNewGeometry")
brick=t.nodes.new("ShaderNodeTexBrick")
brick.inputs["Scale"].default_value=1
brick.inputs["Mortar Size"].default_value=.02
brick.inputs["Mortar Smooth"].default_value=.2
brick.inputs["Brick Width"].default_value=.5
brick.inputs["Row Height"].default_value=.3
brick.inputs["Mortar"].default_value=(0,0,0,1)
brick.inputs["Color1"].default_value=(.8,.9,1,1)
brick.inputs["Color2"].default_value=(1,.9,.8,1)
brick.offset=0
t.links.new(geo.outputs["Position"],brick.inputs["Vector"])
t.links.new(brick.outputs["Color"],n.inputs["Base Color"])
v=t.nodes.new("ShaderNodeTexVoronoi")
v.feature="DISTANCE_TO_EDGE"
v.inputs["Detail"].default_value=0
t.links.new(geo.outputs["Position"],v.inputs["Vector"])
t.links.new(v.outputs["Distance"],n.inputs["Roughness"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd,'--bake-preview');
    assert.equal(report.stats.bakeBytes,0);
    const {loaders,normalizeGraph,evaluateGraph} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const {graph} = await loaders(null,url,new Map()).materialX(new URL('exported/'+data.materials[0].mtlx,url));
    const at=x=>evaluateGraph(normalizeGraph(graph),{position:[x,0,-.1]});
    assert.ok(at(-.25).baseColor[0]>.7);
    assert.ok(at(-.5).baseColor[0]<.01);
    assert.notDeepEqual(at(.25).specularRoughness,at(.5).specularRoughness);
    await generate(cwd,`
n.inputs["Emission Color"].default_value=(.5,.25,0,1)
n.inputs["Emission Strength"].default_value=4
emitter=t.nodes.new("ShaderNodeEmission")
emitter.inputs["Strength"].default_value=2
emitter.inputs["Color"].default_value=(0,0,1,1)
mix=t.nodes.new("ShaderNodeMixShader")
mix.inputs[0].default_value=.25
t.links.new(n.outputs[0],mix.inputs[1])
t.links.new(emitter.outputs[0],mix.inputs[2])
t.links.new(mix.outputs[0],t.nodes["Material Output"].inputs["Surface"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const result = await exportScene(cwd,'--bake-preview');
    assert.equal(result.report.stats.bakeBytes,0);
    const {openPbr} = result.data.materials[0];
    assert.equal(openPbr.emissionLuminance,1);
    assert.deepEqual(openPbr.emissionColor,[1.5,.75,.5]);
  });

test('ambiguous noise, large graphs and Color outputs fall back per channel',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,worldNoise+`
p.data.materials.clear()
for kind in ("distortion","color","dimensions","linked","generated","fractal","limit","islands","bump","tangent"):
    mat=m.copy()
    mat.name=kind
    p.data.materials.append(mat)
    tree=mat.node_tree
    bsdf=tree.nodes["Principled BSDF"]
    noise=next(i for i in tree.nodes if i.type=="TEX_NOISE")
    if kind=="distortion": noise.inputs["Distortion"].default_value=.1
    if kind=="dimensions": noise.noise_dimensions="4D"
    if kind=="fractal": noise.noise_type="RIDGED_MULTIFRACTAL"
    if kind=="linked": tree.links.new(tree.nodes.new("ShaderNodeValue").outputs[0],noise.inputs["Scale"])
    if kind=="generated": tree.links.remove(noise.inputs["Vector"].links[0])
    if kind=="color": tree.links.new(noise.outputs["Color"],bsdf.inputs["Base Color"])
    if kind=="islands":
        mix=tree.nodes.new("ShaderNodeMixRGB")
        tree.links.new(tree.nodes.new("ShaderNodeNewGeometry").outputs["Random Per Island"],mix.inputs[0])
        tree.links.new(noise.outputs[0],mix.inputs[1])
        tree.links.new(mix.outputs[0],bsdf.inputs["Base Color"])
    if kind=="tangent":
        normal=tree.nodes.new("ShaderNodeNormalMap")
        tree.links.new(normal.outputs[0],bsdf.inputs["Normal"])
    if kind=="limit":
        value=noise.outputs[0]
        for i in range(70):
            add=tree.nodes.new("ShaderNodeMath")
            tree.links.new(value,add.inputs[0])
            value=add.outputs[0]
        tree.links.new(value,bsdf.inputs["Base Color"])
    if kind=="bump":
        bump=tree.nodes.new("ShaderNodeBump")
        tree.links.new(noise.outputs[0],bump.inputs["Height"])
        tree.links.new(bump.outputs[0],bsdf.inputs["Normal"])
    tree.links.new(tree.nodes.new("ShaderNodeValue").outputs[0],bsdf.inputs["Roughness"])
${useAllSlots}
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    const {loaders} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const load = loaders(null,url,new Map());
    for (const item of data.materials) {
      const {graph,values} = await load.materialX(new URL('exported/'+item.mtlx,url));
      assert.equal(values.specularRoughness,0);
      assert.ok(report.warnings.some(w=>w.target===item.name && w.code==='MTLX_FALLBACK_TO_BAKE'));
      const keepsColor = ['bump','tangent'].includes(item.name);
      assert.deepEqual(Object.keys(item.maps),[keepsColor?'normalMap':'map'],item.name);
      assert.equal(Boolean(graph?.terminal.baseColor),keepsColor,item.name);
    }
  });

test('MaterialX loads supported socket types and folds constant emission',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.data.materials.clear()
def graph(name):
    mat=m.copy()
    mat.name=name
    p.data.materials.append(mat)
    tree=mat.node_tree
    coord=tree.nodes.new("ShaderNodeTexCoord")
    sep=tree.nodes.new("ShaderNodeSeparateXYZ")
    tree.links.new(coord.outputs["UV"],sep.inputs[0])
    return tree, tree.nodes["Principled BSDF"], coord, sep.outputs[0]

for op in ("ADD","SUBTRACT","MULTIPLY","DIVIDE","POWER","MINIMUM","MAXIMUM","ABSOLUTE",
           "FLOOR","CEIL","ROUND","SQRT","SINE","COSINE","MODULO"):
    tree,bsdf,coord,x=graph(op)
    math=tree.nodes.new("ShaderNodeMath")
    math.operation=op
    math.use_clamp=True
    tree.links.new(x,math.inputs[0])
    tree.links.new(math.outputs[0],bsdf.inputs["Roughness"])
for op in ("MIX","MULTIPLY","ADD","SUBTRACT","SCREEN","OVERLAY","DIFFERENCE","DODGE","BURN"):
    tree,bsdf,coord,x=graph(op+" Color")
    mix=tree.nodes.new("ShaderNodeMixRGB")
    mix.blend_type=op
    tree.links.new(x,mix.inputs[0])
    tree.links.new(mix.outputs[0],bsdf.inputs["Base Color"])
for interp in ("CONSTANT","LINEAR"):
    tree,bsdf,coord,x=graph(interp)
    ramp=tree.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.interpolation=interp
    ramp.color_ramp.elements.new(.25)
    ramp.color_ramp.elements.new(.75)
    tree.links.new(x,ramp.inputs[0])
    tree.links.new(ramp.outputs["Alpha"],bsdf.inputs["Alpha"])
    prev=ramp.outputs["Color"]
    for kind in ("Invert","HueSaturation","BrightContrast","RGBToBW"):
        node=tree.nodes.new("ShaderNode"+kind)
        tree.links.new(prev,node.inputs["Color"])
        prev=node.outputs[0]
    tree.links.new(prev,bsdf.inputs["Base Color"])
tree,bsdf,coord,x=graph("Surface")
combine=tree.nodes.new("ShaderNodeCombineColor")
vector=tree.nodes.new("ShaderNodeCombineXYZ")
for i,output in enumerate([coord.outputs["Normal"],coord.outputs["Object"],x]):
    tree.links.new(output,combine.inputs[i])
    tree.links.new(output,vector.inputs[i])
tree.links.new(combine.outputs[0],bsdf.inputs["Base Color"])
remap=tree.nodes.new("ShaderNodeMapRange")
remap.interpolation_type="SMOOTHSTEP"
clamp=tree.nodes.new("ShaderNodeClamp")
tree.links.new(x,remap.inputs[0])
tree.links.new(remap.outputs[0],clamp.inputs[0])
tree.links.new(clamp.outputs[0],bsdf.inputs["Roughness"])
normal=tree.nodes.new("ShaderNodeNormalMap")
tree.links.new(vector.outputs[0],normal.inputs["Color"])
tree.links.new(normal.outputs[0],bsdf.inputs["Normal"])
tree,bsdf,coord,x=graph("Uniform")
emission=tree.nodes.new("ShaderNodeEmission")
value=tree.nodes.new("ShaderNodeValue")
value.outputs[0].default_value=3
tree.links.new(value.outputs[0],emission.inputs["Strength"])
tree.links.new(tree.nodes.new("ShaderNodeRGB").outputs[0],emission.inputs["Color"])
tree.links.new(emission.outputs[0],tree.get_output_node("CYCLES").inputs["Surface"])
${useAllSlots}
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd,'--bake-mode','never');
    assert.equal(report.stats.tier2Count,28,JSON.stringify(report.warnings));
    const {loaders} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const load = loaders(null,url,new Map());
    for (const mat of data.materials) {
      const parsed = await load.materialX(new URL('exported/'+mat.mtlx,url));
      assert.deepEqual(parsed.warnings,[]);
      if (mat.name==='Uniform') assert.equal(parsed.values.emissionLuminance,3);
      else assert.ok(parsed.graph,mat.name);
    }
  });

test('unsupported inputs bake independently of editable roughness and neighbouring UVs',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.data.materials.clear()
for kind in ("TexNoise","TexVoronoi","Bump","ValToRGB","TexCoord","SeparateXYZ"):
    mat=m.copy()
    mat.name=kind
    p.data.materials.append(mat)
    tree=mat.node_tree
    bsdf=tree.nodes["Principled BSDF"]
    tree.links.new(tree.nodes.new("ShaderNodeValue").outputs[0],bsdf.inputs["Roughness"])
    node=tree.nodes.new("ShaderNode"+kind)
    if kind=="ValToRGB":
        node.color_ramp.interpolation="B_SPLINE"
    if kind=="SeparateXYZ":
        bsdf.inputs["Emission Strength"].default_value=1
        tree.links.new(tree.nodes.new("ShaderNodeTexCoord").outputs["UV"],node.inputs[0])
    output=node.outputs["Normal"] if kind=="TexCoord" else node.outputs[0]
    target={"Bump":"Normal","TexCoord":"Alpha","SeparateXYZ":"Emission Color"}.get(kind,"Base Color")
    tree.links.new(output,bsdf.inputs[target])
p.data.materials.append(m)
sep=t.nodes.new("ShaderNodeSeparateXYZ")
t.links.new(t.nodes.new("ShaderNodeTexCoord").outputs["UV"],sep.inputs[0])
t.links.new(sep.outputs[0],n.inputs["Base Color"])
${useAllSlots}
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    assert.equal(report.stats.tier3BakedCount,5);
    assert.equal(report.stats.tier2Count,2);
    // A baked neighbour takes UV0, leaving the original coordinates on UV1.
    assert.ok(data.geometries[0].attributes.uv1);
    const {loaders,normalizeGraph,evaluateGraph} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const load = loaders(null,url,new Map());
    const panel = data.materials.find(mat=>mat.name==='Panel');
    const {graph} = await load.materialX(new URL('exported/'+panel.mtlx,url));
    assert.equal(graph.nodes.find(node=>node.category==='texcoord').inputs.index.value,1);
    const emitter = data.materials.find(mat=>mat.name==='SeparateXYZ');
    assert.equal(emitter.tier,2);
    assert.deepEqual(emitter.maps,{});
    const lit = await load.materialX(new URL('exported/'+emitter.mtlx,url));
    assert.equal(lit.values.specularRoughness,0);
    const sample = evaluateGraph(normalizeGraph(lit.graph),{uv:[.1,.2],uv1:[.75,.5]});
    assert.deepEqual(sample.emissionColor,[.75,.75,.75]);
    for (const mat of data.materials.filter(m=>m!==panel && m!==emitter)) {
      assert.equal(mat.tier,3,mat.name);
      const partial = await load.materialX(new URL('exported/'+mat.mtlx,url));
      assert.equal(partial.values.specularRoughness,0);
      assert.equal(mat.maps.roughnessMap,undefined);
      assert.equal(Object.keys(mat.maps).length,1);
      assert.ok(report.warnings.some(w=>w.target===mat.name && w.code==='MTLX_FALLBACK_TO_BAKE'));
    }
  });

test('island colors and constant mixtures keep shared geometry without unwrapping',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
mesh=bpy.data.meshes.new("Leaves")
mesh.from_pydata([(0,0,0),(1,0,0),(0,1,0),(2,0,0),(3,0,0),(2,1,0)],[],[(0,1,2),(3,4,5)])
p.data=mesh
mesh.materials.append(m)
mix=t.nodes.new("ShaderNodeMixRGB")
mix.inputs[1].default_value=(.1,0,0,1)
mix.inputs[2].default_value=(.9,0,0,1)
t.links.new(t.nodes.new("ShaderNodeNewGeometry").outputs["Random Per Island"],mix.inputs[0])
trans=t.nodes.new("ShaderNodeBsdfTranslucent")
t.links.new(mix.outputs[0],trans.inputs["Color"])
t.links.new(mix.outputs[0],n.inputs["Base Color"])
n.inputs["Roughness"].default_value=.1
t.links.new(t.nodes.new("ShaderNodeTexNoise").outputs[0],n.inputs["Coat Roughness"])
shader=t.nodes.new("ShaderNodeMixShader")
shader.inputs[0].default_value=.25
t.links.new(n.outputs[0],shader.inputs[1])
t.links.new(trans.outputs[0],shader.inputs[2])
t.links.new(shader.outputs[0],t.get_output_node("CYCLES").inputs["Surface"])
q=p.copy()
q.location.x=4
s.collection.objects.link(q)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    assert.equal(report.stats.sharedMeshHits,1);
    const again = await exportScene(cwd);
    assert.equal(again.report.stats.cache.geometry.hits,1);
    assert.deepEqual(again.data,data);
    assert.equal(report.stats.bakedChannels,0);
    assert.equal(data.meshes[0].instances.length,2);
    assert.ok(report.warnings.some(w=>w.code==='ISLAND_COLOR_APPROXIMATION'));
    assert.ok(Math.abs(data.materials[0].openPbr.specularRoughness-.2)<1e-6);
    const geo = data.geometries[0];
    assert.equal(geo.attributes.uv,undefined);
    const bytes = await readFile(join(cwd,'exported',geo.file));
    const red = Array.from({length:6},(_,i)=>bytes.readFloatLE(geo.attributes.color.offset+12*i));
    assert.equal(new Set(red.slice(0,3)).size,1);
    assert.equal(new Set(red.slice(3)).size,1);
    assert.notEqual(red[0],red[3]);
    assert.ok(red.every(v=>v>=.1 && v<=.9));
  });

test('point attributes survive a normal bake and linked volume density uses the shader',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
attr=p.data.attributes.new(name="height",type="FLOAT",domain="POINT")
attr.data.foreach_set("value",[.25,.5,.75,1])
node=t.nodes.new("ShaderNodeAttribute")
node.attribute_name="height"
t.links.new(node.outputs["Fac"],n.inputs["Base Color"])
bump=t.nodes.new("ShaderNodeBump")
t.links.new(node.outputs["Fac"],bump.inputs["Height"])
t.links.new(bump.outputs[0],n.inputs["Normal"])
bpy.ops.mesh.primitive_cube_add(size=2)
fog=bpy.data.materials.new("Fog")
fog.use_nodes=True
tree=fog.node_tree
tree.nodes.remove(tree.nodes["Principled BSDF"])
vol=tree.nodes.new("ShaderNodeVolumeScatter")
tree.links.new(vol.outputs[0],tree.get_output_node("CYCLES").inputs["Volume"])
mul=tree.nodes.new("ShaderNodeMath")
mul.operation="MULTIPLY"
mul.inputs[0].default_value=.3
mul.inputs[1].default_value=.1
tree.links.new(mul.outputs[0],vol.inputs["Density"])
bpy.context.object.data.materials.append(fog)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    assert.equal(report.stats.bakedChannels,1);
    assert.equal(report.stats.cache.bake.skipped,1);
    assert.deepEqual(Object.keys(data.materials[0].maps),['normalMap']);
    const geo = data.geometries[0];
    const bytes = await readFile(join(cwd,'exported',geo.file));
    const color = geo.attributes.color;
    const values = Array.from({length:color.length},(_,i)=>bytes.readFloatLE(color.offset+4*i));
    assert.deepEqual([...new Set(values)].sort(),[.25,.5,.75,1]);
    assert.ok(Math.abs(data.volumes[0].density-.03)<1e-5,JSON.stringify(data.volumes));
    assert.equal(data.volumes[0].heightFalloff,0);
  });

test('a baked channel leaves the original texture and editable graph on UV1',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
from pathlib import Path
img=bpy.data.images.new("Base",16,16,alpha=False)
img.pixels[:]=[.4,.2,.3,1]*256
img.filepath_raw=str(Path("base.png").resolve())
img.file_format="PNG"
img.save()
tex=t.nodes.new("ShaderNodeTexImage")
tex.image=bpy.data.images.load(img.filepath_raw)
tex.image.pack()
t.links.new(tex.outputs["Color"],n.inputs["Base Color"])
sep=t.nodes.new("ShaderNodeSeparateXYZ")
t.links.new(t.nodes.new("ShaderNodeTexCoord").outputs["UV"],sep.inputs[0])
t.links.new(sep.outputs[1],n.inputs["Roughness"])
t.links.new(t.nodes.new("ShaderNodeTexNoise").outputs[0],n.inputs["Metallic"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    const mat = data.materials[0];
    assert.equal(mat.tier,3);
    assert.equal(report.stats.bakedChannels,1);
    assert.equal(mat.maps.map.uvChannel,1);
    assert.equal(mat.maps.metalnessMap.uvChannel??0,0);
    assert.ok(!mat.maps.roughnessMap);
    const {loaders} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const {graph} = await loaders(null,url,new Map()).materialX(new URL('exported/'+mat.mtlx,url));
    assert.ok(graph.terminal.specularRoughness);
    assert.equal(graph.nodes.find(node=>node.category==='texcoord').inputs.index.value,1);
  });

test('generated UVs isolate HDR slots in a shared texture and reused UVs stay independent',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.data.clear_geometry()
p.data.from_pydata([(x,y,0) for x in range(4) for y in range(2)],[],[(0,2,3,1),(2,4,5,3),(4,6,7,5)])
uv=p.data.uv_layers.new()
for i,v in enumerate(uv.uv):
    v.vector=[(0,0),(1,0),(1,1),(0,1)][i%4]
p.data.materials.append(m.copy())
p.data.materials.append(m.copy())
p.data.polygons[1].material_index=2
p.data.polygons[2].material_index=1
for i,mat in enumerate(list(p.data.materials)[:2]):
    graph=mat.node_tree
    value=graph.nodes.new("ShaderNodeValue")
    value.outputs[0].default_value=2+i*3
    graph.links.new(value.outputs[0],graph.nodes["Principled BSDF"].inputs["Emission Strength"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const flags = ['--mtlx-mode','off','--bake-device','cpu'];
    const {data,report} = await exportScene(cwd,...flags);
    assert.equal(report.stats.bakedChannels,1);
    assert.equal(report.stats.atlasSavings,1);
    assert.equal(report.stats.bakeBytes,64**2*16);
    const [a,b] = data.materials.map(item=>item.maps.emissiveMap);
    assert.deepEqual(a,b);
    const {loaders,mutracer} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const {scene} = await (await import(url)).setup({mutracer,load:loaders(null,url,new Map())});
    const mesh = scene.meshes[0];
    assert.equal(mesh.materials[0].emissiveMap,mesh.materials[1].emissiveMap);
    const pixels = mesh.materials[0].emissiveMap.image.data;
    const {uv,materialIndex} = mesh.geometry;
    for (const i of [0,1]) {
      const vertices = Array.from(materialIndex.array.keys()).filter(v=>materialIndex.array[v]===i);
      const center = k => Math.floor(vertices.reduce((sum,v)=>sum+uv.array[2*v+k],0)*64/vertices.length);
      assert.ok(Math.abs(pixels[(center(1)*64+center(0))*4]-(2+i*3))<.001);
    }
    const kept = await exportScene(cwd,...flags,'--keep-uv');
    assert.equal(kept.report.stats.bakedChannels,2);
    assert.equal(kept.report.stats.atlasSavings,0);
    assert.ok(kept.report.warnings.some(w=>w.code==='REUSED_UV'));
    assert.notEqual(kept.data.materials[0].maps.emissiveMap.file,kept.data.materials[1].maps.emissiveMap.file);
  });

test('within budget only distant static copies share preview bakes at the largest tier',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
s.render.resolution_x=s.render.resolution_y=1920
p.hide_viewport=False
noise=t.nodes.new("ShaderNodeTexNoise")
t.links.new(t.nodes.new("ShaderNodeNewGeometry").outputs["Position"],noise.inputs["Vector"])
t.links.new(noise.outputs[0],n.inputs["Base Color"])
for vertex in p.data.vertices:
    vertex.co.y*=.5
p.scale=(.02,)*3
for i in range(1,6):
    q=p.copy()
    q.location.x=.1*i
    if i==3:
        q.scale=(.09,)*3
    if i==4:
        q.scale=(.3,)*3
    if i==5:
        q.scale.x*=2
    s.collection.objects.link(q)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const direct = await exportScene(cwd,'--bake-preview');
    assert.equal(direct.report.stats.bakedChannels,0);
    assert.equal(direct.report.stats.instanceCount,6);
    assert.ok(direct.data.materials.every(m=>m.tier===2 && m.mtlx));
    // Exercise the same preview budget and sharing rules with the graph disabled.
    const bake = (...args) => exportScene(cwd,'--mtlx-mode','off',...args);
    const regular = await bake();
    assert.equal(regular.report.stats.bakedChannels,6);
    assert.equal(regular.report.stats.prototypeHits,0);
    const {data,report} = await bake('--bake-preview','--bake-res','512');
    assert.equal(report.stats.bakedChannels,3);
    assert.equal(report.stats.prototypeHits,3);
    assert.equal(data.meshes.find(m=>m.instances).instances.length,4);
    assert.deepEqual(report.stats.bakeResolutions,{128:1,256:1,512:1});
    assert.ok(report.warnings.some(w=>w.code==='PREVIEW_PROTOTYPE' && /4 copies.*Panel/.test(w.message)));
    const limited = await bake('--bake-preview','--bake-res','512','--bake-budget-mb','1');
    assert.ok(limited.report.stats.bakeBytes<=1024**2);
    assert.ok(limited.report.warnings.some(w=>w.code==='PREVIEW_RESOLUTION'));
  });

test('tight previews reuse static stretched copies, preserving bump maps and measured camera motion',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    const copies = `
p.hide_viewport=False
p.scale=(1,.75,1)
attr=p.data.attributes.new("Gain","FLOAT","POINT")
for v in attr.data:
    v.value=4
value=t.nodes.new("ShaderNodeAttribute")
value.attribute_name=attr.name
noise=t.nodes.new("ShaderNodeTexNoise")
t.links.new(value.outputs["Fac"],noise.inputs["Scale"])
t.links.new(t.nodes.new("ShaderNodeNewGeometry").outputs["Position"],noise.inputs["Vector"])
t.links.new(noise.outputs["Color"],n.inputs["Base Color"])
bump=t.nodes.new("ShaderNodeBump")
bump.inputs["Distance"].default_value=.2
t.links.new(noise.outputs[0],bump.inputs["Height"])
t.links.new(bump.outputs[0],n.inputs["Normal"])
for i in range(1,5):
    q=p.copy()
    q.scale.y+=.1*i
    q.location.x=i
    s.collection.objects.link(q)
for frame,z in [(1,3),(2,1),(3,5)]:
    s.camera.location.z=z
    s.camera.keyframe_insert("location",frame=frame)
`;
    const save = '\nbpy.ops.wm.save_as_mainfile(filepath="panel.blend")\n';
    const flags = ['--bake-preview','--bake-res','128','--no-cache'];
    await generate(cwd,copies+save);
    const full = await exportScene(cwd,...flags);
    assert.equal(full.report.stats.bakedChannels,10);
    assert.equal(full.report.stats.prototypeHits,0);
    const limited = [...flags,'--bake-budget-mb','1'];
    for (const animation of [false,true]) {
      const {data,report:{stats,warnings}} = await exportScene(cwd,...limited,...(animation?['--frames','1-3']:[]));
      assert.equal(stats.prototypeHits,4);
      assert.equal(stats.bakeBytes,128*128*20);
      assert.equal(stats.bakedChannels,2);
      assert.equal(stats.staticPreviewFrames,animation?3:0);
      assert.ok(warnings.some(w=>w.code==='PREVIEW_PROTOTYPE'));
      assert.equal(data.meshes[0].instances.length,5);
      const {map,normalMap} = data.materials[data.meshes[0].materials[0]].maps;
      assert.ok(full.data.materials.some(m=>m.maps.map.file===map.file && m.maps.normalMap.file===normalMap.file));
      const pixels = await readFile(join(cwd,'exported',normalMap.file));
      assert.ok(new Float32Array(pixels.buffer,pixels.byteOffset,pixels.length/4)
        .some((x,i)=>i%4===0 && x>.53));
      if (animation) assert.deepEqual(data.camera.tracks.transform.map(x=>x[13]),[3,1,5]);
    }
    await generate(cwd,copies+'l.keyframe_insert("energy",frame=2)'+save);
    await assert.rejects(exportScene(cwd,...limited,'--frames','1-3'),/--bake-budget-mb/);
    await generate(cwd,copies+'value.attribute_type="OBJECT"'+save);
    await assert.rejects(exportScene(cwd,...limited),/--bake-budget-mb/);
  });

test('preview batches keep distinct slot images and invalidate damaged batches',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.scale.x=1
p.data.clear_geometry()
p.data.from_pydata([(x,y,0) for x in (-.5,0,.5) for y in (-.45,.45)],[],
                   [(0,2,3,1),(2,4,5,3)])
uv=p.data.uv_layers.new()
for loop in p.data.loops:
    x,y,z=p.data.vertices[loop.vertex_index].co
    uv.uv[loop.index].vector=(.5+x,.5+y)
noise=t.nodes.new("ShaderNodeTexNoise")
bump=t.nodes.new("ShaderNodeBump")
bump.inputs["Distance"].default_value=.1
t.links.new(noise.outputs[0],bump.inputs["Height"])
t.links.new(bump.outputs[0],n.inputs["Normal"])
t.links.new(noise.outputs["Color"],n.inputs["Base Color"])
other=m.copy()
other.node_tree.nodes[noise.name].inputs["Scale"].default_value=13
p.data.materials.append(other)
p.data.polygons[1].material_index=1
for i in range(1,4):
    q=p.copy()
    q.location.x=i
    s.collection.objects.link(q)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const flags = ['--keep-uv','--bake-preview','--bake-res','128'];
    const limited = [...flags,'--bake-budget-mb','1'];
    const {data,report:{stats}} = await exportScene(cwd,...limited);
    assert.equal(stats.bakePasses,2);
    assert.equal(stats.bakedChannels,4);
    assert.equal(stats.atlasSavings,0);
    const [a,b] = data.meshes[0].materials.map(i=>data.materials[i].maps);
    assert.notEqual(a.map.file,b.map.file);
    assert.notEqual(a.normalMap.file,b.normalMap.file);
    const full = await exportScene(cwd,...flags);
    // The first copy reuses both cached batches. Each other copy
    // writes two slot images in each of its two channel passes.
    assert.equal(full.report.stats.bakePasses,6);
    assert.equal(full.report.stats.bakedChannels,12);
    assert.equal(full.report.stats.cache.bake.hits,2);
    assert.ok(full.data.meshes.some(m=>m.materials.every((id,i)=>
      full.data.materials[id].maps.map.file===[a,b][i].map.file)));
    assert.equal((await exportScene(cwd,...limited)).report.stats.bakePasses,0);
    await writeFile(join(cwd,'exported',b.normalMap.file),'broken');
    const repaired = await exportScene(cwd,...limited);
    assert.equal(repaired.report.stats.bakePasses,1);
    assert.equal(repaired.report.stats.bakedChannels,2);
    assert.deepEqual(repaired.data,data);
  });

test('preview rejects an over-budget set before baking or reusing object inputs',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.scale=(.05,)*3
t.links.new(t.nodes.new("ShaderNodeObjectInfo").outputs["Random"],n.inputs["Emission Strength"])
for i in range(4):
    q=p.copy()
    q.location.x=.1*(i+1)
    s.collection.objects.link(q)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    await exportScene(cwd,'--bake-mode','never');
    await assert.rejects(exportScene(cwd,'--bake-preview','--bake-res','256','--bake-budget-mb','1'),
      /--bake-budget-mb/);
    await assert.rejects(readFile(join(cwd,'exported/blender-scene.json')),{code:'ENOENT'});
    const report = JSON.parse(await readFile(join(cwd,'exported/report.json')));
    assert.ok(report.stats.incomplete);
    assert.equal(report.stats.bakedChannels,0);
    assert.ok(report.warnings.some(w=>w.code==='PREVIEW_BUDGET_EXCEEDED'));
  });

test('a neighbouring bake reorients direct base and coat normals only on a new UV layout',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.scale.x=1
p.data.clear_geometry()
p.data.from_pydata([(x,y,0) for x in (-.5,0,.5) for y in (-.45,.45)],[],
                   [(0,2,3,1),(2,4,5,3)])
uv=p.data.uv_layers.new()
for loop in p.data.loops:
    x,y,z=p.data.vertices[loop.vertex_index].co
    uv.uv[loop.index].vector=(.5+x,.5+y)
other=m.copy()
p.data.materials.append(other)
p.data.polygons[1].material_index=1
tree=other.node_tree
tree.links.new(tree.nodes.new("ShaderNodeTexNoise").outputs[0],
               tree.nodes["Principled BSDF"].inputs["Roughness"])
n.inputs["Coat Weight"].default_value=.4
for name,r,g,strength in [("Normal",.8,.5,.5),("Coat Normal",.5,.8,.75)]:
    img=bpy.data.images.new(name,4,4,is_data=True)
    img.pixels[:]=[r,g,.9,1]*16
    img.pack()
    node=t.nodes.new("ShaderNodeTexImage")
    node.image=img
    normal=t.nodes.new("ShaderNodeNormalMap")
    normal.inputs["Strength"].default_value=strength
    t.links.new(node.outputs[0],normal.inputs["Color"])
    t.links.new(normal.outputs[0],n.inputs[name])
t.links.new(node.outputs[0],n.inputs["Base Color"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const kept = await exportScene(cwd,'--keep-uv');
    const direct = kept.data.materials[0];
    assert.equal(direct.tier,1);
    assert.equal(kept.report.stats.bakedChannels,1);
    assert.deepEqual(direct.openPbr.normalScale,[.5,.5]);
    assert.deepEqual(direct.openPbr.coatNormalScale,[.75,.75]);

    const {data,report} = await exportScene(cwd,'--bake-preview');
    const {maps,openPbr,tier} = data.materials[0];
    assert.equal(tier,3);
    assert.equal(maps.map.file,direct.maps.map.file);
    assert.equal(maps.map.uvChannel,1);
    assert.deepEqual(openPbr.normalScale,[1,1]);
    assert.deepEqual(openPbr.coatNormalScale,[1,1]);
    assert.equal(report.stats.bakeBytes,64*64*(16+16+4));
    assert.equal(report.warnings.filter(w=>w.code==='NORMAL_UV_REBAKE').length,2);

    // Recover Blender XY from the exported tangent to check orientation
    // independently of the layout chosen by Smart UV Project.
    const geo = data.geometries[0];
    const bytes = await readFile(join(cwd,'exported',geo.file));
    const {uv,tangent} = geo.attributes;
    const center = axis => Math.floor([0,1,2,3].reduce((sum,i)=>
      sum+bytes.readFloatLE(uv.offset+i*8+axis*4),0)*64/4);
    const offset = (64*center(1)+center(0))*16;
    const tx = bytes.readFloatLE(tangent.offset), ty = -bytes.readFloatLE(tangent.offset+8);
    const sign = bytes.readFloatLE(tangent.offset+12);
    for (const [map,x,y] of [[maps.normalMap,.316,0],[maps.coatNormalMap,0,.467]]) {
      assert.equal(map.uvChannel ?? 0,0);
      const pixels = await readFile(join(cwd,'exported',map.file));
      const u = pixels.readFloatLE(offset)*2-1, v = (pixels.readFloatLE(offset+4)*2-1)*sign;
      assert.ok(Math.abs(tx*u-ty*v-x)<.02);
      assert.ok(Math.abs(ty*u+tx*v-y)<.02);
    }
  });

test('worker decodes distinct opacity and tangent normals from shared bake targets',
  {skip:!blender || !native}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.scale.x=1
p.data.clear_geometry()
p.data.from_pydata([(x,y,0) for x in range(4) for y in range(2)],[],
                   [(i,i+2,i+3,i+1) for i in (0,2,4)])
for i in (0,2):
    mat=m.copy()
    tree=mat.node_tree
    shader=tree.nodes["Principled BSDF"]
    alpha=tree.nodes.new("ShaderNodeValue")
    alpha.outputs[0].default_value=.25+i*.25
    tree.links.new(alpha.outputs[0],shader.inputs["Alpha"])
    xyz=tree.nodes.new("ShaderNodeSeparateXYZ")
    tree.links.new(tree.nodes.new("ShaderNodeNewGeometry").outputs["Position"],xyz.inputs[0])
    bump=tree.nodes.new("ShaderNodeBump")
    bump.invert=i==2
    bump.inputs["Distance"].default_value=.5
    tree.links.new(xyz.outputs[0],bump.inputs["Height"])
    tree.links.new(bump.outputs[0],shader.inputs["Normal"])
    p.data.materials.append(mat)
    p.data.polygons[i].material_index=len(p.data.materials)-1
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {report} = await exportScene(cwd,'--mtlx-mode','off');
    assert.equal(report.stats.bakedChannels,2);
    assert.equal(report.stats.atlasSavings,2);
    const worker = await Worker.open({quiet:true});
    t.after(()=>worker.close());
    const {loaders,mutracer} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const {scene} = await (await import(url)).setup({mutracer,load:loaders(worker,url,new Map())});
    const mesh = scene.meshes[0];
    const [a,b] = mesh.materials.slice(1);
    assert.equal(a.alphaMap,b.alphaMap);
    assert.equal(a.normalMap,b.normalMap);
    const {uv,materialIndex} = mesh.geometry;
    const centers = [1,2].map(index=>{
      const vertices = Array.from(materialIndex.array.keys()).filter(v=>materialIndex.array[v]===index);
      const axis = k=>Math.floor(vertices.reduce((sum,v)=>sum+uv.array[2*v+k],0)*64/vertices.length);
      return [axis(0),axis(1)];
    });
    const normals = centers.map(([x,y],i)=>{
      const alpha = a.alphaMap.image.data[((63-y)*64+x)*4+1]/255;
      assert.ok(Math.abs(alpha-(.25+i*.5))<.01);
      const offset = (64*y+x)*4;
      return a.normalMap.image.data.slice(offset,offset+3);
    });
    t.diagnostic(JSON.stringify({centers,normals}));
    assert.ok(normals.every(n=>n[2]>.8));
    assert.ok(normals[0].some((v,i)=>Math.abs(v-normals[1][i])>.4));
  });

test('within budget animation keeps independent bakes at the largest projection',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
s.render.resolution_x=s.render.resolution_y=1920
p.hide_viewport=False
p.scale=(.1,)*3
t.links.new(t.nodes.new("ShaderNodeTexNoise").outputs[0],n.inputs["Base Color"])
for i in range(3):
    q=p.copy()
    q.location.x=(i+1)*.2
    s.collection.objects.link(q)
for frame,distance in [(1,8),(2,1.5),(3,8)]:
    s.camera.location.z=distance
    s.camera.keyframe_insert("location",frame=frame)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {report} = await exportScene(cwd,'--frames','1-3','--bake-preview',
      '--bake-budget-mb','1','--bake-res','512');
    assert.equal(report.stats.prototypeHits,0);
    assert.equal(report.stats.staticPreviewFrames,3);
    assert.deepEqual(report.stats.bakeResolutions,{256:4});
    assert.equal(report.stats.bakeBytes,1024**2);
  });

test('export verifies local bake, geometry and world independently across edits and damage',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    const make = (scale=1, lens=50, strength=0, noise=5) => generate(cwd,`
p.hide_viewport=False
s.camera.data.lens=${lens}
s.world.node_tree.nodes["Background"].inputs[1].default_value=${strength}
p.scale.y=${scale}
noise=t.nodes.new("ShaderNodeTexNoise")
noise.inputs["Scale"].default_value=${noise}
t.links.new(noise.outputs["Color"],n.inputs["Base Color"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const check = async (geometry,bake,world,...flags) => {
      const {data,report:{stats}} = await exportScene(cwd,...flags);
      assert.equal(stats.cache.geometry.hits,geometry);
      assert.equal(stats.cache.bake.hits,bake);
      assert.equal(stats.cache.world.hits,world);
      assert.equal(stats.bakedChannels,1-bake);
      return data;
    };
    await make();
    const first = await check(0,0,0);
    assert.deepEqual(await check(1,1,1),first);
    await make(1,40,1);
    const camera = await check(1,1,0);
    assert.notEqual(first.camera.fov,camera.camera.fov);
    assert.notEqual(first.world.environment.file,camera.world.environment.file);
    await make(1,40,1,11);
    const edited = await check(1,0,1);
    assert.notEqual(edited.materials[0].maps.map.file,first.materials[0].maps.map.file);
    await make(2,40,1,11);
    const moved = await check(1,0,1);
    const path = name => join(cwd,'exported',name);
    await rm(path(moved.geometries[0].file));
    const map = path(moved.materials[0].maps.map.file);
    const bytes = await readFile(map);
    await writeFile(map,Buffer.alloc(bytes.length));
    assert.deepEqual(await check(0,0,1),moved);
    assert.deepEqual(await readFile(map),bytes);
    const cache = path('.mutracer-cache');
    for (const name of await readdir(cache)) await writeFile(join(cache,name),'[');
    assert.deepEqual(await check(0,0,0),moved);
    assert.deepEqual(await check(0,0,0,'--refresh-cache'),moved);
    assert.deepEqual(await check(0,0,0,'--no-cache'),moved);
    // Below the margin cap only the image changes. A smaller relative
    // gutter at higher resolution also changes the generated UVs.
    const sameLayout = await check(1,0,1,'--bake-res','96');
    assert.equal(sameLayout.geometries[0].file,moved.geometries[0].file);
    const tighter = await check(0,0,1,'--bake-res','128');
    assert.notEqual(tighter.geometries[0].file,moved.geometries[0].file);
    assert.deepEqual(await check(1,1,1,'--bake-res','128'),tighter);
    await rm(cache,{recursive:true});
    await writeFile(cache,'invalid');
    const fallback = await exportScene(cwd);
    assert.deepEqual(fallback.data,moved);
    assert.ok(fallback.report.warnings.some(w=>w.code==='CACHE_UNAVAILABLE'));
  });

test('white transparency controls coverage without diluting the Principled surface',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
n.inputs["Alpha"].default_value=.8
n.inputs["IOR"].default_value=1.4
n.inputs["Transmission Weight"].default_value=.9
n.inputs["Roughness"].default_value=.12
mix=t.nodes.new("ShaderNodeMixShader")
mix.inputs[0].default_value=.25
clear=t.nodes.new("ShaderNodeBsdfTransparent")
t.links.new(n.outputs[0],mix.inputs[1])
t.links.new(clear.outputs[0],mix.inputs[2])
t.links.new(mix.outputs[0],t.get_output_node("CYCLES").inputs["Surface"])
q=p.copy()
q.data=p.data.copy()
q.location.x=2
s.collection.objects.link(q)
other=m.copy()
q.data.materials[0]=other
tree=other.node_tree
swap=tree.nodes[mix.name]
tree.links.new(tree.nodes[clear.name].outputs[0],swap.inputs[1])
tree.links.new(tree.nodes[n.name].outputs[0],swap.inputs[2])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd);
    assert.equal(report.stats.bakedChannels,0);
    assert.equal(data.materials.length,2);
    for (const {name,openPbr:p} of data.materials) {
      assert.equal(p.alphaMode,'blend');
      assert.ok(Math.abs(p.geometryOpacity-(name==='Panel' ? .6 : .2))<1e-6);
      assert.ok(Math.abs(p.specularIor-1.4)<1e-6);
      assert.ok(Math.abs(p.transmissionWeight-.9)<1e-6);
      assert.ok(Math.abs(p.specularRoughness-.12)<1e-6);
    }
  });

test('preview keeps an emitter lit while passing shadow rays through the shade',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    const light = `
p.hide_viewport=False
n.inputs["Emission Color"].default_value=(1,.5,.25,1)
n.inputs["Emission Strength"].default_value=3
path=t.nodes.new("ShaderNodeLightPath")
clear=t.nodes.new("ShaderNodeBsdfTransparent")
mix=t.nodes.new("ShaderNodeMixShader")
t.links.new(path.outputs["Is Shadow Ray"],mix.inputs[0])
t.links.new(n.outputs[0],mix.inputs[1])
t.links.new(clear.outputs[0],mix.inputs[2])
t.links.new(mix.outputs[0],t.get_output_node("CYCLES").inputs["Surface"])
`;
    const save = '\nbpy.ops.wm.save_as_mainfile(filepath="panel.blend")\n';
    await generate(cwd,light+save);
    {
      const {data,report} = await exportScene(cwd,'--bake-preview');
      const {openPbr:p,maps} = data.materials[0];
      assert.equal(report.stats.bakePasses,0);
      assert.equal(maps.alphaMap,undefined);
      assert.equal(p.thinWalled,true);
      assert.equal(p.transmissionWeight,1);
      assert.equal(p.specularRoughness,0);
      assert.deepEqual(p.emissionColor,[1,.5,.25]);
      assert.equal(p.emissionLuminance,3);
      assert.ok(report.warnings.some(w=>w.code==='PREVIEW_SHADOW_TRANSMISSION'));
    }
    for (const flags of [[],['--bake-preview','--force-bake-materials','Panel'],
      ['--bake-preview','--bake-mode','always']]) {
      const {data,report} = await exportScene(cwd,...flags);
      assert.ok(data.materials[0].maps.alphaMap);
      assert.ok(!report.warnings.some(w=>w.code==='PREVIEW_SHADOW_TRANSMISSION'));
    }
    for (const mode of ['never','colors']) {
      const {data,report} = await exportScene(cwd,'--bake-mode',mode);
      assert.equal(data.materials[0].openPbr.transmissionWeight,0);
      assert.ok(!report.warnings.some(w=>w.code==='PREVIEW_SHADOW_TRANSMISSION'));
    }
    await generate(cwd,light+`
for case in ("Camera", "Reversed", "Dark", "Partial", "Tinted", "Coated", "Linked"):
    other=m.copy()
    other.name=case
    p.data.materials.append(other)
    tree=other.node_tree
    shader=tree.nodes[n.name]
    blend=tree.nodes[mix.name]
    if case=="Camera":
        tree.links.new(tree.nodes[path.name].outputs["Is Camera Ray"],blend.inputs[0])
    elif case=="Reversed":
        tree.links.new(shader.outputs[0],blend.inputs[2])
        tree.links.new(tree.nodes[clear.name].outputs[0],blend.inputs[1])
    elif case=="Dark":
        shader.inputs["Emission Strength"].default_value=0
    elif case=="Partial":
        shader.inputs["Alpha"].default_value=.5
    elif case=="Tinted":
        tree.nodes[clear.name].inputs["Color"].default_value=(.5,1,1,1)
    elif case=="Coated":
        shader.inputs["Coat Weight"].default_value=1
    else:
        tree.links.new(tree.nodes.new("ShaderNodeValue").outputs[0],shader.inputs["Roughness"])
${useAllSlots}
`+save);
    const {data,report} = await exportScene(cwd,'--bake-preview');
    const warnings = report.warnings.filter(w=>w.code==='PREVIEW_SHADOW_TRANSMISSION');
    assert.deepEqual(warnings.map(w=>w.target),['Panel']);
    assert.deepEqual(data.materials.filter(m=>m.openPbr.transmissionWeight).map(m=>m.name),['Panel']);
  });

test('linked transparent masks preserve transmission in preview and bake only varying channels',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
n.inputs["Transmission Weight"].default_value=.85
n.inputs["Alpha"].default_value=.8
mix=t.nodes.new("ShaderNodeMixShader")
fac=t.nodes.new("ShaderNodeMath")
fac.operation="MAXIMUM"
t.links.new(t.nodes.new("ShaderNodeLightPath").outputs["Is Shadow Ray"],fac.inputs[0])
fac.inputs[1].default_value=.25
t.links.new(fac.outputs[0],mix.inputs[0])
t.links.new(n.outputs[0],mix.inputs[1])
t.links.new(t.nodes.new("ShaderNodeBsdfTransparent").outputs[0],mix.inputs[2])
t.links.new(mix.outputs[0],t.get_output_node("CYCLES").inputs["Surface"])
noise=t.nodes.new("ShaderNodeTexNoise")
ramp=t.nodes.new("ShaderNodeValToRGB")
ramp.color_ramp.elements[1].color=(.2,.2,.2,1)
t.links.new(noise.outputs[0],ramp.inputs[0])
t.links.new(ramp.outputs[0],n.inputs["Roughness"])
bump=t.nodes.new("ShaderNodeBump")
t.links.new(noise.outputs[0],bump.inputs["Height"])
t.links.new(bump.outputs[0],n.inputs["Normal"])
t.links.new(bump.outputs[0],n.inputs["Coat Normal"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const preview = await exportScene(cwd,'--bake-mode','never');
    assert.ok(preview.report.warnings.some(w=>w.code==='TRANSPARENT_MIX_APPROXIMATION'));
    const p = preview.data.materials[0].openPbr;
    assert.ok(Math.abs(p.geometryOpacity-.6)<1e-6);
    assert.ok(Math.abs(p.specularRoughness-.1)<1e-6);
    assert.ok(Math.abs(p.transmissionWeight-.85)<1e-6);
    const {data} = await exportScene(cwd,'--keep-uv');
    const {maps,openPbr} = data.materials[0];
    assert.deepEqual(Object.keys(maps).sort(),['alphaMap','coatNormalMap','normalMap','roughnessMap']);
    assert.equal(openPbr.geometryOpacity,1);
    assert.ok(Math.abs(openPbr.transmissionWeight-.85)<1e-6);
    if (native) {
      const worker = await Worker.open({quiet:true});
      t.after(()=>worker.close());
      const {bytes} = await worker.request('decode',{format:'image'},await readFile(join(cwd,'exported',maps.alphaMap.file)));
      assert.ok(Math.abs(bytes[(32*64+32)*4+1]/255-.6)<.01);
    }
  });

test('off-center fog opening uses local bounds and never displaces other volumes',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    const fog = `
bpy.ops.mesh.primitive_cube_add(size=2,location=(4,5,6))
box=bpy.context.object
box.rotation_euler.z=.7
mat=bpy.data.materials.new("Fog")
mat.use_nodes=True
box.data.materials.append(mat)
tree=mat.node_tree
tree.nodes.remove(tree.nodes["Principled BSDF"])
vol=tree.nodes.new("ShaderNodeVolumeScatter")
tree.links.new(vol.outputs[0],tree.get_output_node("CYCLES").inputs["Volume"])
xyz=tree.nodes.new("ShaderNodeSeparateXYZ")
tree.links.new(tree.nodes.new("ShaderNodeTexCoord").outputs["Object"],xyz.inputs[0])
outside=tree.nodes.new("ShaderNodeMath")
outside.operation="MAXIMUM"
for i,center in enumerate([-.25,.5]):
    cmp=tree.nodes.new("ShaderNodeMath")
    cmp.operation="COMPARE"
    cmp.inputs[1].default_value=center
    cmp.inputs[2].default_value=.25
    tree.links.new(xyz.outputs[i],cmp.inputs[0])
    inv=tree.nodes.new("ShaderNodeMath")
    inv.operation="SUBTRACT"
    inv.inputs[0].default_value=1
    tree.links.new(cmp.outputs[0],inv.inputs[1])
    tree.links.new(inv.outputs[0],outside.inputs[i])
tree.links.new(outside.outputs[0],vol.inputs["Density"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`;
    await generate(cwd,fog);
    const {data,report} = await exportScene(cwd);
    assert.equal(report.stats.volumeBakes,1);
    assert.equal(report.stats.bakePasses,0);
    assert.equal(data.volumes.length,4);
    const count = (x,z)=>data.volumes.filter(({bounds:b})=>
      b.min[0]<x && x<b.max[0] && b.min[2]<z && z<b.max[2]).length;
    assert.equal(count(-.25,-.5),0);
    for (const [x,z] of [[.5,-.5],[-.75,-.5],[-.25,.5],[-.25,-.9]]) assert.equal(count(x,z),1);
    for (const v of data.volumes) {
      assert.deepEqual(v.transform.slice(12,15),[4,6,-5]);
      assert.ok(Math.abs(v.density-1)<1e-6);
    }
    await generate(cwd,fog+`
other=mat.copy()
tree=other.node_tree
tree.links.remove(tree.nodes[vol.name].inputs["Density"].links[0])
tree.nodes[vol.name].inputs["Density"].default_value=.05
for i in range(7):
    bpy.ops.mesh.primitive_cube_add(location=(10+i*3,0,0))
    bpy.context.object.data.materials.append(other)
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const limited = await exportScene(cwd);
    assert.equal(limited.data.volumes.length,8);
    assert.equal(limited.data.volumes.filter(v=>Math.abs(v.density-.05)<1e-6).length,7);
    assert.ok(limited.report.warnings.some(w=>w.code==='VOLUME_LIMIT'));
  });

test('color previews sample several base colors in one pass without UVs or texture maps',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.data.clear_geometry()
p.data.from_pydata([(0,0,0),(1,0,0),(2,0,0),(0,1,0),(1,1,0),(2,1,0)],[],
                   [(0,1,4,3),(1,2,5,4)])
for layer in list(p.data.uv_layers):
    p.data.uv_layers.remove(layer)
p.data.materials.append(m.copy())
p.data.polygons[1].material_index=1
for i,mat in enumerate(p.data.materials):
    mat.name=["Slate","Lime"][i]
    tree=mat.node_tree
    shader=tree.nodes["Principled BSDF"]
    color=tree.nodes.new("ShaderNodeRGB")
    color.outputs[0].default_value=(.25+i*.5,.2,.1,1)
    tree.links.new(color.outputs[0],shader.inputs["Base Color"])
    tree.links.new(tree.nodes.new("ShaderNodeTexNoise").outputs[0],shader.inputs["Roughness"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd,'--mtlx-mode','off','--bake-mode','colors');
    assert.equal(report.stats.cornerBakes,1);
    assert.equal(report.stats.bakedChannels,0);
    assert.ok(report.warnings.some(w=>w.code==='VERTEX_COLOR_APPROXIMATION'));
    assert.ok(report.warnings.some(w=>w.code==='UNSUPPORTED_SURFACE' && w.message.includes('Roughness')));
    const geo = data.geometries[0];
    assert.equal(geo.attributes.uv,undefined);
    const bytes = await readFile(join(cwd,'exported',geo.file));
    const {color,materialIndex} = geo.attributes;
    const seen = new Set();
    for (let i=0;i<geo.vertexCount;i++) {
      const index = bytes.readInt32LE(materialIndex.offset+4*i);
      seen.add(index);
      assert.ok(Math.abs(bytes.readFloatLE(color.offset+12*i)-(.25+index*.5))<1e-5);
    }
    assert.equal(seen.size,2);
    assert.ok(data.materials.every(m=>Object.keys(m.maps).length===0));
  });

test('small emissive slots keep HDR patterns and get the bake UV space beside large unbaked faces',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.scale.x=1
p.data.clear_geometry()
p.data.from_pydata([(0,0,0),(100,0,0),(100,100,0),(0,100,0),
                    (0,0,1),(1,0,1),(1,1,1),(0,1,1)],[],[(0,1,2,3),(4,5,6,7)])
glow=m.copy()
glow.name="Lamp"
p.data.materials.append(glow)
p.data.polygons[1].material_index=1
tree=glow.node_tree
shader=tree.nodes["Principled BSDF"]
noise=tree.nodes.new("ShaderNodeTexNoise")
tree.links.new(noise.outputs[0],shader.inputs["Base Color"])
split=tree.nodes.new("ShaderNodeSeparateXYZ")
tree.links.new(tree.nodes.new("ShaderNodeNewGeometry").outputs["Position"],split.inputs[0])
tree.links.new(split.outputs[0],shader.inputs["Emission Color"])
shader.inputs["Emission Strength"].default_value=6
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd,'--bake-mode','colors');
    assert.equal(report.stats.cornerBakes,1);
    assert.equal(report.stats.bakedChannels,1);
    const lamp = data.materials.find(m=>m.name==='Lamp');
    assert.equal(lamp.openPbr.emissionLuminance,1);
    assert.deepEqual(lamp.openPbr.emissionColor,[1,1,1]);
    assert.deepEqual(Object.keys(lamp.maps),['emissiveMap']);
    const map = lamp.maps.emissiveMap;
    const bytes = await readFile(join(cwd,'exported',map.file));
    const red = Array.from({length:map.width*map.height},(_,i)=>bytes.readFloatLE(i*16));
    assert.ok(red.filter(v=>v>4).length>red.length*.1);
    assert.ok(red.filter(v=>v>.2 && v<2).length>red.length*.1);
    const geo = data.geometries[0];
    const blob = await readFile(join(cwd,'exported',geo.file));
    for (let i=0;i<geo.vertexCount;i++) {
      if (blob.readInt32LE(geo.attributes.materialIndex.offset+4*i)!==0) continue;
      assert.equal(blob.readFloatLE(geo.attributes.color.offset+12*i),1);
      assert.equal(blob.readFloatLE(geo.attributes.uv.offset+8*i),0);
    }
  });

test('fragmented paving retains UV area and unused slots cost no bakes',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
p.scale.x=1
p.data.clear_geometry()
verts=[]
faces=[]
for x in range(48):
    for y in range(48):
        faces.append(tuple(range(len(verts),len(verts)+4)))
        verts.extend((x+u,y+v,0) for u,v in [(0,0),(.9,0),(.9,.9),(0,.9)])
p.data.from_pydata(verts,[],faces)
t.links.new(t.nodes.new("ShaderNodeTexNoise").outputs[0],n.inputs["Base Color"])
p.data.materials.append(m.copy())
for f in p.data.polygons:
    f.material_index=1
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd,'--bake-res','512');
    assert.equal(report.stats.bakedChannels,1);
    assert.equal(report.stats.bakeBytes,512*512*4);
    const mesh = data.meshes[0];
    assert.ok(data.materials[mesh.materials[1]].maps.map);
    assert.deepEqual(data.materials[mesh.materials[0]].maps,{});
    const geo = data.geometries[mesh.geometry];
    const {indices,uv,materialIndex} = geo.attributes;
    const bytes = await readFile(join(cwd,'exported',geo.file));
    function point(i) {
      const v = bytes.readUInt32LE(indices.offset+i*4);
      assert.equal(bytes.readInt32LE(materialIndex.offset+v*4),1);
      const pos = uv.offset+v*8;
      return [bytes.readFloatLE(pos),bytes.readFloatLE(pos+4)];
    }
    let area = 0;
    for (let i=0;i<indices.length;i+=3) {
      const [x,y] = point(i);
      const [u,v] = point(i+1);
      const [a,b] = point(i+2);
      area += Math.abs((u-x)*(b-y)-(v-y)*(a-x))/2;
    }
    assert.ok(area>.5 && area<=1, 'UV coverage '+area);
  });

test('preview shades the two bump layers, emission, directional world and ray coverage without baking',
  {skip:!blender}, async t => {
    const cwd = await project(t);
    await generate(cwd,`
p.hide_viewport=False
g=t.nodes.new("ShaderNodeNewGeometry")
noise=t.nodes.new("ShaderNodeTexNoise")
t.links.new(g.outputs["Position"],noise.inputs["Vector"])
bump=t.nodes.new("ShaderNodeBump")
t.links.new(noise.outputs[0],bump.inputs["Height"])
n.inputs["Coat Weight"].default_value=.5
for key in ("Normal","Coat Normal"):
    t.links.new(bump.outputs[0],n.inputs[key])
n.inputs["Emission Strength"].default_value=1
ramp=t.nodes.new("ShaderNodeValToRGB")
last=ramp.color_ramp.elements[1]
ramp.color_ramp.elements.new(last.position).color=last.color
t.links.new(g.outputs["Normal"],ramp.inputs[0])
t.links.new(ramp.outputs[0],n.inputs["Emission Color"])
mix=t.nodes.new("ShaderNodeMixShader")
fac=t.nodes.new("ShaderNodeMath")
fac.operation="MAXIMUM"
t.links.new(t.nodes.new("ShaderNodeLightPath").outputs["Is Shadow Ray"],fac.inputs[0])
fac.inputs[1].default_value=.25
t.links.new(fac.outputs[0],mix.inputs[0])
t.links.new(n.outputs[0],mix.inputs[1])
t.links.new(t.nodes.new("ShaderNodeBsdfTransparent").outputs[0],mix.inputs[2])
t.links.new(mix.outputs[0],t.get_output_node("CYCLES").inputs["Surface"])
w=s.world.node_tree
w.links.new(w.nodes.new("ShaderNodeTexCoord").outputs["Generated"],w.nodes["Background"].inputs["Color"])
w.links.new(w.nodes.new("ShaderNodeLightPath").outputs["Is Camera Ray"],w.nodes["Background"].inputs["Strength"])
bpy.ops.wm.save_as_mainfile(filepath="panel.blend")
`);
    const {data,report} = await exportScene(cwd,'--bake-preview');
    assert.equal(report.stats.bakePasses,0);
    assert.equal(data.world.mode,'graph');
    assert.deepEqual(data.materials[0].maps,{});
    const {loaders,normalizeGraph,evaluateGraph} = await runtimeFor(cwd);
    const url = pathToFileURL(join(cwd,'scene.mjs'));
    const loader = loaders(null,url,new Map());
    const read = path => loader.materialX(new URL('exported/'+path,url));
    const {graph,values} = await read(data.materials[0].mtlx);
    assert.ok(graph.terminal.normal && graph.terminal.emissionColor);
    assert.deepEqual(graph.terminal.normal,graph.terminal.coatNormal);
    assert.equal(values.opacity,.75);
    assert.deepEqual(evaluateGraph(normalizeGraph(graph),{normal:[0,0,1],position:[0,0,0]}).shadowOpacity,[0]);
    for (const [file,value] of [[data.world.cameraGraph,1],[data.world.radianceGraph,0]]) {
      const world = await read(file);
      assert.deepEqual(evaluateGraph(normalizeGraph(world.graph),{position:[0,1,0]}).emissionColor.map(v=>v+0),[0,0,value]);
    }
    const forced = await exportScene(cwd,'--bake-preview','--mtlx-mode','off');
    assert.equal(forced.data.world.mode,'panorama');
    assert.ok(forced.report.stats.bakePasses>0);
  });
