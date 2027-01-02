import {ALL_FAMILIES} from '../../src/renderer/materialGraph/programs.js';
import {materialGraphShaderIR} from '../../src/renderer/materialGraph/specialize.js';
import {wgpuShaderSource} from '../../src/renderer/wgpuShaderSource.js';
import {CONTINUATION, RESOURCE} from './layout.js';
import type {NativeGraphPlan} from './material-graph.js';
import {nativeIntersections} from './intersections.wgsl.js';
import {nativeFrameFeatures} from './frame-inputs.wgsl.js';
import {samplingEntry} from './sampling-probe.wgsl.js';
import {nativeShaderVariant} from './shader-variants.js';

/** Inputs of the production shader, retained for target quality and sampling variants. */
export interface SceneShader {
  singleBox?: boolean; graphs?: NativeGraphPlan;
  constants: Record<string, boolean | number>; features: Parameters<typeof wgpuShaderSource>[1];
  variantFlags: number; isEmpty: boolean; hardware: boolean; opaqueClosest: boolean;
}
/** Production WGSL: the software shader, or the ray-query shader for hardware scenes. */
export function productionShader(id: number, shader: SceneShader, split = false): Uint8Array {
  const {constants, variantFlags, isEmpty, hardware, opaqueClosest} = shader;
  const graph = split ? shader.features : nativeGraphFeatures(shader.features, shader.graphs);
  // Center-material and reflection queries require their own AOV records.
  const features = graph.centerMaterialAov || graph.radianceOutputs
    ? graph : {...nativeFrameFeatures(graph, id === RESOURCE.HWRT_SHADER), nativeAccumulation: true};
  const extra = split ? features.materialHooks?.deferred : undefined;
  return nativeShaderVariant(id, constants, features, extra ? variantFlags | CONTINUATION.MATERIAL : variantFlags,
    () => id === RESOURCE.HWRT_SHADER
    ? 'enable wgpu_ray_query;\n' + wgpuShaderSource(constants, {...features, samplingEntry: samplingEntry(features.workgroupSize)}, true,
        transparentShadows => nativeIntersections({...features, transparentShadows}, isEmpty, false, false, hardware, opaqueClosest))
    : wgpuShaderSource(constants, features, true), shader.graphs?.key ?? '');
}
export function nativeGraphFeatures(features: Parameters<typeof wgpuShaderSource>[1], plan: NativeGraphPlan | undefined, queue?: Parameters<typeof materialGraphShaderIR>[6]): Parameters<typeof wgpuShaderSource>[1] {
  const caustics = !!features.lightTracing || !!features.photonMapping;
  const deferred = plan?.deferred ? queue : undefined;
  // Native AOVs, picking and retry share an inline module with independent
  // bindings. Keep its surface decoder stable across compatible graph edits.
  const interpreter = plan?.deferred && !deferred && !caustics && plan.interpreter
    ? {...plan.interpreter, families: ALL_FAMILIES, directOperands: false}
    : plan?.interpreter;
  const hooks = materialGraphShaderIR(plan?.specialized ?? [], features.hasAnisotropyDirections || features.hasCoatNormals,
    interpreter, true, !caustics, features.world, deferred);
  return {...features, materialHooks: {...hooks, causticGraphFlags: caustics && !!plan?.key}};
}
