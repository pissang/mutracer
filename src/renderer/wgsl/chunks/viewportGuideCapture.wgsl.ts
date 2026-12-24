import {viewportGuideRule, viewportRecordVectors} from '../../guideLayout.js';

// Observe the spatial walk in the same invocation. No intersection, random
// draw or BSDF selection belongs in the viewport encoder.
export const viewportGuideCapture = /* wgsl */ `
var<private> captureGuide: bool;
var<private> guideMaterial: ViewportReflectance;
var<private> otherMaterial: ViewportReflectance;
var<private> projectSheet: i32;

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

fn beginGuideCapture(eligible: bool) {
  captureGuide = eligible && rtUniform.reflectedMetalGuides == ${viewportGuideRule}u;
  guideMaterial = emptyGuideMaterial();
  projectSheet = 0;
}

fn capturePrimaryGuide(si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>, eligible: bool) {
  beginGuideCapture(eligible);
  // A null boundary transmits directly without scheduling a second lobe.
  if (captureGuide && (*ma).specularIor == 1.0 && sharpGuideSheet(si, ma) &&
      pixelSampleIndex == rtUniform.sampleSequenceOffset) { projectSheet = (*si).instanceIndex + 1; }
}

fn captureGuideBranch(task: GuideTask, replay: bool) {
  guideMaterial = emptyGuideMaterial();
  projectSheet = 0;
  if (task.mode != REPLAY_BOTH || pixelSampleIndex != rtUniform.sampleSequenceOffset) { return; }
  let transmit = (task.weight > 0.0) != replay;
  let share = select(abs(task.weight), 1.0 - abs(task.weight), replay);
  if (share > 0.5 || (share == 0.5 && transmit)) {
    projectSheet = select(-1, 1, transmit) * (task.instance + 1);
  }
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
  // Only sharp thin sheets admit a straight or tangent-plane projection.
  // Store the first receiver of the dominant branch, including its barycentrics
  // for deforming geometry. The sign identifies reflected images.
  if (projectSheet != 0 && !sharpGuideSheet(si, ma)) {
    let i = guideRecordIndex(samplingPixel.x + samplingPixel.y * u32(rtUniform.outputSize.x));
    outNormal[i] = vec4f((*si).position, f32(projectSheet));
    outNormal[i + 1u] = vec4f((*si).barycentrics, bitcast<f32>((*si).triangleIndex), bitcast<f32>((*si).instanceIndex));
    projectSheet = 0;
  }
}

fn mixGuideMaterial(share: f32) {
  guideMaterial.diffuse = mix(guideMaterial.diffuse, otherMaterial.diffuse, share);
  guideMaterial.specular = mix(guideMaterial.specular, otherMaterial.specular, share);
  guideMaterial.roughness = mix(guideMaterial.roughness, otherMaterial.roughness, share);
}

fn accumulateGuideMaterial(idx: u32) {
  if (!captureGuide) { return; }
  let i = guideRecordIndex(idx);
  // Negative count distinguishes captured sums from the first-hit fallback.
  // A later lens sample can be the first one that sees glass.
  let dr = vec4f(guideMaterial.diffuse, guideMaterial.roughness);
  let sc = vec4f(guideMaterial.specular, -1.0);
  let previous = outAlbedo[i + 1u];
  outAlbedo[i] = select(dr, outAlbedo[i] + dr, previous.w < 0.0);
  outAlbedo[i + 1u] = select(sc, previous + sc, previous.w < 0.0);
}
`;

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
