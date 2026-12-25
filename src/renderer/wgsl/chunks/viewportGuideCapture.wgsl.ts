import {MIN_METALNESS_FOR_VIRTUAL_IMAGE, SPECULAR_GUIDE_ROUGHNESS_RANGE} from '../../denoisingGuidePolicy.js';
import {viewportGuideRule, viewportRecordVectors} from '../../guideLayout.js';

// Observe the spatial walk in the same invocation. No intersection, random
// draw or BSDF selection belongs in the viewport encoder.
export function viewportGuideCapture(hasCoatNormals: boolean) {
  return /* wgsl */ `
// Source-over promotes the front branch to full alpha after the primary hit.
var<private> primaryGuideAlpha: f32;
var<private> captureGuide: bool;
var<private> guideMaterial: ViewportReflectance;
var<private> projectInterface: i32;
var<private> projectionOrigin: vec3f;
var<private> projectionShare: f32;
var<private> projectionNormal: vec3f;
var<private> slabThickness: f32;

fn guidePixelCount() -> u32 {
  let size = vec2u(rtUniform.outputSize);
  return size.x * size.y;
}

fn guideRecordIndex(idx: u32) -> u32 {
  return guidePixelCount() + ${viewportRecordVectors}u * idx;
}

fn emptyGuideMaterial() -> ViewportReflectance {
  return ViewportReflectance(vec3f(0.0), vec3f(0.0), 1.0);
}

fn beginGuideCapture() {
  captureGuide = rtUniform.reflectedMetalGuides == ${viewportGuideRule}u;
  guideMaterial = emptyGuideMaterial();
  projectInterface = 0;
}

fn sharpGuideMirror(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>) -> bool {
  return (*ma).materialType == STANDARD && (*ma).baseMetalness > ${MIN_METALNESS_FOR_VIRTUAL_IMAGE} &&
    (*ma).specularWeight > 0.0 && (*ma).fuzzWeight == 0.0 &&${hasCoatNormals ? ' !(*ma).coatNormalEnabled &&' : ''}
    (*ma).specularRoughness <= ${SPECULAR_GUIDE_ROUGHNESS_RANGE[0]} && alignedGuidePlane(si, ma);
}

// The shared spatial walk decides whether the guide continues. Record
// the local contribution too when only part of it follows the bounce.
fn captureOpaqueGuide(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>,
    view: vec3f, weight: f32) {
  beginGuideCapture();
  if (!captureGuide) { return; }
  captureGuideHit(si, ma, view, 1.0 - weight, vec3f(1.0));
  if (pixelSampleIndex == rtUniform.sampleSequenceOffset && sharpGuideMirror(si, ma)) {
    projectInterface = -((*si).instanceIndex + 1);
    projectionOrigin = (*si).position;
    projectionNormal = (*si).normal;
    projectionShare = 1.0;
  }
}

// Weight each branch by its potential parallax relative to the interface.
// A nearby transmitted surface can move almost with the interface while a
// distant reflection needs a substantially different reprojection.
fn preferReceiver(hit: vec3f, previous: vec4f) -> bool {
  if (previous.w == 0.0) { return true; }
  let eye = distance(cameraUniform.viewInv[3].xyz, projectionOrigin);
  let a = distance(hit, projectionOrigin);
  let b = distance(previous.xyz, projectionOrigin);
  let score = projectionShare * a * (eye + b);
  let other = (1.0 - projectionShare) * b * (eye + a);
  return score > other || (score == other && projectInterface > 0);
}

// Apply exactly the spatial walk's local share and accumulated tint. A miss
// contributes no surface reflectance and leaves the residual roughness at one.
fn captureGuideHit(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>,
    view: vec3f, share: f32, tint: vec3f) {
  if (share > 0.0) {
    let r = aovViewportReflectance(*ma, clamp(abs(dot((*si).normal, view)), 0.0, 1.0));
    guideMaterial.diffuse += share * tint * r.diffuse;
    guideMaterial.specular += share * tint * r.specular;
    guideMaterial.roughness += share * (r.roughness - 1.0);
  }
  if (projectInterface != 0) { captureReceiver(si, ma, view); }
}

fn captureReceiver(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>, view: vec3f) {
  if (sharpGuideSheet(si, ma)) { return; }
  if (projectInterface == (*si).instanceIndex + 1 && isClearGuideDielectric(ma)) {
    // Keep walking to the real receiver behind a parallel slab. The second
    // interface is already visited by the spatial path.
    if (slabThickness != 0.0 || !sharpGuideInterface(si, ma) ||
        !parallelGuideNormals(projectionNormal, (*si).normal)) {
      projectInterface = 0;
    } else {
      slabThickness = abs(dot(projectionOrigin - (*si).position, projectionNormal));
    }
    return;
  }
  let i = guideRecordIndex(samplingPixel.x + samplingPixel.y * u32(rtUniform.outputSize.x));
  if ((slabThickness == 0.0 || dot(view, projectionNormal) > 0.0) && preferReceiver((*si).position, outNormal[i])) {
    // Store slab thickness in the existing record. A negative second lane
    // marks two packed barycentrics used for deforming receivers.
    var bary = max((*si).barycentrics, vec2f(0.0));
    if (slabThickness > 0.0) {
      bary = vec2f(bitcast<f32>(pack2x16unorm(bary)), -slabThickness);
    }
    outNormal[i] = vec4f((*si).position, f32(projectInterface));
    outNormal[i + 1u] = vec4f(bary, bitcast<f32>((*si).triangleIndex), bitcast<f32>((*si).instanceIndex));
  }
  projectInterface = 0;
}

fn accumulateGuideMaterial(idx: u32) {
  if (!captureGuide) { return; }
  let i = guideRecordIndex(idx);
  // Negative count distinguishes captured sums from the first-hit fallback.
  // A later lens sample can be the first one that follows a receiver.
  let dr = vec4f(guideMaterial.diffuse, guideMaterial.roughness);
  let sc = vec4f(guideMaterial.specular, -1.0);
  let previous = outAlbedo[i + 1u];
  outAlbedo[i] = select(dr, outAlbedo[i] + dr, previous.w < 0.0);
  outAlbedo[i + 1u] = select(sc, previous + sc, previous.w < 0.0);
}
`;
}

// The deferred kernel already receives the sampled spatial albedo/normal.
// Carry the separate material channels in one additional viewport-only vec4.
export const deferredViewportCapture = /* wgsl */ `
fn pendingMaterialIndex(idx: u32) -> u32 {
  return ${1 + viewportRecordVectors}u * guidePixelCount() + idx;
}

fn storeGuideMaterial(idx: u32) {
  let r = guideMaterial;
  outAlbedo[pendingMaterialIndex(idx)] = bitcast<vec4f>(vec4u(
    pack2x16float(r.diffuse.xy), pack2x16float(vec2f(r.diffuse.z, r.roughness)),
    pack2x16float(r.specular.xy), pack2x16float(vec2f(r.specular.z, 0.0))));
}

fn loadGuideMaterial(idx: u32) {
  let p = bitcast<vec4u>(outAlbedo[pendingMaterialIndex(idx)]);
  let dr = unpack2x16float(p.y);
  guideMaterial = ViewportReflectance(vec3f(unpack2x16float(p.x), dr.x),
    vec3f(unpack2x16float(p.z), unpack2x16float(p.w).x), dr.y);
}
`;

export const pairedViewportCapture = /* wgsl */ `
var<private> otherMaterial: ViewportReflectance;

fn mixGuideMaterial(share: f32) {
  guideMaterial.diffuse = mix(guideMaterial.diffuse, otherMaterial.diffuse, share);
  guideMaterial.specular = mix(guideMaterial.specular, otherMaterial.specular, share);
  guideMaterial.roughness = mix(guideMaterial.roughness, otherMaterial.roughness, share);
}

fn captureDielectricGuide(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>) {
  beginGuideCapture();
  // A null boundary transmits directly without scheduling a second lobe.
  if (captureGuide && (*ma).specularIor == 1.0 && sharpGuideInterface(si, ma) &&
      pixelSampleIndex == rtUniform.sampleSequenceOffset) {
    projectInterface = (*si).instanceIndex + 1;
    projectionNormal = (*si).normal;
    projectionOrigin = (*si).position;
    projectionShare = 1.0;
  }
}

// In the fused kernel the complementary branch runs before the sampled one.
// In the deferred kernel the order is reversed. Compare the same two candidates
// in either order, using the sign of the interface ID for the optical event.
fn projectGuideBranch(task: GuideTask, sampled: bool) {
  projectInterface = 0;
  if (pixelSampleIndex != rtUniform.sampleSequenceOffset) { return; }
  let transmit = (task.weight > 0.0) != sampled;
  let share = select(abs(task.weight), 1.0 - abs(task.weight), sampled);
  if (task.mode == REPLAY_BOTH && (share < 0.5 || (share == 0.5 && !transmit))) { return; }
  projectInterface = select(-1, 1, transmit) * (task.instance + 1);
  projectionOrigin = task.origin;
  projectionShare = share;
  projectionNormal = task.initialNormal;
  slabThickness = 0.0;
}
`;
