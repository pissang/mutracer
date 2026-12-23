import {filmWavelengthsWgsl} from './openPbrLobes.wgsl.js';
import {simpleTextureSample} from '../../materialTextureSlots.js';

// A shadow connection must fit the same traversal and scattering limits as
// its continuation. Null coverage costs an event but no scattering depth.
export const shadowBudget = /* wgsl */ `shadowLimits = vec2i(eventLimit - event - 1,
      select(eventLimit, bounceLimit - depth, isNotTransparent));
    `;

export const transparentShadowWgsl = /* wgsl */ `
// Straight transmission skips roulette only at the current vertex.
var<private> passedStraightPane: bool;
var<private> shadowLimits: vec2i;
var<private> shadowRemaining: vec2i;
var<private> shadowThroughput: vec3f;

// Match the continuation's medium on the outgoing side of a solid boundary.
// While a ray is inside a participating medium its next event can be a
// volume collision, so a chain of surface transmissions is insufficient.
fn beginShadowConnection(medium: i32, id: i32, boundary: bool, entering: bool, meshEmitter: bool) {
  var outside = medium == 0;
  if (boundary) {
    outside = !entering && (outside || medium == id + 1);
  }
  shadowThroughput = vec3f(1);
  // Analytic hits and misses resolve before the next shade. A mesh
  // emitter instead needs a live surface vertex for the competing BSDF hit.
  // One visibility query per receiver, after candidate selection.
  if (meshEmitter) { shadowLimits -= vec2i(1); }
  shadowRemaining = select(vec2i(-1), shadowLimits, outside);
}

fn endShadowConnection() -> vec3f {
  // A null alpha hit can be visited after the last sheet in BVH order.
  let crossedPane = shadowRemaining.y >= 0 && shadowRemaining.y < shadowLimits.y;
  let exhausted = crossedPane && shadowRemaining.x < 0;
  shadowRemaining = vec2i(0); // Catcher and other binary visibility queries.
  return select(shadowThroughput, vec3f(0), exhausted);
}

// Squared angular width of two refractions, using the thin-sheet
// approximation (Kulla and Conty, Imageworks, p. 40). The singular-lobe tolerance matches
// Cycles 5.2. Keep visibly rough, near-index-matched reflections on GGX.
fn smoothSheet(roughness: f32, eta: f32) -> bool {
  if (roughness == 0.0) { return true; }
  let width = roughness * roughness * (eta - 0.5);
  return 3.4 * width * width * (eta - 1.0) <= 2e-10 * eta * eta * eta;
}

fn isStraightPane(id: i32) -> bool {
  if (SPECTRAL || rtUniform.lightWeightTotal <= 0.0) {
    return false;
  }
  if (materialsBuffer[id].thin <= 0.5 || materialsBuffer[id].transmission <= 0.0 ||
      materialsBuffer[id].roughness > 0.01) { return false; }
  let m = materialsBuffer[id];
  // A smooth coat on a fully transmitting substrate has no diffuse
  // darkening term. Other coated mixtures need the full layered BSDF.
  if (HAS_COAT && m.coatWeight > 0.0 && (m.coatRoughness > ROUGHNESS_MIN ||
      m.transmission != 1.0 || m.transmissionMapIndex >= 0.0)) { return false; }
  // A graph, normal map or projected texture can change the local response.
  return m._padding1 == 0.0 && m.anisotropyMapIndex < 0.0 && m.anisotropy == 0.0 &&
      i32(m.matType) == STANDARD && m.ior >= 1.0 && m.doubleSided > 0.5 &&
      smoothSheet(m.roughness, m.ior) && m.transmission <= 1.0 &&
      m.alpha == 1.0 && m.metallic == 0.0 && m.bevel == 0.0 && m.dispersion == 0.0 &&
      m.specularWeight == 1.0 && all(m.specularColor == vec3f(1)) &&
      m.fuzzWeight == 0.0 && m.thinFilmMapIndex < 0.0 &&
      m.subsurfaceWeight == 0.0 && all(m.emission == vec3f(0)) &&
      all(m.mediumExtinction == vec3f(0)) && all(m.mediumScattering == vec3f(0)) &&
      m.normalMapIndex < 0.0 && (m.transmissionMapIndex < 0.0 || m.uvProjection == 0.0) &&
      m.diffuseMapIndex < 0.0 && m.coatNormalMapIndex < 0.0 && m.coatRoughnessMapIndex < 0.0 &&
      m.alphaMapIndex < 0.0 && m.mrtMapIndex < 0.0 && m.emissiveMapIndex < 0.0 &&
      m.metalnessMapIndex < 0.0 && m.specularWeightMapIndex < 0.0 &&
      m.specularColorMapIndex < 0.0 && m.coatWeightMapIndex < 0.0 &&
      m.displacementMapIndex < 0.0 && m.roughnessMapIndex < 0.0;
}

// Use the material sampler's UV set, transform and channel on visibility rays.
fn paneWeight(id: i32, index: vec3i, bary: vec3f) -> f32 {
  let matData = materialsBuffer[id];
  if (!USE_TRANSMISSION_MAPS || matData.transmissionMapIndex < 0.0) { return matData.transmission; }
  var sheet: OpenPbrResolvedMaterial;
  sheet.transmissionWeight = matData.transmission;
  let ma = &sheet;
  var uv = vec2f(0);
  var uv1 = vec2f(0);
  if (USE_UV) {
    uv = (bary.x * vertexUv(index.x) + bary.y * vertexUv(index.y) + bary.z * vertexUv(index.z)) * matData.uvScale;
    if (USE_UV1) {
      uv1 = (bary.x * vertexUv1(index.x) + bary.y * vertexUv1(index.y) + bary.z * vertexUv1(index.z)) * matData.uvScale;
    }
  }
  ${simpleTextureSample('transmissionMap', 'wgsl')}
  return clamp(sheet.transmissionWeight, 0.0, 1.0);
}

// The sheet model requires the shading and geometric normals to agree.
// Use the same tolerance on the interpolated normal in both traversals.
fn flatPane(face: vec3f, shading: vec3f) -> bool {
  return abs(dot(face, shading)) >= 0.999999;
}

fn straightPaneHit(si: ptr<function, SurfaceInteraction>, path: ptr<function, Path>) -> bool {
  return !(*path).fromEye && (*si).hit && (*si).mediumType == 0 &&
      isStraightPane((*si).materialIndex) && flatPane((*si).faceNormal, (*si).vertexNormal);
}

struct PaneResponse {
  reflected: vec3f,
  transmitted: vec3f,
}

// Evaluate the two discrete outcomes of the OpenPBR dielectric. Coat
// passage is one-sided on transmission and two-sided on reflection.
fn paneResponse(id: i32, cosine: f32, ior: f32) -> PaneResponse {
  let m = materialsBuffer[id];
  var sheet: OpenPbrResolvedMaterial;
  sheet.thinWalled = true;
  sheet.transmissionColor = m.transmissionColor;
  var exterior = 1.0;
  var coat = 0.0;
  var passage = vec3f(1);
  if (HAS_COAT && m.coatWeight > 0.0) {
    sheet.coatWeight = clamp(m.coatWeight, 0.0, 1.0);
    sheet.coatColor = m.coatColor;
    sheet.coatIor = max(m.coatIor, 1.0);
    exterior = mix(1.0, sheet.coatIor, sheet.coatWeight);
    coat = sheet.coatWeight * openpbr_coat_energy(sheet, cosine);
    passage = openpbr_coat_passage(sheet, cosine);
  }
  let eta = min(exterior, ior) / max(exterior, ior);
  var fresnel = vec3f(openpbr_dielectric_fresnel(cosine, eta));
  if (HAS_THIN_FILM && m.thinFilmWeight > 0.0) {
    let wavelengths = ${filmWavelengthsWgsl};
    let thickness = 1000.0 * m.thinFilmThickness;
    let weight = openpbr_thin_film_presence(thickness, clamp(m.thinFilmWeight, 0.0, 1.0));
    for (var i = 0u; i + 1u < rtUniform.loopUnrollGuard; i++) {
      let film = openpbr_thin_film_reflectance_channel(cosine, wavelengths[i],
          thickness, exterior, m.thinFilmIor, vec2f(ior, 0));
      fresnel[i] = mix(fresnel[i], film, weight);
    }
  }
  let reflected = openpbr_thin_wall_reflection_coefficient(fresnel, 1.0);
  let scale = passage * (1.0 - coat);
  return PaneResponse(vec3f(coat) + reflected * scale * passage,
      (vec3f(1) - reflected) * scale * openpbr_final_transmission_tint(sheet, cosine, ior));
}

// Split the material into an opaque dielectric and a transmitting sheet.
// The branch probability cancels the mixture weight. The opaque branch
// retains its own NEE, diffuse response and single-interface reflection.
fn sampleStraightPane(si: ptr<function, SurfaceInteraction>, path: ptr<function, Path>,
    transmission: f32) -> bool {
  let weight = clamp(transmission, 0.0, 1.0);
  if (!(*path).hitLight && weight < 1.0 && hashedSample(4u) >= weight) {
    return false;
  }
  let id = (*si).materialIndex;
  let ior = materialsBuffer[id].ior;
  let n = (*si).faceNormal;
  let dir = (*path).ray.d;
  let cosine = min(abs(dot(n, dir)), 1.0);
  let origin = (*path).ray.o;
  let response = paneResponse(id, cosine, ior);
  let reflection = max(response.reflected.r, max(response.reflected.g, response.reflected.b));
  let probability = select(reflection, min(reflection, 0.9999), any(response.transmitted > vec3f(0)));
  // An analytic hit ends scattering but leaves the straight segment open
  // for farther lamps and the sky. Integrate transmission deterministically
  // in that case, without starting a reflection behind the light.
  if (!(*path).hitLight && sample1D(bounceDim(BSDF_LOBE)) < probability) {
    (*path).beta *= response.reflected / probability;
    let outgoing = reflect(dir, n);
    (*path).ray = makeRay(offsetSurfaceRay((*si).position, n, outgoing, origin), outgoing);
    (*path).scatteringIsDelta = true;
    (*path).scatteringPdf = 1.0;
    (*path).isNextRefraction = false;
  } else {
    if ((*path).hitLight) {
      (*path).beta *= weight * response.transmitted;
    } else {
      (*path).beta *= response.transmitted / (1.0 - probability);
    }
    if (all((*path).beta == vec3f(0))) { (*path).abort = true; return true; }
    // Keep the scattering origin for emitter distance, solid-angle PDFs and
    // grounded backgrounds. Advance only the segment start, including its
    // tie breaker, so analytic hits before the pane cannot be counted twice.
    (*path).ray = continueAlpha((*path).ray, *si);
    passedStraightPane = true;
  }
  return true;
}

// Both BVH traversal and hardware ray queries can visit sheets out of order.
// Only accepted straight transmissions commute, all other hits block light.
fn shadowPaneEligible(pane: i32) -> bool {
  return all(shadowRemaining > vec2i(0)) && isStraightPane(pane);
}

fn transmitShadowPane(pane: i32, index: vec3i, hitBarycentric: vec3f,
    hitNormal: vec3f, w2l: mat4x4f, direction: vec3f) -> bool {
  let normalMatrix = transpose(mat3x3f(w2l[0].xyz, w2l[1].xyz, w2l[2].xyz));
  let face = normalize(normalMatrix * hitNormal);
  let shading = hitBarycentric.x * vertexNormal(index.x) +
    hitBarycentric.y * vertexNormal(index.y) + hitBarycentric.z * vertexNormal(index.z);
  if (!flatPane(face, normalize(normalMatrix * normalize(shading)))) { return false; }
  let cosine = min(1.0, abs(dot(direction, face)));
  let ior = materialsBuffer[pane].ior;
  let weight = paneWeight(pane, index, hitBarycentric);
  if (weight <= 0.0) { return false; }
  shadowThroughput *= weight * paneResponse(pane, cosine, ior).transmitted;
  shadowRemaining -= vec2i(1);
  return true;
}
`;

export const transparentShadowHit = /* wgsl */ `let material = i32(unpackMaterialIndex(bitcast<i32>(insData.z)).x);
  let pane = triangleMaterial(material, triangleIndex);
  if (!shadowPaneEligible(pane) || !transmitShadowPane(pane, index, hitBarycentric, hitNormal, w2l, ray.d)) { return true; }
  tMax = shadowRayTMax;`;
