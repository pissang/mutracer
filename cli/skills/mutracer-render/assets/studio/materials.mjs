import presets from './materials/material-presets.json' with {type:'json'};
import {surfaces} from './materials/catalog.mjs';
export {surfaces};
export {textured, tiles} from './materials/textures.mjs';

export const finishes = presets.map(({id, category, label}) => ({id, category, label}));

export function finish(T, id) {
  const preset = presets.find(row => row.id === id);
  if (!preset) throw Error('Unknown finish ' + id);
  const v = structuredClone(preset.values);
  const rgb = array => new T.Color().fromArray(array);
  const m = new T.MeshPhysicalMaterial({
    name:id, color:rgb(v.baseColor), metalness:v.baseMetalness,
    roughness:v.specularRoughness, ior:v.specularIor,
    transmission:v.transmissionWeight, attenuationColor:rgb(v.transmissionColor),
    attenuationDistance:v.transmissionDepth || Infinity,
    emissive:rgb(v.emissionColor ?? [0,0,0]), emissiveIntensity:v.emissionLuminance,
    clearcoat:v.coatWeight, clearcoatRoughness:v.coatRoughness,
  });
  // Three owns the base channels. Keep only the additional OpenPBR inputs here.
  for (const key of ['baseColor','baseMetalness','specularRoughness','specularIor',
    'transmissionWeight','transmissionColor','transmissionDepth','emissionColor',
    'emissionLuminance','coatWeight','coatRoughness']) delete v[key];
  m.userData.mutracerOpenPBR = v;
  return m;
}

export async function surface(T, load, id) {
  if (!surfaces.includes(id)) throw Error('Unknown MaterialX surface ' + id);
  const m = new T.MeshStandardMaterial({name:id});
  m.userData.mutracerMaterialX = await load.materialX(new URL('./materials/' + id + '.mtlx', import.meta.url));
  return m;
}

// Poly Haven CC0, https://polyhaven.com/a/<id>. Nominal tile widths in metres.
export const scans = {rock_boulder_dry:1.8,mossy_rock:3,bark_brown_01:1};

export async function scanned(T,load,id,{repeat=[1,1],strength=1}={}) {
  if (typeof id!=='string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('Invalid scan ID');
  if (!Array.isArray(repeat) || repeat.length!==2 || !repeat.every(x=>Number.isFinite(x) && x>0) ||
      !Number.isFinite(strength) || strength<0) throw Error('Invalid scan settings');
  async function read(suffix) {
    const url=new URL('./materials/scans/'+id+suffix+'.jpg',import.meta.url);
    const texture=await load.texture(url).catch(error=>{
      throw Error('Could not load '+url.href+'. Prepare local PBR maps first (guide materials).',{cause:error});
    });
    texture.colorSpace=suffix ? T.NoColorSpace : T.SRGBColorSpace;
    texture.flipY=true;
    texture.wrapS=texture.wrapT=T.RepeatWrapping;
    texture.repeat.set(...repeat);
    texture.magFilter=T.LinearFilter;
    texture.minFilter=T.LinearMipmapLinearFilter;
    texture.generateMipmaps=true;
    texture.needsUpdate=true;
    return texture;
  }
  const [map,normalMap,roughnessMap]=await Promise.all(['','_nor_gl','_rough'].map(read));
  return new T.MeshStandardMaterial({name:id,map,normalMap,roughnessMap,
    normalScale:new T.Vector2(strength,strength)});
}
