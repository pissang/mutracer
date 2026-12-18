import type Engine from '../Engine.js';
import type MaterialState from '../scene/MaterialState.js';
import {reflectionCaptureStorageBuffers} from '../renderer/tracePipelineLayout.js';

/**
 * Roughness at or below which a lobe counts as a smooth reflector. Reflection
 * motion fades its reflected fallback in between 0.05 and this value.
 */
export const REFLECTION_MOTION_ROUGHNESS = 0.2;

type ReflectorMaterial = Pick<MaterialState, 'specularWeight' | 'specularRoughness' | 'coatWeight' | 'coatRoughness'> & {graph?: unknown};

/** A material graph can set any roughness, so it counts as a possible reflector. */
export function isSmoothReflector(material: ReflectorMaterial) {
  if (material.graph) return true;
  return material.specularWeight > 0 && material.specularRoughness <= REFLECTION_MOTION_ROUGHNESS ||
    material.coatWeight > 0 && material.coatRoughness <= REFLECTION_MOTION_ROUGHNESS;
}

/**
 * Resolves `reflectionMotion: 'auto'` when a temporal denoiser attaches: on
 * when the engine's scene has a visible smooth reflector and the device can
 * capture reflections. The memory plan can still drop it first.
 */
export function autoReflectionMotion(engine: Engine) {
  const device = engine.backend === 'webgpu' ? engine.device : undefined;
  if (!device?.limits) return false;
  // Unknown texture binding counts as bindless, the larger requirement.
  const bindless = engine.getDiagnostics()?.materialTextures?.active !== 'atlas';
  if (device.limits.maxStorageBuffersPerShaderStage < reflectionCaptureStorageBuffers(bindless)) return false;
  return (engine.scene?.meshes ?? []).some(mesh => mesh.visible &&
    (mesh.materials as readonly ReflectorMaterial[]).some(isSmoothReflector));
}
