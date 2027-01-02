import {emitterBindings} from '../../src/renderer/emitterBindings.js';
import {colorLuminance, EmissiveTriangleCache, LightChoiceBuffer, type EmissiveTriangle} from '../../src/renderer/lightSampling.js';
import type {FlattendBVH} from '../../src/renderer/bvhAccel.js';
import {materialEmission} from '../../src/renderer/materialEmission.js';
import type MaterialState from '../../src/scene/MaterialState.js';
import {nativeEmissionProposal} from './material-graph.js';
import type {PreparedScene} from './hardware-scene.js';
import type {AnalyticLightState} from '../../src/scene/lightState.js';
import type {LightHitTree} from '../../src/renderer/lightHitTree.js';
import {autoDirectLightCandidates, prepareSceneLightSampling, packSceneAnalyticLights} from '../../src/renderer/sceneAssembly.js';

// Keep the geometry cache with its retained scene. Only snapshots go into packets.
export function prepareNativeLightSampling(hitTree: LightHitTree, lights: AnalyticLightState[], lightTextures: number[],
  emissive: EmissiveTriangle[], environmentPower: number) {
  const choices = new LightChoiceBuffer();
  const lighting = prepareSceneLightSampling(lights, emissive, environmentPower, 4096, choices, undefined, undefined, true, hitTree);
  // Reserve 64 lights so adding or removing lights below that count keeps the
  // resource size and stays an incremental light-list update.
  const lightUniform = new Float32Array(Math.max(64, lights.length) * 24);
  lightUniform.set(packSceneAnalyticLights(lights, lightTextures, lighting.analyticPmfs, i => lighting.profiles.offsets[i]));
  return {...lighting, spatial: hitTree.spatial, lightUniform, autoCandidates: autoDirectLightCandidates(lights, choices)};
}

function samplingWeight(material: MaterialState) {
  return colorLuminance(nativeEmissionProposal(material) ?? materialEmission(material));
}

// Match the proposal in packNativeGraphs when a caustic pass uses constant emission.
export function nativeEmitterCache(caustics: boolean) {
  return new EmissiveTriangleCache(caustics ? undefined : samplingWeight);
}

export function nativeEmitters(cache: EmissiveTriangleCache, prepared: PreparedScene, tlas: FlattendBVH,
    materials: MaterialState[], bindings = prepared.instanceBindings, instances = prepared.instances) {
  const active = emitterBindings(bindings, instances, prepared.geometryRegions, tlas, index => {
    const m = materials[index];
    return !m.unlit && !m.shadowCatcher && samplingWeight(m) > 1e-8;
  });
  const triangles = cache.collect(active, materials).map(triangle => ({...triangle}));
  return {bindings: active, triangles};
}

// The generic visibility selector only knows constant emission. Publish the
// graph-aware bindings with the candidate so a later refit tracks these lights.
export function prepareNativeEmitters(cache: EmissiveTriangleCache, prepared: PreparedScene, tlas: FlattendBVH,
    materials: MaterialState[]) {
  const collected = nativeEmitters(cache, prepared, tlas, materials);
  prepared.emissiveBindings = collected.bindings;
  return collected.triangles;
}
