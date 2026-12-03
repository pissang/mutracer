import type {PathGuidingShaderOptions} from '../pathGuiding.wgsl.js';
import {queryState, pendingSceneQueryRef} from './queryPoints.wgsl.js';
// Next-event estimation with resampled importance sampling over the light
// candidates, followed by BSDF (or phase function) sampling, as described in
// http://www.pbr-book.org/3ed-2018/Light_Transport_I_Surface_Reflection/Direct_Lighting.html#EstimatingtheDirectLightingIntegral
export function createSampleMaterialWgsl(hasAnisotropyDirections = true, hasCoatNormals = false, caustics = false, researchContribution = '',photonMapping=false, channelIndependentRis=false, sharedGraphEmission=false, queryPoints=false, earlyScattering=false, radianceOutputs=false, guidingOptions?: PathGuidingShaderOptions) {
  earlyScattering &&= queryPoints;
  const cacheBounce = guidingOptions?.radianceCache;
  const cacheTail = cacheBounce && guidingOptions?.cacheTail;
  const cacheTrainDepth = cacheTail && guidingOptions?.cacheTrainDepth;
  const cacheSpread = cacheBounce && guidingOptions?.cacheSpread !== undefined;
  const pathGuiding = cacheBounce ? undefined : guidingOptions;
  const vmf = pathGuiding?.distribution === 'vmf';
  const training = !!pathGuiding && pathGuiding.fixedBin === undefined;
  const candidates = training && vmf && !!pathGuiding?.candidates;
  const target = vmf && !!pathGuiding?.target;
  const kappaPrior = target && (pathGuiding.kappaPrior ?? 0) > 0;
  const bsdfMis = !!pathGuiding?.bsdfMis;
  const indirectTraining = training && !!pathGuiding?.indirectTraining;
  const pendingQuery = pendingSceneQueryRef(earlyScattering);
  const continuation: Record<string, string> = {originalFace: 'vec3f', ndv1: 'f32', ffnormal: 'vec3f', mediumSampled: 'bool'};
  if (earlyScattering) { continuation.scattering = 'ScatteringWork'; continuation.discrete = 'bool'; }
  else { continuation.prepared = 'OpenPbrPreparedBsdf'; }
  if (cacheBounce) continuation.cacheEligible = 'bool';
  const state = queryState(queryPoints, 'MaterialQueryState', 'materialQueryState', continuation, queryPoints);
  const {originalFace, ndv1, ffnormal, mediumSampled} = state.refs;
  const prepared = earlyScattering ? 'prepared' : state.refs.prepared;
  const discrete = `!${prepared}.material.thinWalled &
      (abs(${prepared}.material.relativeIor - 1.0) <= 1e-6) &
      (${prepared}.probabilities[OPENPBR_LOBE_TRANSMISSION] >= 1.0 - 1e-6)`;
  const scatter = `sampleScattering(si, *ma, ${prepared}, path, ${ffnormal}, !${mediumSampled}${queryPoints ? earlyScattering ? ', false' : ', resume' : ''})`;
  return state.declarations + /* wgsl */ `

struct ShadowRayWork {
  ray: Ray,
  maxDistance: f32,
  triangleIndex: i32,
  contribution: vec3f,
${radianceOutputs ? `  radianceSpecular: vec3f,
` : ''}  // RIS target of the candidate. The discrete light-selection PMF is excluded
  // and represented by the candidate's unbiased contribution weight instead.
  risTarget: f32,
  lightSelectionPmf: f32,
  valid: bool,
}

fn finishDirectLight(
  si: ptr<function, SurfaceInteraction>,
  ma: OpenPbrResolvedMaterial,
  path: ptr<function, Path>,
  ffnormal: vec3f,
  isSurface: bool,
  lightSample: LightSampleRec,
  f: vec3f,
${radianceOutputs ? `  fSpecular: vec3f,
` : ''}  scatteringPdf: f32,
  shadowWork: ptr<function, ShadowRayWork>
) -> bool {
  (*shadowWork).valid = false;
  (*shadowWork).lightSelectionPmf = 0.0;
  (*shadowWork).risTarget = 0.0;
  var Li = lightSample.emission;

  let lightDir = lightSample.direction;${caustics ? /* wgsl */ `
  if(isSurface&&isCausticSpecular(ma)){
    var connection=*path;
    causticAdvance(&connection,ma,dot(ffnormal,lightDir)<0.0,true);
    if(causticHitOwned(connection,lightSample.sourceType!=0u,true)){return false;}
  }` : ''}
  let viewDir = -(*path).ray.d;
  let lightPdf = lightSample.pdf;
  let lightSelectionPmf = lightSample.selectionPmf;
  // Keep direct-light culling consistent with the two-sided BSDF evaluation.
  // The raw imported normal can point away from the camera on interior walls.
  ${hasCoatNormals ? /* wgsl */ `var cosThetaL = dot(ffnormal, lightDir);
  if (isSurface && ma.coatNormalEnabled) { cosThetaL = dot(ma.geometricNormal, lightDir); }` : 'let cosThetaL = dot(ffnormal, lightDir);'}

  if ((lightPdf <= 0.0) | (lightSelectionPmf <= 0.0) |
      (max(max(Li.x, Li.y), Li.z) <= 0.0)) {
    return false;
  }

  if ((scatteringPdf <= 0.0) | (max(max(f.x, f.y), f.z) <= 0.0)) {
    return false;
  }

  var lightRay: Ray;
  var shadowOrigin = (*si).position;
  if (isSurface && dot((*si).faceNormal, lightDir) * dot((*si).faceNormal, (*path).ray.d) > 0.0) {
    // A connection through the interface must see an occluder touching its far side.
    shadowOrigin -= lightDir * surfaceRayRoundoff((*si).position, (*path).ray.o);
  } else if (isSurface) {
    shadowOrigin = offsetSurfaceRay((*si).position, (*si).faceNormal, lightDir, (*path).ray.o);
    let shadowTerminatorCutoff = 0.1;
    var normalLight = dot((*si).normal, lightDir);
${hasCoatNormals ? /* wgsl */ `    if (ma.coatNormalEnabled) { normalLight = dot((*si).faceNormal, lightDir); }` : ''}
    let geometricNormal = select(
      (*si).faceNormal,
      -(*si).faceNormal,
      normalLight < 0.0
    );
    normalLight = abs(normalLight);
    let geometricLight = dot(geometricNormal, lightDir);
    let offsetAmount = select(
      clamp(1.0 - geometricLight / shadowTerminatorCutoff, 0.0, 1.0),
      clamp(
        2.0 - (geometricLight + normalLight) / shadowTerminatorCutoff,
        0.0,
        1.0
      ),
      normalLight < shadowTerminatorCutoff
    );
    shadowOrigin += (*si).shadowOffset * offsetAmount;
  }
  // Falcor offsets sampled emissive positions along the light normal, then
  // derives the visibility ray from that offset endpoint. Without the target
  // offset, our any-hit traversal sees the sampled light triangle itself and
  // rejects virtually every emissive NEE sample as occluded.
  var visibilityDirection = lightDir;
  var visibilityDistance = lightSample.dist - dot(shadowOrigin - (*si).position, lightDir);
  if (lightSample.sourceType == 1u) {
    let lightEndpoint =
      (*si).position + lightSample.direction * lightSample.dist;
    let offsetLightEndpoint = offsetSurfaceRay(lightEndpoint, lightSample.normal, -lightDir, (*si).position);
    let toOffsetLight = offsetLightEndpoint - shadowOrigin;
    visibilityDistance = length(toOffsetLight);
    visibilityDirection = normalize(toOffsetLight);
  }
  initRay(&lightRay, shadowOrigin, visibilityDirection);

  // The continuation of a surface transmission sees the displayed background.
  // Evaluate that same endpoint for the environment proposal, so both MIS
  // strategies estimate the same radiance even for a separate/grounded skybox.
  if (isSurface & (cosThetaL < 0.0) & (lightSample.sourceType == 0u)) {
    let background = sampleSceneBackground(lightRay);
    Li = background.rgb * background.a;
  }
  if (SPECTRAL${channelIndependentRis ? ' && rtUniform.dispersionWavelengths == 1' : ''}) {
    Li = sampling_spectral_rgb_filter(Li, (*si).spectralChannel);
  }

  // A directional source is a delta distribution and cannot be reached by
  // the BSDF-sampling strategy, so its light-sampled contribution has weight 1.
  let misWeight = select(
    neeMISWeight(lightPdf, scatteringPdf),
    1.0,
    lightSample.isDelta
  );
  if (misWeight > 0.0) {
    let unweightedContribution = Li * f / lightPdf * (*path).beta;
    (*shadowWork).risTarget = max(
      dot(max(unweightedContribution * lightSelectionPmf, vec3f(0.0)), ${channelIndependentRis ? 'select(luminance, vec3f(1.0 / 3.0), SPECTRAL && rtUniform.dispersionWavelengths != 1)' : 'luminance'}),
      0.0
    );
    (*shadowWork).ray = lightRay;
    (*shadowWork).maxDistance = visibilityDistance;
    (*shadowWork).triangleIndex = (*si).triangleIndex;
    (*shadowWork).contribution = misWeight * unweightedContribution;${channelIndependentRis ? /* wgsl */ `
    // Give each RGB component equal target weight for all three wavelengths.
    // Single-wavelength preview keeps its original luminance target. Filtering
    // only the estimator preserves the common reservoir and UCW normalization.
    if (SPECTRAL && rtUniform.dispersionWavelengths != 1) {
      (*shadowWork).contribution = sampling_spectral_rgb_filter((*shadowWork).contribution, (*si).spectralChannel);
    }` : ''}
${radianceOutputs ? `    if (isSurface && (*path).fromEye) {
      (*shadowWork).radianceSpecular = misWeight * (Li * fSpecular / lightPdf * (*path).beta);
      if (SPECTRAL) {
        (*shadowWork).radianceSpecular = sampling_spectral_rgb_filter((*shadowWork).radianceSpecular, (*si).spectralChannel);
      }
    }
` : ''}    (*shadowWork).lightSelectionPmf = lightSelectionPmf;
    (*shadowWork).valid = true;
    return true;
  }
  return false;
}

struct ScatteringWork {
  direction: vec3f,
  response: vec3f,
  pdf: f32,
  transmission: bool,
${training ? '  guideObservation: vec2u,\n' : ''}${bsdfMis ? '  misPdf: f32,\n' : ''}${radianceOutputs ? `  specularFraction: vec3f,
` : ''}}

fn sampleScattering(
  si: ptr<function, SurfaceInteraction>,
  ma: OpenPbrResolvedMaterial,
  prepared: OpenPbrPreparedBsdf,
  path: ptr<function, Path>,
  ffnormal: vec3f,
  isSurface: bool${queryPoints ? ', resume: bool' : ''}
) -> ScatteringWork {
  let candidateCount = neeCandidateCount();
  var selected: ShadowRayWork;
  selected.valid = false;
  var selectedTarget = 0.0;
  var scalarWeightSum = 0.0;
  var result: ScatteringWork;
${pathGuiding ? /* wgsl */ `  let guideEligible = isSurface && samplingBounce < ${pathGuiding.bounces}u &&
    i32(samplingBounce) + 1 < rtUniform.bounces && ma.alpha >= 0.999 &&
    ma.transmissionWeight == 0.0 && ma.subsurfaceWeight == 0.0 &&
    ${hasCoatNormals ? '!ma.coatNormalEnabled && ' : ''}prepared.probabilities[OPENPBR_LOBE_DIFFUSE] >= 0.25;
${training ? /* wgsl */ `  var guideFineKey = 0u;
  var guideAxisBucket = 0u;
  var guideParentKey = 0u;
  var guideFineSlot = GUIDE_INVALID;
${candidates ? '' : '  var guideSampleSlot = GUIDE_INVALID;\n'}  var guideProbability = 0.0;
${target ? (candidates ? '' : '  var guideQueryFrame: GuideQueryFrame;\n') + '  var guideParentOffset = 0u;\n' : ''}  if (guideEligible) {
    let position = (*si).position;
    let face = (*si).faceNormal;
    guideAxisBucket = guideAxis(select(face, -face, dot(face, (*path).ray.d) > 0.0));
    let level = guideCellLevel(position, cameraUniform.viewInv[3].xyz, f32(${pathGuiding.cellSize}));
${target ? /* wgsl */ `    let fineSize = f32(${pathGuiding.cellSize}) * f32(1u << level);
    guideParentOffset = guideParentOffsetCode(position, fineSize);
` : ''}    guideFineKey = guideKey(position, guideAxisBucket, level, f32(${pathGuiding.cellSize}));
    guideFineSlot = guideFind(guideFineKey, false);
    // An existing fine slot already knows its parent, and a warm cell
    // needs no parent lookup at all.
    if (GUIDE_COARSE_CAPACITY > 0u && !guideReady(guideFineSlot)) {
      guideParentKey = guideKey(position, guideAxisBucket, level + 2u, f32(${pathGuiding.cellSize}));
    }
${candidates ? /* wgsl */ `${queryPoints && !earlyScattering ? '    if (!resume) {\n  ' : ''}    guideLoadCandidates(position, guideAxisBucket, level${target ? ', select(face, -face, dot(face, (*path).ray.d) > 0.0)' : ''});
${queryPoints && !earlyScattering ? '    }\n' : ''}    // This conditional mixture serves NEE and the sampled continuation.
    guideProbability = f32(${pathGuiding.probability}) * guideCandidateConfidence${pathGuiding.diffuseShare ? ' * prepared.probabilities[OPENPBR_LOBE_DIFFUSE]' : ''};
` : /* wgsl */ `    guideSampleSlot = guideSelectSlot(guideFineSlot, guideParentKey);
    if (guideSampleSlot != GUIDE_INVALID) {
${target ? /* wgsl */ `      let querySize = select(fineSize, fineSize * 4.0, guideSampleSlot < GUIDE_COARSE_CAPACITY);
      guideQueryFrame = GuideQueryFrame(position, select(face, -face, dot(face, (*path).ray.d) > 0.0),
        guideCellCenter(position, querySize), querySize);
` : ''}      guideProbability = f32(${pathGuiding.probability})${kappaPrior ? '' : ` * smoothstep(
        f32(GUIDE_MIN_SAMPLES), f32(GUIDE_FULL_SAMPLES), f32(guidingCells[guideSampleSlot].samples))`}
        ${pathGuiding.adaptive ? '* smoothstep(0.04, 0.65, guidingCells[guideSampleSlot].distribution.concentration)' : ''}${pathGuiding.diffuseShare ? '\n        // Leave specular and coat lobes to BSDF sampling.\n        * prepared.probabilities[OPENPBR_LOBE_DIFFUSE]' : ''};
    }
`}  }
` : `  let guideSampleSlot = 0u;
${target ? '  let guideQueryFrame = GuideQueryFrame((*si).position, ffnormal, vec3f(0.0), 1.0);\n' : ''}  let guideProbability = select(0.0, f32(${pathGuiding.probability}), guideEligible);
`}` : ''}  // The final iteration samples the continuation after NEE${earlyScattering ? '' : ' and its shadow ray'}.
  // Both proposals use one BSDF evaluation call site, avoiding a second inlined
  // optical graph.${earlyScattering ? ` Structured BSDF/phase dimensions are independent of
  // traversal's hashed samples, so the continuation can finish before visibility.
  // Only its result survives the query; NEE is still accumulated on return.` : ` Keep all random draws and visibility queries in their
  // original order, including the short-circuit reservoir replacement draw.`}
  for (var event = ${queryPoints && !earlyScattering ? 'select(0u, candidateCount, resume)' : '0u'}; event <= candidateCount; event++) {
    let continuation = event == candidateCount;
    var lightSample: LightSampleRec;
    var lightDir: vec3f;
    var scatteringPdf = 0.0;
    var response = vec3f(0.0);
${radianceOutputs ? `    var responseSpecular = vec3f(0.0);
` : ''}    var discrete = false;
    if (continuation) {
      var candidateUCW = 1.0;
      var valid = selected.valid;
      if (candidateCount > 1u) {
        valid = valid & (selectedTarget > 0.0);
        if (valid) {
          candidateUCW = selected.lightSelectionPmf * scalarWeightSum /
            (f32(candidateCount) * selectedTarget);
        }
      }
${queryPoints ? /* wgsl */ `      if (valid && !resume) {
        ${pendingQuery}.contribution = selected.contribution;
        ${pendingQuery}.weight = candidateUCW;
        requestSceneVisibility(selected.ray, selected.maxDistance, selected.triangleIndex, (*si).instanceIndex, 1);
${radianceOutputs ? `        ${pendingQuery}.radianceSpecular = selected.radianceSpecular;
` : ''}${earlyScattering ? '' : '        return result;'}
      }
${earlyScattering ? '' : `      if (resume && !${pendingQuery}.occluded) { (*path).li += ${pendingQuery}.contribution * ${pendingQuery}.weight;${radianceOutputs ? `
        if ((*path).fromEye) { primarySpecularDirect += ${pendingQuery}.radianceSpecular * ${pendingQuery}.weight; }
      ` : ''} }`}
` : /* wgsl */ `      if (valid && !intersectSceneShadow(selected.ray, selected.maxDistance, selected.triangleIndex, (*si).instanceIndex)) {
${caustics?`        var connection=*path;
        if(isSurface&&isCausticSpecular(ma)){causticAdvance(&connection,ma,dot(ffnormal,selected.ray.d)<0.0,true);}
        connection.beta=vec3f(1.0);causticHotRecord(connection,selected.contribution*candidateUCW,0u);
`:''}        (*path).li += selected.contribution * candidateUCW;
${radianceOutputs ? `        if ((*path).fromEye) { primarySpecularDirect += selected.radianceSpecular * candidateUCW; }
` : ''}      }
`}      if (!isSurface) {
        result.direction = sampling_henyey_greenstein(-(*path).ray.d,
          (*si).mediumAnisotropy, sample2D(bounceDim(PHASE_DIRECTION)));
        result.pdf = sampling_henyey_greenstein_phase(
          dot(result.direction, -(*path).ray.d), (*si).mediumAnisotropy);
${bsdfMis ? '        result.misPdf = result.pdf;\n' : ''}        return result;
      }
      let matRnd = vec3f(sample2D(bounceDim(BSDF_DIRECTION)), sample1D(bounceDim(BSDF_LOBE)));
      discrete = !prepared.material.thinWalled &
        (abs(prepared.material.relativeIor - 1.0) <= 1e-6) &
        (prepared.probabilities[OPENPBR_LOBE_TRANSMISSION] >= 1.0 - 1e-6);
      if (discrete) {
        lightDir = openpbr_to_world(prepared.basis, -prepared.viewLocal);
        response = openpbr_transmission_tint(prepared.material) * openpbr_coat_base_scale(prepared,
          ${hasCoatNormals ? 'select(-prepared.viewLocal.z, dot(prepared.coatBasis.normal, lightDir), prepared.material.coatNormalEnabled)' : '-prepared.viewLocal.z'});
        scatteringPdf = 1.0;
        result.transmission = true;
      } else {
        var roughness = 1.0; var specular = false; var diffuse = true;
        var lobe = u32(OPENPBR_LOBE_DIFFUSE);
        // Use locals rather than member pointers for Naga's SPIR-V writer.
        var transmission = false;
${pathGuiding ? /* wgsl */ `        if (guideProbability > 0.0 && sample1D(bounceDim(PATH_GUIDE_SELECT)) < guideProbability) {
          lightDir = ${candidates ? 'guideSampleCandidate(matRnd.xy)'
            : `guideSample(guideSampleSlot, matRnd.xy${target ? ', guideQueryFrame' : ''})`};
          // A bucket hemisphere draw outside the BSDF's support is a null event.
          // Resampling it would require a different density.
          if (dot(ffnormal, lightDir) <= 0.0) { return result; }
        } else if (!openpbr_sample_direction(prepared, matRnd, &lightDir, &transmission,
            &roughness, &specular, &diffuse, &lobe)) { return result; }` : `        if (!openpbr_sample_direction(prepared, matRnd, &lightDir, &transmission,
            &roughness, &specular, &diffuse, &lobe)) { return result; }`}
        result.transmission = transmission;
      }
    } else {
      let lightRnd = ${sharedGraphEmission ? 'mx_nee_random(event)' : 'vec3f(sample2D(lightDim(event, 1u)), sample1D(lightDim(event, 0u)))'};
      sampleLightForNEECandidate((*si).position, lightRnd, event, candidateCount, &lightSample);
      lightDir = lightSample.direction;
      if ((lightSample.pdf <= 0.0) | (lightSample.selectionPmf <= 0.0) |
          (max(max(lightSample.emission.x, lightSample.emission.y), lightSample.emission.z) <= 0.0)) { continue; }
      ${hasCoatNormals ? /* wgsl */ `var cosThetaL = dot(ffnormal, lightDir);
      if (isSurface & ma.coatNormalEnabled) { cosThetaL = dot(ma.geometricNormal, lightDir); }` : /* wgsl */ `let cosThetaL = dot(ffnormal, lightDir);`}
      if (isSurface & (cosThetaL <= 0.0) & (ma.transmissionWeight <= 0.0) & (ma.subsurfaceWeight <= 0.0)) { continue; }
    }
    if (!discrete) {
      if (isSurface) {
        response = openpbr_eval_prepared(prepared, lightDir, &scatteringPdf);
${radianceOutputs ? `        if ((*path).fromEye) {
          responseSpecular = openpbr_eval_prepared_specular(prepared, lightDir);
        }
` : ''}      } else {
        scatteringPdf = sampling_henyey_greenstein_phase(
          dot(-(*path).ray.d, lightDir), (*si).mediumAnisotropy);
        response = vec3f(scatteringPdf);
      }
    }
${bsdfMis ? '    let misPdf = scatteringPdf;\n' : ''}${pathGuiding ? /* wgsl */ `    if (guideProbability > 0.0 && !discrete${bsdfMis ? ' && continuation' : ''}) {
      // ${bsdfMis ? 'MIS weights use the BSDF density on both sides; the mixture only divides throughput.' : 'NEE and continuation MIS must compare against exactly the same proposal.'}
      scatteringPdf = mix(scatteringPdf, ${candidates ? 'guideCandidatePdf(lightDir)'
        : `guidePdf(guideSampleSlot, lightDir${target ? ', guideQueryFrame' : ''})`}, guideProbability);
    }
` : ''}    if (continuation) {
${training ? /* wgsl */ `      if (guideEligible && !discrete && any(response > vec3f(0.0))) {
        // The proposal may have come from the parent. All observations
        // belong to the fine spatial cell visited by this path.
${vmf ? /* wgsl */ `        if (dot(guideAxisDirection(guideAxisBucket), lightDir) > 0.0) {
          let bin = guidePackDirection(lightDir);
` : /* wgsl */ `        let bin = guideBin(guideAxisDirection(guideAxisBucket), lightDir);
        if (bin != GUIDE_INVALID) {
`}
          var slot = guideFineSlot;
          if (slot == GUIDE_INVALID) { slot = guideClaim(guideFineKey, guideParentKey, false${target ? ', guideParentOffset' : ''}); }
          if (slot != GUIDE_INVALID) { result.guideObservation = vec2u(slot + 1u, bin); }
        }
      }
` : ''}      result.direction = lightDir; result.response = response; result.pdf = scatteringPdf;
${bsdfMis ? '      result.misPdf = misPdf;\n' : ''}${radianceOutputs ? `      result.specularFraction = clamp(responseSpecular / max(response, vec3f(1e-20)), vec3f(0.0), vec3f(1.0));
` : ''}      return result;
    }
    var candidate: ShadowRayWork;
    let candidateValid = finishDirectLight(si, ma, path, ffnormal, isSurface,
      lightSample, response, ${radianceOutputs ? `responseSpecular, ` : ''}scatteringPdf, &candidate);
    if (!candidateValid) { continue; }
    if (candidateCount == 1u) {
      selected = candidate;
      continue;
    }
    let scalarWeight = candidate.risTarget / max(candidate.lightSelectionPmf, 1e-20);
    if (!(scalarWeight > 0.0) | (scalarWeight != scalarWeight)) { continue; }
    scalarWeightSum += scalarWeight;
    if (!selected.valid ||
        lightCandidateRandom(event) * scalarWeightSum <= scalarWeight) {
      selected = candidate;
      selectedTarget = candidate.risTarget;
    }
  }
  return result;
}

fn emissiveHitMisWeight(
  si: ptr<function, SurfaceInteraction>,
  path: ptr<function, Path>
) -> f32 {${caustics ? /* wgsl */ `
  if (causticHitOwned(*path, true, true)) { return 0.0; }` : ''}
  // Secondary traversal accepts back faces for transmission; a one-sided
  // emitter still radiates only into its front hemisphere.
  let cosLight = dot((*si).faceNormal, -(*path).ray.d);
  if (cosLight <= 0.0 && materialsBuffer[(*si).materialIndex].doubleSided < 0.5) { return 0.0; }
  if ((*path).fromEye | (rtUniform.lightWeightTotal <= 0.0) |
      (i32(materialsBuffer[(*si).materialIndex].matType) == UNLIT)) {
    return 1.0;
  }
  let samplingLuminance = dot(
    materialsBuffer[(*si).materialIndex].emission,
    luminance
  );
  if ((samplingLuminance <= 0.0) | (cosLight <= 0.0)) {
    return 1.0;
  }
  let hitDistance = distance((*si).position, (*path).ray.o);
  let lightPdf = samplingLuminance / rtUniform.lightWeightTotal *
    hitDistance * hitDistance / max(cosLight, 1e-8);
  return bsdfMISWeight((*path).scatteringPdf, lightPdf);
}

${hasCoatNormals ? /* wgsl */ `
// Keep each shading frame in the geometric/view hemisphere. This correction
// does not replace the face normal used for topology or ray offsets.
fn coat_frame_normal(input: vec3f, face: vec3f, view: vec3f) -> vec3f {
  let front = dot(face, view) >= 0.0;
  let ffFace = select(-face, face, front);
  let ffInput = select(-input, input, front);
  if ((dot(input, face) <= 0.0) | (dot(ffInput, view) <= 1e-6)) { return ffFace; }
  return ffInput;
}
` : ''}
fn SampleMaterial(
  si: ptr<function, SurfaceInteraction>,
  ma: ptr<function, OpenPbrResolvedMaterial>,
  path: ptr<function, Path>${queryPoints ? ', resume: bool' : ''}${cacheTail ? ', atBounceLimit: bool' : ''}
) {
${queryPoints ? `  var crossedBoundary = false;
  if (!resume) {\n` : ''}${hasCoatNormals ? /* wgsl */ `
  ${state.init('originalFace', '(*si).faceNormal', true, false)}
  let originalNormal = (*si).normal;
` : ''}
  ${state.init('ndv1', '-dot((*si).faceNormal, (*path).ray.d)', false, true)}
  var ndv2: f32 = -dot((*si).normal, (*path).ray.d);
  if ((((*ma).transmissionWeight > 0.0) | ((*ma).subsurfaceWeight > 0.0)) & (*ma).thinWalled) {
    // Always treat thin material as entering medium
    if (${ndv1} < 0.0) {
      (*si).faceNormal = -(*si).faceNormal;
      ${ndv1} = -${ndv1};
    }
    if (ndv2 < 0.0) {
      (*si).normal = -(*si).normal;
      ndv2 = -ndv2;
    }
  }
  // In same edge cases normal is not torwards the camera while we can still see the face.
  // We need to choose faceNormal in this case.
  var useFaceN: bool = (${ndv1} >= 0.0) & (ndv2 < 0.0);
  var ndv: f32 = select(ndv2, ${ndv1}, useFaceN);
  var N: vec3f = select((*si).normal, (*si).faceNormal, useFaceN);

  (*ma).inside = (ndv <= 0.0) & !(*ma).thinWalled;
  // In or out
  (*ma).relativeIor = select((*ma).specularIor, (1.0 / (*ma).specularIor), ndv > 0.0);
  ${state.init('ffnormal', 'select(-N, N, ndv >= 0.0)', false, false)}
${hasCoatNormals ? /* wgsl */ `
  if ((*ma).coatNormalEnabled) {
    let view = -(*path).ray.d;
    let geometricView = dot(${originalFace}, view);
    (*ma).geometricNormal = select(-${originalFace}, ${originalFace}, geometricView >= 0.0);
    ${ffnormal} = coat_frame_normal(originalNormal, ${originalFace}, view);
    (*ma).coatNormal = coat_frame_normal((*si).coatNormal, ${originalFace}, view);
    (*ma).inside = (geometricView <= 0.0) & !(*ma).thinWalled;
    (*ma).relativeIor = select((*ma).specularIor, 1.0 / (*ma).specularIor, (geometricView > 0.0) | (*ma).thinWalled);
  }
` : ''}

${cacheSpread ? /* wgsl */ `  let cacheFiniteSegment = !(*path).fromEye && !(*path).scatteringIsDelta && samplingBounce <= ${cacheBounce}u;
  var cacheSegment = (*si).position - (*path).ray.o;
` : ''}  (*path).scatteringIsDelta = false;
  ${state.init('mediumSampled', 'false', false, false)}
${queryPoints ? '' : '  var crossedBoundary = false;'}
  let mediumType = (*si).mediumType;
${queryPoints ? '' : `
  var scatteringPdf: f32;
  var scatterDir: vec3f;`}

  if (HAS_MEDIUM) {
    let d = distance((*si).position, (*path).ray.o);
    let segmentOrigin = (*path).ray.o;
    let extinction = (*si).mediumExtinction;
    let scattering = min((*si).mediumScattering, extinction);
    let majorant = max(max(extinction.x, extinction.y), extinction.z);
    if ((mediumType > 0) & (majorant > 0.0)) {
      // Sample one RGB extinction channel and divide by the mixture PDF. This
      // avoids high-variance majorant weights for channel-dependent SSS radii.
      let mediumChannel = min(i32(sample1D(bounceDim(MEDIUM_CHANNEL)) * 3.0), 2);
      let channelExtinction = extinction[mediumChannel];
      let scatterDist = select(
        d,
        min(-log(max(sample1D(bounceDim(MEDIUM_DISTANCE)), 1e-7)) / channelExtinction, d),
        channelExtinction > 0.0
      );
      ${mediumSampled} = scatterDist < d;
      let transmittance = exp(-extinction * scatterDist);
      let density = select(
        transmittance,
        extinction * transmittance,
        ${mediumSampled}
      );
      let mediumPdf = max((density.x + density.y + density.z) / 3.0, 1e-8);
      if (${mediumSampled}) {
        (*path).beta *= transmittance * scattering / mediumPdf;
        // Zero throughput cannot contribute at subsequent vertices or light connections.
        if (all((*path).beta == vec3f(0.0))) { (*path).abort = true; return; }
        // Move from the start of the segment, not from its end surface.
        (*path).ray.o = segmentOrigin + scatterDist * (*path).ray.d;
${cacheSpread ? '        cacheSegment = scatterDist * (*path).ray.d;\n' : ''}        (*si).position = (*path).ray.o;
        // A volume vertex has no originating surface to skip on continuation or shadow rays.
        (*si).triangleIndex = -1;
        (*si).instanceIndex = -1;
      }
      else {
        (*path).beta *= transmittance / mediumPdf;
        // Zero throughput cannot contribute at subsequent vertices or light connections.
        if (all((*path).beta == vec3f(0.0))) { (*path).abort = true; return; }
      }
    }
  }

${cacheSpread ? /* wgsl */ `  if (cacheFiniteSegment && (*path).scatteringPdf > 0.0) {
    let cosine = select(abs(dot((*si).faceNormal, (*path).ray.d)), 1.0, ${mediumSampled});
    cacheAddSegment(cacheSegment, (*path).scatteringPdf, cosine);
  }
` : ''}  if (!${mediumSampled}) {
    // Each spectral path carries one channel, including directly hit emitters.
    // Keep the full material emission in the light-selection/MIS density.
    var surfaceEmission = (*ma).emission;
    if (SPECTRAL) {
      surfaceEmission = sampling_spectral_rgb_filter(surfaceEmission, (*si).spectralChannel);
    }
${caustics?`    let emissionWeight=emissiveHitMisWeight(si,path);
    causticHotRecord(*path,emissionWeight*surfaceEmission,1u);causticEmitterRecord(*si,*path,emissionWeight,surfaceEmission);
    (*path).li+=emissionWeight*surfaceEmission*(*path).beta;`:indirectTraining ? '    let guideEmission = emissiveHitMisWeight(si, path) * surfaceEmission * (*path).beta;\n    (*path).li += guideEmission;\n    guideExcludeEmission(guideEmission);' : '    (*path).li += emissiveHitMisWeight(si, path) * surfaceEmission * (*path).beta;'}
  }
${indirectTraining ? '  guideLastPoint = GUIDE_INVALID;\n' : ''}  if ((*ma).materialType == UNLIT) {
    (*path).abort = true;
    return;
  }
  // Surface and medium events share the light estimator. Emission is added
  // before NEE, then the continuation direction is sampled.
  ${queryPoints && !earlyScattering ? state.init('prepared', 'OpenPbrPreparedBsdf()', false, false) : 'var prepared: OpenPbrPreparedBsdf;'}
  if (!${mediumSampled}) {
${hasAnisotropyDirections ? /* wgsl */ `
    (*ma).directionTangent = (*si).directionTangent;
    (*ma).directionBitangent = (*si).directionBitangent;
    (*ma).geometryTangent = (*si).geometryTangent;
    (*ma).geometryBitangent = (*si).geometryBitangent;
` : /* wgsl */ ``}
    ${prepared} = openpbr_prepare((*si).tangent, *ma, -(*path).ray.d, ${ffnormal});
  }
${cacheBounce ? `  ${state.init('cacheEligible', `${cacheTrainDepth ? `(atBounceLimit || samplingBounce == ${cacheBounce}u || (cacheTraining && samplingBounce > ${cacheBounce}u))` : cacheTail ? `(atBounceLimit || samplingBounce == ${cacheBounce}u)` : `samplingBounce == ${cacheBounce}u`} && !${mediumSampled} &&
    (*si).mediumType == 0 && (*ma).alpha >= 0.999 && (*ma).transmissionWeight == 0.0 &&
    (*ma).subsurfaceWeight == 0.0 && ${prepared}.probabilities[OPENPBR_LOBE_DIFFUSE] >= 0.5`, true, false)}
` : ''}${earlyScattering ? `  ${state.refs.scattering} = ${scatter};
  ${state.refs.discrete} = ${discrete};
` : ''}${queryPoints ? `  }${earlyScattering ? ` else {
    if (!${pendingQuery}.occluded) { (*path).li += ${pendingQuery}.contribution * ${pendingQuery}.weight;${radianceOutputs ? `
      if ((*path).fromEye) { primarySpecularDirect += ${pendingQuery}.radianceSpecular * ${pendingQuery}.weight; }
    ` : ''} }
  }` : ''}
  var scatteringPdf: f32;
  var scatterDir: vec3f;\n` : ''}${researchContribution}${photonMapping?/* wgsl */ `  if(!${mediumSampled}){let value=(*path).beta*photonContribution(*si,${prepared},(*path).fromEye,!(*path).causticHasReceiver);causticEstimateRecord(value,1u);(*path).li+=value;}
` : ''}  let scattered = ${earlyScattering ? state.refs.scattering : scatter};
${queryPoints ? `  if (${pendingQuery}.pending) { return; }\n` : ''}${cacheTrainDepth ? /* wgsl */ `  if (${state.refs.cacheEligible} && cacheTraining && !atBounceLimit) {
    cacheRecordVertex((*si).position, (*si).faceNormal, path);
  }
` : ''}${cacheBounce ? /* wgsl */ `  if (${state.refs.cacheEligible} && ${cacheTail ? /* wgsl */ `(
    (atBounceLimit && cacheTailIndirect((*si).position, (*si).faceNormal, path)) ||
    (${cacheTrainDepth ? '!cacheTraining && ' : ''}samplingBounce == ${cacheBounce}u && cacheIndirect((*si).position, (*si).faceNormal, path))
  )` : 'cacheIndirect((*si).position, (*si).faceNormal, path)'}) {
    (*path).abort = true;
    return;
  }
` : ''}  scatterDir = scattered.direction;
  scatteringPdf = scattered.pdf;
${radianceOutputs ? `  if ((*path).fromEye) {
    primarySpecularFraction = scattered.specularFraction;
    primaryContinuationStart = (*path).li;
  }
` : ''}  if (!${mediumSampled}) {
    let f = scattered.response;
    let isNextRefraction = scattered.transmission;
    // A rejected microfacet proposal (including failed refraction), or a
    // material with no scattering lobes, has no continuation. Keep emission
    // and NEE already accumulated at this vertex, but never trace a default
    // direction with the incoming throughput: that invents extra light paths.
    if (!(scatteringPdf > 0.0) |
        !all(f == f) | !all(abs(f) < vec3f(3.402823e38)) |
        (dot(scatterDir, scatterDir) < 0.5)) {
      (*path).scatteringPdf = 0.0;
      (*path).abort = true;
      return;
    }
    // Exactly index-matched solid transmission is a discrete null boundary;
    // environment NEE has no competing density for that event.
    (*path).scatteringIsDelta = ${earlyScattering ? state.refs.discrete : discrete};
${caustics ? /* wgsl */ `    causticAdvance(path, *ma, isNextRefraction, true);
` : ''}    (*path).beta *= f / scatteringPdf;
    // Zero throughput cannot contribute at subsequent vertices or light connections.
    if (all((*path).beta == vec3f(0.0))) { (*path).abort = true; return; }

${training ? /* wgsl */ `    if (scattered.guideObservation.x != 0u) {
      guideRecord(scattered.guideObservation.x - 1u, scattered.guideObservation.y, (*path).li, (*path).beta${vmf ? ', scattered.pdf' : ''}${target ? ', (*si).position' : ''});
    }

` : ''}    crossedBoundary = isNextRefraction & !(*ma).thinWalled;
    (*path).isNextRefraction = isNextRefraction;
    let incomingOrigin = (*path).ray.o;
    if (isNextRefraction) {
      (*path).ray.o = transmissionRayOrigin((*si).position, scatterDir, incomingOrigin);
    } else {
      (*path).ray.o = offsetSurfaceRay((*si).position, ${hasCoatNormals ? originalFace : '(*si).faceNormal'}, scatterDir, incomingOrigin);
    }
  }
  (*path).scatteringPdf = ${bsdfMis ? 'scattered.misPdf' : 'scatteringPdf'};
  (*path).ray.d = scatterDir;
  if (${mediumSampled}) {${caustics ? /* wgsl */ `
    causticAdvance(path, *ma, false, false);` : ''}
    (*path).isNextRefraction = false;
  }

  (*path).fromEye = false;

  if (HAS_MEDIUM) {
    // Reflections stay in the current medium. Enter or leave only after the
    // BSDF actually sampled transmission through a medium boundary.
    if (!${mediumSampled} & crossedBoundary & ((*ma).mediumType > 0)) {
      if (${ndv1} >= 0.0) {
        // Store the owner: touching entry and exit hits can arrive in either order.
        (*si).mediumType = (*si).materialIndex + 1;
        (*si).mediumExtinction = (*ma).mediumExtinction;
        (*si).mediumScattering = (*ma).mediumScattering;
        (*path).scatteringMediumEntered = (*path).scatteringMediumEntered || any((*ma).mediumScattering > vec3f(0.0));
        (*si).mediumAnisotropy = (*ma).mediumAnisotropy;
      }
      else if ((*si).mediumType == (*si).materialIndex + 1) {
        (*si).mediumType = 0;
        (*si).mediumExtinction = vec3f(0.0);
        (*si).mediumScattering = vec3f(0.0);
        (*si).mediumAnisotropy = 0.0;
      }
    }
  }
}
`;

}

export default createSampleMaterialWgsl();
