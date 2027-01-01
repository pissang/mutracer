import {graphSlot} from '../../continuationLayout.js';
import {MAX_PATH_EVENTS_WGPU, MAX_PATH_EVENTS_NATIVE} from '../../pathLimits.js';

// Leave camera layers nonnegative and secondary depths negative. A marked
// ticket has additional replay state without touching the tail of other hits.
const replayOffset = Math.max(MAX_PATH_EVENTS_WGPU, MAX_PATH_EVENTS_NATIVE) + 3;

export const volumeReplayStorage = /* wgsl */ `
const GUIDE_FOLLOW = 1u;
const GUIDE_REPLAY = 2u;
const GUIDE_BLANK = 4u;
const GUIDE_CATCHER = 8u;
// The camera counter is needed only during replay. While tracing beauty,
// its slot tracks the end of the guide (bounce + 1), or a divergent flight.
const GUIDE_DIVERGED = 0xffffffffu;
var<private> followGuide: bool;
var<private> guideEnd: u32;
fn saveVolumeReplay(saved: GraphReplay) {
  if (graphSave != 0u && saved.flags != 0u) {
    let hit = &${graphSlot('graphSave-1u')};
    (*hit).layer += select(-${replayOffset}, ${replayOffset}, (*hit).layer >= 0);
    ${graphSlot('graphSave-1u', 'tails')}.replay = saved;
  }
}
`;

// Queue work can interrupt either the beauty path or the surface-only
// guide replay. Retain the beauty result while the replay visits materials.
export function queuedVolumeIntegrator(primary: string, singleBox: boolean) {
  const tail = graphSlot('graphLast-1u', 'tails');
  return /* wgsl */ `
  var saved: GraphReplay;
  if (graphReady) {
    let hit = &${graphSlot('graphLast-1u')};
    if (abs((*hit).layer) >= ${replayOffset}) {
      (*hit).layer -= select(-${replayOffset}, ${replayOffset}, (*hit).layer >= 0);
      saved = ${tail}.replay;
    }
  }
  let initialAux = *outAux;
  let initialCounter = hashedCounter;
  for (var attempt = 0; attempt < 2; attempt++) {
    let replay = (saved.flags & GUIDE_REPLAY) != 0u;
    ${primary}
    if (replayGuides) { saved.flags |= GUIDE_FOLLOW; }
    followGuide = (saved.flags & GUIDE_FOLLOW) != 0u;
    guideEnd = select(saved.counter, 0u, replay);
    var aux = originalAux;
    let result = integrateVolumePath(uv, ray, si, ma, !replay${singleBox ? ', cameraSpan' : ''}, &aux);
    if (graphSuspended) {
      if (!replay) { saved.counter = guideEnd; }
      saveVolumeReplay(saved);
      return vec4f(0);
    }
    if (!replay) {
      saved.radiance = result;
      saved.shadow = aux.shadowCounts;
      saved.flags |= select(0u, GUIDE_BLANK, aux.isBlank) | select(0u, GUIDE_CATCHER, aux.isShadowCatcher);
      if (followGuide && guideEnd == GUIDE_DIVERGED) {
        saved.counter = hashedCounter;
        saved.flags |= GUIDE_REPLAY;
        hashedCounter = initialCounter;
        samplingBounce = 0u;
        *outAux = initialAux;
        graphFast = false;
        continue;
      }
    } else {
      hashedCounter = saved.counter;
    }
    // Tracking consumes the bounce dimension left by the guide walk.
    if (!replay && followGuide && guideEnd != 0u) { samplingBounce = guideEnd - 1u; }
    (*outAux).albedo = select(aux.albedo, originalAux.albedo, !followGuide && guideTr < 1.0);
    (*outAux).normal = select(aux.normal, originalAux.normal, !followGuide && guideTr < 1.0);
    (*outAux).isBlank = (saved.flags & GUIDE_BLANK) != 0u;
    (*outAux).isShadowCatcher = (saved.flags & GUIDE_CATCHER) != 0u;
    (*outAux).shadowCounts = saved.shadow;
    volumeGuides(${singleBox ? 'cameraSpan, guideTr' : 'ray, maximum'}, outAux);
    return saved.radiance;
  }
  atomicAdd(&graphQ.mismatch, 1u);
  return vec4f(0);
`;
}
