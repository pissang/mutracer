import type {DenoisingGuideFeatures} from '../denoisingGuidePolicy.js';
import type {MaterialShaderHooks} from './materialShaderHooks.js';
import type {VolumeShaderOptions} from './chunks/volume.wgsl.js';

/** Native input instrumentation; omitted hooks preserve the production source. */
export interface RayTraceInputHooks {
  declarations: string;
  begin: string;
  primarySurface: string;
  unclampedColor: string;
  end: string;
  sampleJitterWhen: string;
}
export interface RayTraceShaderOptions extends DenoisingGuideFeatures, VolumeShaderOptions {
  samplingEntry?: string;
  continuation?: import('../continuationLayout.js').PathContinuation;
  /** Generate Random camera jitter from the GPU sample index. Default false uses the trace uniform. */
  sampleIndexedRandomJitter?: boolean;
  materialHooks?: MaterialShaderHooks;
  /** Internal host budget. Default 20 preserves the native AOT contract. */
  maxPathEvents?: number;
  /** Web TLAS leaf boxes. Default false retains the native layout. */
  perInstanceBounds?: boolean;
  /** Full RGB reservoir targets for spectral paths. Default false. */
  channelIndependentRis?: boolean;
  /** Reuse RGB paths until the first wavelength-dependent IOR. Default false. */
  shareSpectralPrefix?: boolean;
  independentTextures?: boolean;
  displayAovStorage?: boolean; aovTileOffset?: boolean;
  nativeHardwareIndices?: boolean;
  centerMaterialAov?: boolean;
  /** Add path-radiance split writes to the beauty invocation. Default false. */
  radianceOutputs?: boolean;
  hasDisplacement: boolean;
  /** Browser camera extension; false preserves the native uniform layout. */
  cameraProjectionInverse?: boolean;
  previewJitter?: boolean;
  rasterWindow?: boolean;
  /** Browser analytic lights use a dynamically sized storage buffer. Default false preserves native. */
  analyticLightStorage?: boolean;
  transparentShadows?: boolean; packedPaneFlags?: boolean; offlineSampling?: boolean;
  lightTree?: boolean;
  /** Browser light records carry a GPU instance slot. Default false. */
  emissiveInstanceIndices?: boolean;
  compactVertices?: boolean;
  runtimeVertexLayout?: boolean;
  /** Shared resumable query template. Default false. */
  unifiedEditingQueries?: boolean;
  debugGroup?: number;
  /** Invocation block edge; the native host matches dispatch to this value. Default 8. */
  workgroupSize?:number;
  lightTracing?: boolean;
  photonMapping?:boolean;
  photonMaxDepth?:number;
  /** Internal A/B override for directly visible PM receivers. Default true; ignored with light tracing. */
  photonDirectSubset?:boolean;
  /** Include direction frames only when used, preserving the legacy shader arithmetic otherwise. */
  hasAnisotropyDirections?: boolean;
  /** Include independent coat normals only when a material uses that slot. */
  hasCoatNormals?: boolean;
  /** Split glTF BLEND primary hits deterministically instead of stochastically. */
  hasAlpha?: boolean;
  /** Any scene material uses alpha mask or blend. */
  hasSceneAlpha?: boolean;
  /** Bit mask of the BLAS layouts present in the scene (bvh2, bvh4, bvh-gpu, cwbvh). */
  blasLayoutMask?: number;
  /** Defined only when pipeline constants are baked into the source. */
  spectral?: boolean;
  /** Known baked sampling constant; undefined preserves sequential draw order. */
  samplingPattern?: number;
  sceneCapabilities?: number;
  /** Retained environment support must still respect the current illumination state. */
  dynamicEnvironment?: boolean;
  materialCapabilities?: number; lightCapabilities?: number;
}
