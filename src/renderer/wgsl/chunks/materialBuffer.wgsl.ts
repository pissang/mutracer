import {materialSurfaceTextures} from './materialSurfaceTextures.wgsl.js';
import type {MaterialShaderHooks} from '../materialShaderHooks.js';
import {materialXNormalDeclarations} from '../../materialXNormal.js';
import { simpleTextureSample, thinFilmTextureSample } from '../../materialTextureSlots.js';
import { INSTANCE_VEC4_STRIDE } from '../../bvhAccel.js';
import { mapAlphaUsageConstants } from '../../materialConstants.js';
// Portions adapted from ray-tracing-renderer@0.10.15
// (https://github.com/hoverinc/ray-tracing-renderer).
// Copyright (c) 2019 HOVER, MIT license; see LICENSES/RayTracingRenderer-MIT.txt.

import {
  materialAlphaModeConstants
} from '../../materialConstants.js';

export function createMaterialBufferWgsl({
  materialHooks = {},
  independentTextures = false,
  hasAnisotropyDirections = true,
  hasCoatNormals = false,
  hasSceneAlpha = true,
  hasTransmission = true, caustics = false,
  hasMetalness = true
}: {
  materialHooks?: MaterialShaderHooks;
  independentTextures?: boolean;
  hasSceneAlpha?: boolean;
  hasAnisotropyDirections?: boolean;
  hasCoatNormals?: boolean;
  hasTransmission?: boolean; caustics?: boolean;
  hasMetalness?: boolean;
} = {}) {
  // All terms are pure and already available at the atlas sample. Eager
  // predicates keep DXC from cloning short-circuit blocks at each call site.
  const textureAnd = materialHooks.graph?.textureLoop ? '&' : '&&';
  const textureOr = materialHooks.graph?.textureLoop ? '|' : '||';
  const texturePredicate = (value: string) => materialHooks.graph?.textureLoop ? '(' + value + ')' : value;
  const sharedTextureCoordinates = !!materialHooks.graph?.textureLoop && !independentTextures;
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
  const directionFlags = !!(materialHooks.graph || materialHooks.materialXNormals);
  const alphaModeAssignment = hasSceneAlpha
    ? '(*ma).alphaMode = i32(matData.alphaMode);'
    : '';
  const alphaModeResolution = hasSceneAlpha
    ? /* wgsl */ `
  if ((*ma).alphaMode == ${materialAlphaModeConstants.opaque}) {
    (*ma).alpha = 1.0;
  }
  else if ((*ma).alphaMode == ${materialAlphaModeConstants.mask}) {
    (*ma).alpha = select(0.0, 1.0, (*ma).alpha >= matData.alphaCutoff);
  }`
    : '(*ma).alpha = 1.0;';

  // The precomputed copy reads graph results evaluated at the integrator's shared
  // graph site (see materialGraphShaderIR), so the main path inlines one evaluator.
  const textureSource = /* wgsl */ `  if (USE_DIFFUSE_MAPS) {
    let diffuseMapIndex = i32(matData.diffuseMapIndex);
    if (diffuseMapIndex >= 0) {
      // TODO textureSample is not supported in compute shader.
      let diffuse = sampleMap(
        diffuseMapIndex, getMapUvSet(diffuseMapIndex, uv, uv1)
      );
      // Material factors from THREE / glTF are already linear. Only color
      // textures need decoding from their stored sRGB values.
      (*ma).baseColor *= decodeMapColor(diffuseMapIndex, diffuse.rgb);

      // Map alpha to transmission
      if (matData.mapAlphaUsage == ${mapAlphaUsageConstants.transmission}) {
        (*ma).transmissionWeight = 1.0 - diffuse.a;
      }
      else if (matData.mapAlphaUsage == ${mapAlphaUsageConstants.alpha}) {
        (*ma).alpha *= diffuse.a;
      }
    }
  }

  ${simpleTextureSample('alphaMap')}

  ${alphaModeResolution}

  ${simpleTextureSample('transmissionMap')}

  if (USE_METALLIC_ROUGHNESS_MAPS) {
    // Metallic roughness transmission map index
    let mrtMapIndex = i32(matData.mrtMapIndex);
    if (mrtMapIndex >= 0) {
      let metallicRoughness = sampleMap(
        mrtMapIndex, getMapUvSet(mrtMapIndex, uv, uv1)
      );
      (*ma).baseMetalness *= metallicRoughness.b;
      (*ma).specularRoughness *= metallicRoughness.g;
    }
  }

  ${simpleTextureSample('roughnessMap')}

  ${simpleTextureSample('metalnessMap')}

  ${thinFilmTextureSample()}

  ${simpleTextureSample('coatWeightMap')}

${hasCoatNormals ? /* wgsl */ `
  // Independent coat shading also applies when the coat has no normal map.
  (*ma).coatNormalEnabled = (*ma).coatWeight > 0.0 && (matData.normalMapIndex >= 0.0 || matData.coatNormalMapIndex >= 0.0);
` : ''}

  ${simpleTextureSample('coatRoughnessMap')}

  ${simpleTextureSample('fuzzColorMap')}

  ${simpleTextureSample('fuzzRoughnessMap')}

  ${simpleTextureSample('specularWeightMap')}

  ${simpleTextureSample('specularColorMap')}

${hasAnisotropyDirections ? /* wgsl */ `
  (*ma).anisotropyDirection = vec2f(1.0, 0.0);
  ${directionFlags ? `(*ma).anisotropyDirectionEnabled = select(0u, 1u, matData.specularAnisotropyRotation != 0.0)${materialHooks.materialXNormals ? " | select(0u, 2u, fract(matData.normalMapIndex) > 0.25)" : ""};` : "(*ma).anisotropyDirectionEnabled = matData.specularAnisotropyRotation != 0.0;"}
  (*ma).coatAnisotropyRotation = matData.coatAnisotropyRotation;
  if (USE_ANISOTROPY_MAPS && matData.anisotropyMapIndex >= 0.0) {
    let index = i32(matData.anisotropyMapIndex);
    let texel = sampleMap(index, getMapUvSet(index, uv, uv1));
    (*ma).specularAnisotropy *= texel.b;
    let direction = texel.rg * 2.0 - 1.0;
    if (dot(direction, direction) > 1e-4) { (*ma).anisotropyDirection = normalize(direction); }
    ${directionFlags ? (materialHooks.materialXNormals ? "(*ma).anisotropyDirectionEnabled |= 1u;" : "(*ma).anisotropyDirectionEnabled = 1u;") : "(*ma).anisotropyDirectionEnabled = true;"}
  }
  if (matData.specularAnisotropyModel > 0.5 && (*ma).specularAnisotropy > 0.0) {
    let native = gltf_anisotropy_to_openpbr(clamp((*ma).specularRoughness, 0.0, 1.0), (*ma).specularAnisotropy);
    (*ma).specularRoughness = native.x;
    (*ma).specularAnisotropy = native.y;
  }
  if (${directionFlags ? "((*ma).anisotropyDirectionEnabled & 1u) != 0u" : "(*ma).anisotropyDirectionEnabled"}) {
    let theta = matData.specularAnisotropyRotation;
    let d = (*ma).anisotropyDirection;
    (*ma).anisotropyDirection = vec2f(cos(theta)*d.x - sin(theta)*d.y, sin(theta)*d.x + cos(theta)*d.y);
  }

` : /* wgsl */ ``}
  // OpenPBR 1.1.1: coat refraction broadens all base microfacet lobes.
  // Keep the zero-coat / smooth-coat paths byte-identical.
`;
  const materialFunction = (name: string, evaluate: string) => {
    const source = /* wgsl */ `fn ${name}(
  ma: ptr<function, OpenPbrResolvedMaterial>,
  materialIndex: i32,
  uv: vec2f,
  uv1: vec2f,
  instanceIndex: i32,
  vertexColor: vec3f${materialHooks.graph?.coatNormal ? ", mx_target: ptr<function, SurfaceInteraction>" : materialHooks.graph ? ", mx_si: SurfaceInteraction" : ""}${name === 'getMaterialPrecomputed' ? ', mx_pre: MXResult' : ''}
)${materialHooks.graph ? " -> vec3f" : ""} {${materialHooks.graph?.coatNormal ? "\n  let mx_si = *mx_target;" : ""}${materialHooks.graph ? "\n  var mx_normal = mx_si.normal;" : ""}
  let matData = materialsBuffer[materialIndex];

  (*ma).baseColor = matData.color;
  (*ma).materialType = i32(matData.matType);
  (*ma).specularRoughness = matData.roughness;
  (*ma).baseMetalness = matData.metallic;
  (*ma).specularAnisotropy = clamp(matData.anisotropy, 0.0, 1.0);
  (*ma).emission = ${materialHooks.graph?.textureLoop && name === 'getMaterialPrecomputed' ? 'matData.emission' : 'getMaterialEmission(materialIndex, uv, uv1)'};
  (*ma).inside = false;
  (*ma).specularIor = matData.ior;
  (*ma).transmissionWeight = matData.transmission;
  (*ma).thinWalled = matData.thin > 0.5;
  (*ma).bevel = matData.bevel;
  (*ma).transmissionDispersionScale = matData.dispersion;
  (*ma).dispersionAbbeNumber = max(matData.dispersionAbbeNumber, 1e-6);
  (*ma).mediumExtinction = max(matData.mediumExtinction, vec3f(0.0));
  (*ma).mediumScattering = max(matData.mediumScattering, vec3f(0.0));
  (*ma).mediumAnisotropy = clamp(matData.mediumAnisotropy, -1.0, 1.0);
  (*ma).mediumType = select(0, 1, max(max((*ma).mediumExtinction.x, (*ma).mediumExtinction.y), (*ma).mediumExtinction.z) > 0.0);
  ${materialHooks.graph?.opacity ? `(*ma).alpha = ${name === 'getMaterialPrecomputed' && materialHooks.graph.precomputedOpacity ? materialHooks.graph.precomputedOpacity : 'mx_opacity(materialIndex,uv,uv1,mx_si.position,instanceIndex,matData.alpha,false)'};` : "(*ma).alpha = matData.alpha;"}
  ${alphaModeAssignment}

  (*ma).thinFilmThickness = matData.thinFilmThickness * 1000.0;
  (*ma).thinFilmIor = matData.thinFilmIor;
  (*ma).thinFilmWeight = select(0.0, clamp(matData.thinFilmWeight, 0.0, 1.0), HAS_THIN_FILM);
  (*ma).baseWeight = clamp(matData.baseWeight, 0.0, 1.0);
  (*ma).diffuseRoughness = clamp(matData.baseDiffuseRoughness, 0.0, 1.0);
  (*ma).specularWeight = max(matData.specularWeight, 0.0);
  (*ma).specularColor = max(matData.specularColor, vec3f(0.0));
  (*ma).subsurfaceWeight = select(0.0, clamp(matData.subsurfaceWeight, 0.0, 1.0), HAS_SUBSURFACE);
  (*ma).subsurfaceColor = max(matData.subsurfaceColor, vec3f(0.0));
  (*ma).transmissionColor = max(matData.transmissionColor, vec3f(0.0));
  (*ma).fuzzWeight = select(0.0, clamp(matData.fuzzWeight, 0.0, 1.0), HAS_FUZZ);
  (*ma).fuzzColor = max(matData.fuzzColor, vec3f(0.0));
  (*ma).fuzzRoughness = clamp(matData.fuzzRoughness, 0.0, 1.0);
  (*ma).coatWeight = select(0.0, clamp(matData.coatWeight, 0.0, 1.0), HAS_COAT);
  (*ma).coatColor = max(matData.coatColor, vec3f(0.0));
  (*ma).coatRoughness = clamp(matData.coatRoughness, ROUGHNESS_MIN, 1.0);
  (*ma).coatAnisotropy = clamp(matData.coatAnisotropy, 0.0, 1.0);
  (*ma).coatIor = max(matData.coatIor, 1.0);
  (*ma).coatDarkening = clamp(matData.coatDarkening, 0.0, 1.0);

${materialHooks.graph?.textureLoop && name === 'getMaterialPrecomputed' ? materialSurfaceTextures(hasCoatNormals, directionFlags, !!materialHooks.materialXNormals) + alphaModeResolution : textureSource}  ${evaluate}if ((*ma).coatWeight > 0.0 && (*ma).coatRoughness > 0.0) {
    let baseRoughness2 = (*ma).specularRoughness * (*ma).specularRoughness;
    let coatRoughness2 = (*ma).coatRoughness * (*ma).coatRoughness;
    (*ma).specularRoughness = mix((*ma).specularRoughness,
      pow(min(1.0, baseRoughness2 * baseRoughness2 + 2.0 * coatRoughness2 * coatRoughness2), 0.25), (*ma).coatWeight);
  }
  ${hasTransmission ? '' : /* wgsl */ `(*ma).transmissionWeight = 0.0;`}
  ${hasMetalness ? '' : /* wgsl */ `(*ma).baseMetalness = 0.0;`}
  let color = getInstanceColor(instanceIndex) * vertexColor;
  (*ma).baseColor *= color;
  if ((*ma).materialType == UNLIT) { (*ma).emission *= color; }

${caustics ? /* wgsl */ `  ${materialHooks.causticGraphFlags ? `// The half-unit address bit excludes authored graph-driven casters, even
  // when this hit has not installed its graph yet. A roughness sentinel keeps
  // all three partition predicates on the ordinary-PT side.
  (*ma).causticRoughness = select((*ma).specularRoughness, 1.0, (u32(matData._padding2 * 2.0) & 1u) != 0u);` : '(*ma).causticRoughness = (*ma).specularRoughness;'}
  (*ma).causticNormalMapped = matData.normalMapIndex >= 0.0;
` : ''}  (*ma).specularRoughness = clamp((*ma).specularRoughness, ROUGHNESS_MIN, 1.0);
  (*ma).baseMetalness = clamp((*ma).baseMetalness, 0.0, 1.0);
  let specularAlpha = openpbr_roughness_to_alpha((*ma).specularRoughness, (*ma).specularAnisotropy);
  (*ma).alphaX = specularAlpha.x;
  (*ma).alphaY = specularAlpha.y;${materialHooks.graph ? "\n  return mx_normal;" : ""}
}
`;
    return source;
  };
  return /* wgsl */ `

${hasAnisotropyDirections ? /* wgsl */ `fn gltf_anisotropy_to_openpbr(roughness: f32, strength: f32) -> vec2f {
  if (strength == 0.0) { return vec2f(roughness, 0.0); }
  let u = roughness * roughness;
  let a = u + (1.0 - u) * strength * strength;
  if (a == 0.0) { return vec2f(0.0); }
  return vec2f(pow((a*a + u*u) * 0.5, 0.25), clamp(1.0 - u/a, 0.0, 1.0));
}
` : /* wgsl */ ``}

fn sRGBToLinear(c: vec3f) -> vec3f {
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
${materialHooks.graph?.textureLoop ? `  // sampleMap's repeat footprint reaches only [-1,size]. Wrap its boundary texels.
  // Keep both axes in data flow: these pure integer choices are inlined at
  // every texture call, where scalar branches multiply DXC's control flow.
  let wrapped = select(select(coordinate, vec2i(0), coordinate >= size), size - vec2i(1), coordinate < vec2i(0));
  let p = select(clamp(coordinate, vec2i(0), size - vec2i(1)), wrapped, modes < vec2f(0.5));` : `  var p = clamp(coordinate, vec2i(0), size - vec2i(1));
  if (modes.x < 0.5) { p.x = ((coordinate.x % size.x) + size.x) % size.x; }
  if (modes.y < 0.5) { p.y = ((coordinate.y % size.y) + size.y) % size.y; }`}
  return ${independentTextures ? 'textureLoad(map[getMapLayer(idx)], p, 0)' : 'textureLoad(map, origin + p, getMapLayer(idx), 0)'};
}


fn getMaterialEmission(materialIndex: i32, uv: vec2f, uv1: vec2f) -> vec3f {
  let matData = materialsBuffer[materialIndex];
  var emission = matData.emission;
  if (USE_EMISSIVE_MAPS) {
    let emissiveMapIndex = i32(matData.emissiveMapIndex);
    if (emissiveMapIndex >= 0) {
      emission *= decodeMapColor(emissiveMapIndex, sampleMap(
        emissiveMapIndex, getMapUvSet(emissiveMapIndex, uv, uv1)
      ).rgb);
    }
  }
  if (USE_COAT_WEIGHT_MAPS && matData.matType == 0.0) {
    let coatWeightMapIndex = i32(matData.coatWeightMapIndex);
    if (coatWeightMapIndex >= 0) {
      let coatWeight = clamp(matData.coatWeight, 0.0, 1.0) * sampleMap(
        coatWeightMapIndex, getMapUvSet(coatWeightMapIndex, uv, uv1)
      ).r;
      emission *= mix(vec3f(1.0), sqrt(max(matData.coatColor, vec3f(0.0))), coatWeight);
    }
  }
  return emission;
}

// OpenPBR 1.1.1: RMS-preserving GGX anisotropy, shared by base and coat.
fn openpbr_roughness_to_alpha(roughness: f32, anisotropy: f32) -> vec2f {
  let alpha = roughness * roughness;
  let alphaMin = ROUGHNESS_MIN * ROUGHNESS_MIN;
  if (anisotropy == 0.0) { return vec2f(max(alphaMin, alpha)); }
  let complement = 1.0 - anisotropy;
  let alphaT = alpha * sqrt(2.0 / (1.0 + complement * complement));
  return max(vec2f(alphaMin), vec2f(alphaT, complement * alphaT));
}

fn getInstanceColor(instanceIndex: i32) -> vec3f {
  if (instanceIndex < 0) { return vec3f(1.0); }
  return instancesBuffer[instanceIndex * ${INSTANCE_VEC4_STRIDE} + 9].xyz;
}

${materialHooks.environment ?? ''}${materialHooks.materialXNormals ? materialXNormalDeclarations() + '\n' : ''}${materialHooks.graph ? materialHooks.graph.declarations + '\n' : ''}${materialFunction('getMaterial', materialHooks.graph?.evaluate ?? '')}${materialHooks.graph?.precomputed !== undefined ? '\n' + materialFunction('getMaterialPrecomputed', materialHooks.graph.precomputed) : ''}
fn getMatNormal(materialIndex: i32, uv: vec2f, normal: vec3f, dp1: vec3f, dp2: vec3f, duv1: vec2f, duv2: vec2f) -> vec3f {
  let matData = materialsBuffer[materialIndex];
  let normalMapIndex = i32(matData.normalMapIndex);
  if (normalMapIndex >= 0${materialHooks.materialXNormals ? " && fract(matData.normalMapIndex) < 0.25" : ""}) {
    // http://www.thetenthplanet.de/archives/1180
    // TODO use tangent attribute
    // Compute co-tangent and co-bitangent vectors
    let dp2perp = cross(dp2, normal);
    let dp1perp = cross(normal, dp1);
    var dpdu = dp2perp * duv1.x + dp1perp * duv2.x;
    var dpdv = dp2perp * duv1.y + dp1perp * duv2.y;
    let gradientLengthSquared = max(dot(dpdu, dpdu), dot(dpdv, dpdv));
    if (gradientLengthSquared > 1e-12) {
      let invmax = inverseSqrt(gradientLengthSquared);
      dpdu *= invmax;
      dpdv *= invmax;
    }
    else {
      // Generated/triplanar UVs have no per-vertex UV derivatives. Build a
      // stable fallback basis instead of normalizing two zero vectors.
      let referenceAxis = select(
        vec3f(0.0, 1.0, 0.0),
        vec3f(0.0, 0.0, 1.0),
        abs(normal.z) < 0.999
      );
      dpdu = normalize(cross(referenceAxis, normal));
      dpdv = cross(normal, dpdu);
    }

    var n = 2.0 * sampleMap(normalMapIndex, uv).rgb - 1.0;
    n = normalize(vec3(n.xy * matData.normalMapScale, n.z));

    let tbn = mat3x3(dpdu, dpdv, normal);

    return normalize(tbn * n);
  } else {
    return normal;
  }
}
`;
}

const materialBufferWgsl = createMaterialBufferWgsl();

export default materialBufferWgsl;
