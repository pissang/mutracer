import {readFileSync} from 'node:fs';

const base = new URL('./exported/', import.meta.url);
const manifest = new URL('blender-scene.json', base);
export const output = JSON.parse(readFileSync(manifest, 'utf8')).output;

function floats(bytes) {
  const aligned = bytes.byteOffset % 4 ? Uint8Array.from(bytes) : bytes;
  return new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
}

function geometry(m, spec, bytes) {
  const attributes = {};
  for (const [name, {offset, size, length}] of Object.entries(spec.attributes)) {
    const ArrayType = name === 'indices' ? Uint32Array : name === 'materialIndex' ? Int32Array : Float32Array;
    if (offset < 0 || offset + length * 4 > bytes.byteLength || offset % 4 || length % size) {
      throw Error(`Invalid ${name} in ${spec.file}`);
    }
    const values = new ArrayType(bytes.buffer, bytes.byteOffset + offset, length);
    attributes[name] = new m.GeometryAttribute(values, size);
  }
  return new m.Geometry(attributes);
}

function textures(load, m) {
  const images = new Map();
  async function decode({file, width, height}) {
    const url = new URL(file, base);
    if (file.endsWith('.f32rgba')) {
      return load.pixels(width, height, floats(await load.bytes(url))).image;
    }
    return (await (file.endsWith('.hdr') ? load.hdr(url) : load.texture(url))).image;
  }
  function image(spec) {
    if (!images.has(spec.file)) images.set(spec.file, decode(spec));
    return images.get(spec.file);
  }
  async function create(spec) {
    const texture = spec.tiles
      ? new m.UdimTexture(await Promise.all(spec.tiles.map(async tile =>
        ({udim:tile.udim, image:await image(tile)}))))
      : new m.Texture(await image(spec));
    for (const key of ['flipY','colorSpace','uvScale','uvOffset','wrapS','wrapT','uvChannel']) {
      if (spec[key] !== undefined) texture[key] = spec[key];
    }
    return texture;
  }
  const cache = new Map();
  return spec => {
    const key = JSON.stringify(spec);
    if (!cache.has(key)) cache.set(key, create(spec));
    return cache.get(key);
  };
}

const timelines = new WeakMap();

function sample(spec, index) {
  const {tracks, ...pose} = spec;
  for (const [key, values] of Object.entries(tracks ?? {})) pose[key] = values[index];
  return pose;
}

function meshTrack(m, spec, geometries, materials, positions) {
  const slots = ids => ids.map(id => materials[id]);
  const initial = geometries[spec.geometry];
  const mesh = spec.instances ? new m.InstancedMesh(initial, slots(spec.materials), {
    transforms:Float32Array.from(spec.instances.flat()), count:spec.instances.length,
  }) : new m.Mesh(initial, slots(spec.materials));
  mesh.name = spec.name;
  let dynamic;
  if (spec.tracks?.deform) {
    const {indices, uv, uv1, color, materialIndex} = initial;
    dynamic = new m.Geometry({indices, uv, uv1, color, materialIndex,
      position:new m.GeometryAttribute(initial.position.array.slice(), 3)});
    dynamic.dynamic = true;
  }
  function update(index) {
    const pose = sample(spec, index);
    if (pose.transform) mesh.transform = pose.transform;
    mesh.visible = pose.visible;
    mesh.materials = slots(pose.materials);
    mesh.geometry = geometries[pose.geometry];
    if (pose.deform) {
      const values = positions.get(pose.deform);
      if (values.length !== dynamic.position.array.length) throw Error('Invalid deformation size for ' + spec.name);
      dynamic.position.array.set(values);
      m.generateVertexNormals(dynamic);
      if (initial.tangent) m.generateVertexTangents(dynamic);
      dynamic.markUpdated();
      mesh.geometry = dynamic;
    }
  }
  return {mesh, update};
}

export async function setup({load, mutracer:m}) {
  const data = JSON.parse(await load.bytes(manifest));
  if (data.version !== 1) throw Error('Expected Blender export version 1.');
  const texture = textures(load, m);
  const materials = await Promise.all(data.materials.map(async item => {
    const params = {...item.openPbr};
    for (const [slot, map] of Object.entries(item.maps)) params[slot] = await texture(map);
    if (item.mtlx) {
      const parsed = await load.materialX(new URL(item.mtlx, base));
      // A uniform coverage expression folds to the canonical opacity field.
      if (parsed.values.opacity !== undefined) delete params.geometryOpacity;
      Object.assign(params, parsed.values, {graph:parsed.graph});
    }
    return Object.assign(new m.OpenPBRMaterial(params), {name:item.name});
  }));
  const geometries = await Promise.all(data.geometries.map(async spec =>
    geometry(m, spec, await load.bytes(new URL(spec.file, base)))));
  const positions = new Map();
  for (const spec of data.meshes) {
    for (const file of spec.tracks?.deform ?? []) {
      if (file && !positions.has(file)) positions.set(file, floats(await load.bytes(new URL(file, base))));
    }
  }
  const tracks = data.meshes.map(spec => meshTrack(m, spec, geometries, materials, positions));
  const meshes = tracks.map(track => track.mesh);
  const types = {rect:m.RectLight, disk:m.DiskLight, sphere:m.SphereLight,
    spot:m.SpotLight, directional:m.DirectionalLight};
  const lights = await Promise.all(data.lights.map(async spec => {
    const light = new types[spec.type](spec);
    light.name = spec.name;
    light.transform = spec.transform;
    if (spec.iesFile) light.iesProfile = m.parseIESProfile((await load.bytes(new URL(spec.iesFile, base))).toString());
    return light;
  }));
  const {environment, filmTransparent, background} = data.world;
  if (data.world.mode === 'graph') {
    // A constant proposal has support in every direction. The shader evaluates
    // radiance at the actual sampled direction and again on ray misses.
    const map = new m.Texture({width:1, height:1, data:new Float32Array([1,1,1,1])});
    map.colorSpace = 'linear';
    const world = async path => {
      const {graph} = await load.materialX(new URL(path, base));
      if (!graph) throw Error('Expected a directional environment graph.');
      return graph;
    };
    lights.push(new m.EnvironmentLight({map, radianceGraph:await world(data.world.radianceGraph),
      cameraGraph:data.world.cameraGraph ? await world(data.world.cameraGraph) : undefined}));
  } else if (environment) lights.push(new m.EnvironmentLight({map:await texture(environment), intensity:environment.intensity}));
  const scene = {meshes, lights, volumes:data.volumes};
  if (filmTransparent) scene.background = [0,0,0,0];
  else if (background) scene.background = {type:'Equirect', map:await texture(background), intensity:background.intensity};
  else if (!environment && data.world.mode !== 'graph') scene.background = [0,0,0,1];
  const camera = new m.Camera(data.camera);
  timelines.set(scene, t => {
    const index = Math.min(data.source.frameEnd - data.source.frameStart, Math.max(0, Math.round(t * data.output.fps)));
    Object.assign(camera, sample(data.camera, index));
    for (const track of tracks) track.update(index);
    data.lights.forEach((spec, i) => {
      const {type, visible, ...params} = sample(spec, index);
      Object.assign(lights[i], params);
      if (!visible) lights[i].intensity = 0;
    });
  });
  frame({scene, t:0});
  return {scene, camera};
}

export function frame({scene, t}) {
  timelines.get(scene)(t);
}
