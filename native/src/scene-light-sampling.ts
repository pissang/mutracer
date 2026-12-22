import type {AnalyticLightState} from '../../src/scene/lightState.js';
import type MaterialData from '../../src/renderer/MaterialData.js';
import {LightChoiceBuffer, type EmissiveTriangle} from '../../src/renderer/lightSampling.js';
import {LightHitTree} from '../../src/renderer/lightHitTree.js';
import {autoDirectLightCandidates, prepareSceneLightSampling, packSceneAnalyticLights} from '../../src/renderer/sceneAssembly.js';

// One bounded geometry cache per AOT runtime. Every call compares geometry
// by value and copies the result into its own scene packet.
const hitTree = new LightHitTree();

export function prepareNativeLightSampling(lights: AnalyticLightState[], table: MaterialData, emissive: EmissiveTriangle[], environmentPower: number) {
  const choices = new LightChoiceBuffer();
  const lighting = prepareSceneLightSampling(lights, emissive, environmentPower, 4096, choices, undefined, undefined, false, hitTree);
  // Reserve 64 lights so adding or removing lights below that count keeps the
  // resource size and stays an incremental light-list update.
  const lightUniform = new Float32Array(Math.max(64, lights.length) * 24);
  lightUniform.set(packSceneAnalyticLights(lights, table.lightTexturesIndices, lighting.analyticPmfs, i => lighting.profiles.offsets[i]));
  return {...lighting, lightUniform, autoCandidates: autoDirectLightCandidates(lights, choices)};
}
