import type {AnalyticLightState} from '../../src/scene/lightState.js';
import {LightChoiceBuffer, type EmissiveTriangle} from '../../src/renderer/lightSampling.js';
import type {LightHitTree} from '../../src/renderer/lightHitTree.js';
import {autoDirectLightCandidates, prepareSceneLightSampling, packSceneAnalyticLights} from '../../src/renderer/sceneAssembly.js';

// Keep the geometry cache with its retained scene. Only snapshots go into packets.
export function prepareNativeLightSampling(hitTree: LightHitTree, lights: AnalyticLightState[], lightTextures: number[],
  emissive: EmissiveTriangle[], environmentPower: number) {
  const choices = new LightChoiceBuffer();
  const lighting = prepareSceneLightSampling(lights, emissive, environmentPower, 4096, choices, undefined, undefined, false, hitTree);
  // Reserve 64 lights so adding or removing lights below that count keeps the
  // resource size and stays an incremental light-list update.
  const lightUniform = new Float32Array(Math.max(64, lights.length) * 24);
  lightUniform.set(packSceneAnalyticLights(lights, lightTextures, lighting.analyticPmfs, i => lighting.profiles.offsets[i]));
  return {...lighting, spatial: hitTree.spatial, lightUniform, autoCandidates: autoDirectLightCandidates(lights, choices)};
}
