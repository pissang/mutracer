import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {MeshoptDecoder} from 'three/addons/libs/meshopt_decoder.module.js';
import {parseMaterialX} from '../../src/materialx.ts';
import {camel, fields} from '../../src/materialx/parse.ts';
import {parseXml} from '../../src/materialx/xml.ts';
import {NativeError} from './worker.mjs';
import Texture from '../../src/scene/Texture.ts';
import {normalizeGraph} from '../../src/renderer/materialGraph/normalize.ts';


function toArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

async function read(source, base, dependencies) {
  const url = new URL(source, base);
  if (url.protocol === 'data:') {
    const response = await fetch(url);
    return Buffer.from(await response.arrayBuffer());
  }
  if (url.protocol !== 'file:') throw new Error(`Only local assets are supported: ${url.href}`);
  const file = fileURLToPath(url);
  const bytes = await readFile(file);
  dependencies?.set(file, createHash('sha256').update(bytes).digest('hex'));
  return bytes;
}

const surfaces = ['open_pbr_surface', 'standard_surface', 'gltf_pbr', 'UsdPreviewSurface'];
const surfaceHint = `Use ${surfaces.join(', ')}. Use supported graph inputs, texture maps or uniform material properties.`;

function materialXDiagnostic(xml, url, materialName, shaderTag, warnings) {
  const entries = [];
  const path = element => {
    const name = element.attrs.name ?? element.tag;
    return !element.parent || element.parent.tag === 'materialx' ? name : `${path(element.parent)}/${name}`;
  };
  const root = parseXml(xml, (element, offset) => {
    if (element.tag !== 'materialx') entries.push({element, offset, path: path(element)});
  });
  const material = root.children.find(element => element.tag === 'surfacematerial' &&
    (materialName === undefined || element.attrs.name === materialName));
  const shaderInput = material?.children.find(element => element.attrs.name === 'surfaceshader');
  const shader = entries.find(({element}) => element.tag === shaderTag &&
    element.attrs.name === shaderInput?.attrs.nodename) ??
    entries.find(({element}) => element.tag === shaderTag);
  const location = (entry) => {
    const prefix = xml.slice(0, entry?.offset ?? 0);
    const line = prefix.split('\n').length;
    const column = [...prefix.slice(prefix.lastIndexOf('\n') + 1)].length + 1;
    return `${url.href}:${line}:${column}`;
  };
  const errors = warnings.map(warning => {
    const separator = warning.indexOf(': ');
    const id = separator === -1 ? '' : warning.slice(0, separator);
    const terminal = id.startsWith('surface/value/') ? id.slice('surface/value/'.length).split('.')[0] : undefined;
    const authoredInput = terminal && shader?.element.children.find(input => {
      const key = camel(input.attrs.name ?? '');
      return (fields[key] ?? key) === terminal;
    });
    const matches = entries.filter(entry => id === entry.path || id.startsWith(entry.path + '.'));
    const origin = (authoredInput && entries.find(entry => entry.element === authoredInput)) ??
      matches.at(-1) ?? shader;
    const name = origin ? `${origin.path} (<${origin.element.tag}>)` : 'MaterialX';
    return `${location(origin)}: ${name}: ${warning}`;
  });
  return new NativeError(`${errors.join('\n')} ${surfaceHint}`, 2);
}

async function readMaterialXAsset(source, base, dependencies) {
  try {
    return await read(source, base, dependencies);
  } catch (error) {
    throw new NativeError(`${new URL(source, base).href}: ${error.message}`, 3);
  }
}

export function loaders(worker, moduleUrl, dependencies) {
  function pixels(width, height, data, {colorSpace, environment = false} = {}) {
    const float = data instanceof Float32Array;
    if (!float && !(data instanceof Uint8Array) && !(data instanceof Uint8ClampedArray)) {
      throw new TypeError('load.pixels expects an RGBA Uint8Array, Uint8ClampedArray or Float32Array.');
    }
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
        width > 16384 || height > 16384 || data.length !== width * height * 4) {
      throw new RangeError('load.pixels expects positive dimensions up to 16384 and four values per pixel.');
    }
    if (environment && (!float || colorSpace && colorSpace !== 'linear')) {
      throw new TypeError('An HDR environment needs linear Float32Array pixels.');
    }
    if (colorSpace !== undefined && colorSpace !== 'srgb' && colorSpace !== 'linear') {
      throw new TypeError('Use srgb or linear for colorSpace.');
    }
    const rgba = data instanceof Uint8ClampedArray
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : data;
    const texture = new THREE.DataTexture(rgba, width, height, THREE.RGBAFormat,
        float ? THREE.FloatType : THREE.UnsignedByteType);
    const encoding = colorSpace ?? (float ? 'linear' : 'srgb');
    texture.colorSpace = encoding === 'srgb' ? THREE.SRGBColorSpace : THREE.LinearSRGBColorSpace;
    if (environment) texture.mapping = THREE.EquirectangularReflectionMapping;
    texture.needsUpdate = true;
    return texture;
  }

  async function image(bytes, hdr) {
    const {header, bytes: pixels} = await worker.request('decode', {format: hdr ? 'hdr' : 'image'}, bytes);
    const data = hdr ? new Float32Array(toArrayBuffer(pixels)) : Uint8Array.from(pixels);
    const texture = new THREE.DataTexture(data, header.width, header.height, THREE.RGBAFormat,
        hdr ? THREE.FloatType : THREE.UnsignedByteType);
    texture.colorSpace = hdr ? THREE.LinearSRGBColorSpace : THREE.NoColorSpace;
    texture.needsUpdate = true;
    if (hdr) texture.mapping = THREE.EquirectangularReflectionMapping;
    return texture;
  }

  async function materialX(source, {materialName} = {}) {
    const inline = typeof source === 'object' && source !== null && !(source instanceof URL);
    const url = inline ? moduleUrl : new URL(source, moduleUrl);
    let xml = inline ? source.source : undefined;
    if (!inline) {
      const bytes = await readMaterialXAsset(url, moduleUrl, dependencies);
      try {
        xml = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
      } catch (error) {
        throw new NativeError(`${url.href}: Expected UTF-8 MaterialX. ${error.message}`, 3);
      }
    }
    if (typeof xml !== 'string') throw new Error('Supply a MaterialX path, URL or {source: xml}.');
    let parsed;
    try {
      parsed = parseMaterialX(xml, materialName);
    } catch (error) {
      throw new NativeError(`${url.href}: ${error.message}. ${surfaceHint}`, 2);
    }
    const warnings = [...parsed.warnings];
    if (!surfaces.includes(parsed.shader)) {
      warnings.splice(0, warnings.length, `Unsupported MaterialX surface ${parsed.shader}`);
    }
    if (parsed.values.specularIor !== undefined && parsed.values.specularIor < 1) {
      warnings.push('MaterialX specularIor must be at least 1.');
    }
    if (parsed.displacement?.graph) warnings.push('Use a displacementMap for MaterialX displacement.');
    if (warnings.length) throw materialXDiagnostic(xml, url, materialName, parsed.shader, warnings);
    if (parsed.graph) {
      const used = new Set(normalizeGraph(parsed.graph).nodes.map(node => node.id));
      // Projection axes and finite differences reuse the same decoded pixels.
      const images = new Map();
      const samplers = new Map();
      for (const [id, reference] of parsed.images) {
        if (!used.has(id)) continue;
        const path = new URL(reference.file, url).href;
        if (!images.has(path)) {
          const decoded = await image(await readMaterialXAsset(path, url, dependencies), false);
          images.set(path, decoded.image);
        }
        const key = JSON.stringify([path, reference.srgb, reference.wrapS, reference.wrapT]);
        let texture = samplers.get(key);
        if (!texture) {
          texture = new Texture(images.get(path));
          texture.colorSpace = reference.srgb ? 'srgb' : 'linear';
          if (reference.wrapS) texture.wrapS = reference.wrapS;
          if (reference.wrapT) texture.wrapT = reference.wrapT;
          samplers.set(key, texture);
        }
        parsed.graph.setInput(id, 'file', {type:'filename', value:texture});
      }
    }
    return parsed;
  }

  return {
    bytes: path => read(path, moduleUrl, dependencies),
    pixels,
    materialX,
    texture: async path => image(await read(path, moduleUrl, dependencies), false),
    hdr: async path => image(await read(path, moduleUrl, dependencies), true),
    gltf: async path => {
      const url = new URL(path, moduleUrl);
      const bytes = await read(url, moduleUrl, dependencies);
      const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
      const errors = [];
      loader.register(parser => {
        const loadBuffer = parser.loadBuffer.bind(parser);
        parser.loadBuffer = index => {
          const uri = parser.json.buffers[index].uri;
          return uri === undefined ? loadBuffer(index) : read(uri, url, dependencies).then(toArrayBuffer);
        };
        const textures = new Map();
        parser.loadImageSource = async index => {
          if (!textures.has(index)) {
            textures.set(index, (async () => {
              const source = parser.json.images[index];
              const pixelBytes = source.bufferView === undefined
                ? await read(source.uri, url, dependencies)
                : Buffer.from(await parser.getDependency('bufferView', source.bufferView));
              return image(pixelBytes, false);
            })());
          }
          try { return (await textures.get(index)).clone(); } catch (error) {
            errors.push(new Error(`${url.href} /images/${index}: ${error.message}`));
            throw error;
          }
        };
        return {name: 'mutracer-native-images'};
      });
      const gltf = await loader.parseAsync(toArrayBuffer(bytes), new URL('.', url).href);
      if (errors.length) throw errors[0];
      return gltf;
    }
  };
}
