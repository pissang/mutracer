// Trace and compiled material passes share the same texture layout and filter.
export function mapBindings(independentTextures: boolean) {
  return /* wgsl */ `@group(1) @binding(0) var mapSampler: sampler;
@group(1) @binding(1) var map: ${independentTextures ? 'binding_array<texture_2d<f32>>' : 'texture_2d_array<f32>'};
// The first NUM_MAPS entries contain atlas placement; the second half stores
// per-texture UV scale/offset; the third block stores the UV channel in x.
@group(1) @binding(3) var<${independentTextures ? 'storage, read' : 'uniform'}> mapInfo: array<vec4f, NUM_MAPS * 3>;
`;
}

export function mapSampling(independentTextures: boolean, textureLoop = false) {
  // All terms are pure and already available at the atlas sample. Eager
  // predicates keep DXC from cloning short-circuit blocks at each call site.
  const textureAnd = textureLoop ? '&' : '&&';
  const textureOr = textureLoop ? '|' : '||';
  const texturePredicate = (value: string) => textureLoop ? '(' + value + ')' : value;
  const sharedTextureCoordinates = !!textureLoop && !independentTextures;
  // The universal sampler reuses its wrapped UV for the hardware path. Keep
  // the atlas/UDIM arithmetic shared with callers that wrap their own input.
  const mapUv = (prepared = false) => /* wgsl */ `fn ${prepared ? 'getMapUVFromWrapped' : 'getMapUV'}(idx: i32, ${prepared ? 'inputWrapped' : 'uv'}: vec2f) -> vec2f {
${independentTextures ? `  let halfTexel = 0.5 / getMapSize(idx);
  var value = ${prepared ? 'inputWrapped' : 'wrappedMapUv(idx, uv)'};
  if (isUdimMap(idx)) {
    let cell = floor(value * 10.0);
    value = (cell + clamp(fract(value * 10.0), halfTexel * 10.0, 1.0 - halfTexel * 10.0)) / 10.0;
  }
  return clamp(value, halfTexel, 1.0 - halfTexel);` : `  var repeatedUv = ${prepared ? 'inputWrapped' : 'wrappedMapUv(idx, uv)'};
  let atlasTexel = 1.0 / vec2f(textureDimensions(map).xy);
  let firstTexelCenter = getMapOffset(idx);
  let sourceExtent = getMapSize(idx) + atlasTexel;
  if (isUdimMap(idx)) {
    let halfTexel = 0.5 * atlasTexel / sourceExtent;
    let cell = floor(repeatedUv * 10.0);
    repeatedUv = (cell + clamp(fract(repeatedUv * 10.0), halfTexel * 10.0, 1.0 - halfTexel * 10.0)) / 10.0;
  }
  let sourceOrigin = firstTexelCenter - 0.5 * atlasTexel;
  let lastTexelCenter = firstTexelCenter + sourceExtent - atlasTexel;
  return clamp(
    sourceOrigin + repeatedUv * sourceExtent,
    firstTexelCenter,
    lastTexelCenter
  );`}
}`;
  const sampleUv = sharedTextureCoordinates ? 'getMapUVFromWrapped(idx, preparedWrapped)' : 'getMapUV(idx, uv)';
  return /* wgsl */ `fn sRGBToLinear(c: vec3f) -> vec3f {
  return mix(pow(c * 0.9478672986 + 0.0521327014, vec3f(2.4)), c * 0.0773993808, vec3f(c < vec3f(0.04045)));
}

fn decodeMapColor(idx: i32, c: vec3f) -> vec3f {
  if (i32(round(mapInfo[idx + NUM_MAPS * 2].y)) % 2 == 1) { return c; }
  return sRGBToLinear(c);
}

fn isUdimMap(idx: i32) -> bool { return USE_UDIM_MAPS && mapInfo[idx + NUM_MAPS * 2].y > 1.5; }

fn unpackMaterialIndex(val: i32) -> vec2f {
  return vec2f(f32(val >> 8), f32(val & 0xff) / 255.0);
}

fn getMapSize(idx: i32) -> vec2f {
  return mapInfo[idx].xy;
}

fn getMapLayer(idx: i32) -> i32 {
  return i32(floor(mapInfo[idx].z));
}

fn getMapOffset(idx: i32) -> vec2f {
  return vec2f(fract(mapInfo[idx].z), mapInfo[idx].w);
}

fn wrapMapCoordinate(value: f32, mode: f32) -> f32 {
  if (mode < 0.5) { return fract(value); }
  if (mode < 1.5) { return clamp(value, 0.0, 1.0); }
  return 1.0 - abs(1.0 - (value - 2.0 * floor(value * 0.5)));
}

fn wrappedMapUv(idx: i32, uv: vec2f) -> vec2f {
  let transform = mapInfo[idx + NUM_MAPS];
  let modes = mapInfo[idx + NUM_MAPS * 2].zw;
  let value = uv * transform.xy + transform.zw;
  if (isUdimMap(idx)) { return value / 10.0; }
  return vec2f(wrapMapCoordinate(value.x, modes.x), wrapMapCoordinate(value.y, modes.y));
}

${mapUv()}${sharedTextureCoordinates ? '\n\n' + mapUv(true) : ''}

fn getMapUvSet(idx: i32, uv: vec2f, uv1: vec2f) -> vec2f {
  return select(uv, uv1, mapInfo[idx + NUM_MAPS * 2].x > 0.5);
}

fn sampleMap(idx: i32, uv: vec2f) -> vec4f {
  let transformed = uv * mapInfo[idx + NUM_MAPS].xy + mapInfo[idx + NUM_MAPS].zw;
  if (isUdimMap(idx) ${textureAnd} (${texturePredicate('transformed.x < 0.0')} ${textureOr} ${texturePredicate('transformed.y < 0.0')} ${textureOr} ${texturePredicate('transformed.x >= 10.0')} ${textureOr} ${texturePredicate('transformed.y >= 10.0')})) { return vec4f(0.0); }
  let size = ${independentTextures ? 'vec2i(getMapSize(idx))' : 'vec2i(round(getMapSize(idx) * vec2f(textureDimensions(map).xy) + vec2f(1.0)))'};
${sharedTextureCoordinates ? `  let preparedWrapped = wrappedMapUv(idx, uv);
  let texel = preparedWrapped * vec2f(size) - vec2f(0.5);` : `  let texel = wrappedMapUv(idx, uv) * vec2f(size) - vec2f(0.5);`}
  let modes = mapInfo[idx + NUM_MAPS * 2].zw;
  // Repeat filtering must cross the logical image boundary, never another
  // atlas placement. Interior/clamped/mirrored footprints use hardware filtering.
  if (!isUdimMap(idx) ${textureAnd} ((${texturePredicate('size.x > 1')} ${textureAnd} ${texturePredicate('modes.x < 0.5')} ${textureAnd} (${texturePredicate('texel.x < 0.0')} ${textureOr} ${texturePredicate('texel.x > f32(size.x - 1)')})) ${textureOr}
      (${texturePredicate('size.y > 1')} ${textureAnd} ${texturePredicate('modes.y < 0.5')} ${textureAnd} (${texturePredicate('texel.y < 0.0')} ${textureOr} ${texturePredicate('texel.y > f32(size.y - 1)')})))) {
    let base = vec2i(floor(texel));
    let weight = fract(texel);
    let origin = ${independentTextures ? 'vec2i(0)' : 'vec2i(round(getMapOffset(idx) * vec2f(textureDimensions(map).xy) - vec2f(0.5)))'};
    return mix(
      mix(loadMapTexel(idx, base, size, origin, modes), loadMapTexel(idx, base + vec2i(1, 0), size, origin, modes), weight.x),
      mix(loadMapTexel(idx, base + vec2i(0, 1), size, origin, modes), loadMapTexel(idx, base + vec2i(1, 1), size, origin, modes), weight.x), weight.y);
  }
  return ${independentTextures ? `textureSampleLevel(map[getMapLayer(idx)], mapSampler, ${sampleUv}, 0.0)` : `textureSampleLevel(map, mapSampler, ${sampleUv}, getMapLayer(idx), 0.0)`};
}

fn loadMapTexel(idx: i32, coordinate: vec2i, size: vec2i, origin: vec2i, modes: vec2f) -> vec4f {
${textureLoop ? `  // sampleMap's repeat footprint reaches only [-1,size]. Wrap its boundary texels.
  // Keep both axes in data flow: these pure integer choices are inlined at
  // every texture call, where scalar branches multiply DXC's control flow.
  let wrapped = select(select(coordinate, vec2i(0), coordinate >= size), size - vec2i(1), coordinate < vec2i(0));
  let p = select(clamp(coordinate, vec2i(0), size - vec2i(1)), wrapped, modes < vec2f(0.5));` : `  var p = clamp(coordinate, vec2i(0), size - vec2i(1));
  if (modes.x < 0.5) { p.x = ((coordinate.x % size.x) + size.x) % size.x; }
  if (modes.y < 0.5) { p.y = ((coordinate.y % size.y) + size.y) % size.y; }`}
  return ${independentTextures ? 'textureLoad(map[getMapLayer(idx)], p, 0)' : 'textureLoad(map, origin + p, getMapLayer(idx), 0)'};
}


`;
}
