import type {OIDNModel, OIDNTiling, OIDNEngine, OIDNPrecision, OIDNHDRTransfer, OIDNDynamicTileSetting, OIDNAuxiliaryModelUrls} from './oidn.js';

/** Loading and execution options shared by both OIDN network sources. */
interface OIDNSettings {
  /** Override albedo and normal prefilter networks. Default packaged filters for cleanAuxLarge, otherwise undefined. */ auxiliaryModelUrls?: OIDNAuxiliaryModelUrls;
  /** Spatial partitioning. Defaults to auto, or none for every-sample previews. */
  tiling?: OIDNTiling;
  /** Target GPU time per submission for tiles and row strips. Default 16 ms. */
  targetSubmitMs?: number;
  /** Experimental execution backend. Default auto (WGSL). */
  experimental?: {
    /** Default auto uses WGSL. Select webnn to opt into WebNN. */
    engine?: OIDNEngine;
  };
  /** @deprecated Use experimental.engine. Execution backend. Default auto (native WGSL unless WebNN is selected). */ engine?: OIDNEngine;
  /** WGSL precision. Default auto (fp16 when shader-f16 is available). */ precision?: OIDNPrecision;
  /** @deprecated Use tiling and targetSubmitMs. Adaptive tile controller. Default enabled with minTileSize 256, initialTileSize 432, targetTileTimeMs 16, adjustmentStep 16. */ dynamicTile?: OIDNDynamicTileSetting;
  /** @deprecated Use tiling for fixed or adaptive tiles. Limits the adaptive tile edge when set. Default undefined. */ maxTileSize?: number;
  /** Aborts the initial weight download for a shared network. Default undefined. */ signal?: AbortSignal;
}
/** OIDN options for caller-owned GPU buffers. Choose a packaged model or an explicit network URL. */
export type OIDNFilterOptions = OIDNSettings & (
  | {
    /** Packaged network. Default standard. */ model?: OIDNModel;
    /** Weight directory override. Default bundled standard/small assets and CDN large weights. */ weightsBaseUrl?: string | URL;
    weightsUrl?: never; aux?: never; hdr?: never; hdrTransfer?: never;
  }
  | {
    /** Custom network file. Required in this branch; failures never fall back to CDN. */ weightsUrl: string | URL;
    /** Custom model consumes albedo and normal. Default true. */ aux?: boolean;
    /** Custom model consumes HDR color. Default true. */ hdr?: boolean;
    /** Custom model HDR encoding. Default pu. */ hdrTransfer?: OIDNHDRTransfer;
    model?: never; weightsBaseUrl?: never;
  }
);
export const OIDN_OPTION_KEYS = ['model', 'weightsBaseUrl', 'weightsUrl', 'aux', 'hdr', 'hdrTransfer', 'auxiliaryModelUrls', 'engine', 'experimental', 'precision', 'tiling', 'targetSubmitMs', 'dynamicTile', 'maxTileSize', 'signal'];

function isURL(value: unknown): value is string | URL {
  return (typeof value === 'string' && value.length > 0) || value instanceof URL;
}

export function validateOIDNTiling(tiling: OIDNTiling | undefined) {
  if (tiling === undefined || tiling === 'auto' || tiling === 'none' || tiling === 'tiles') return;
  if (!tiling || typeof tiling !== 'object' || !Number.isSafeInteger(tiling.tileSize) || tiling.tileSize < 1 ||
      Object.keys(tiling).some(key => key !== 'tileSize')) throw new Error('Invalid OIDN tiling or tileSize.');
}

export function validateOIDNOptions(options: OIDNFilterOptions) {
  validateOIDNTiling(options.tiling);
  if (options.targetSubmitMs !== undefined && (!Number.isFinite(options.targetSubmitMs) || options.targetSubmitMs <= 0)) throw new Error('targetSubmitMs must be positive and finite.');
  if (options.experimental !== undefined) {
    const value = options.experimental;
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'engine') ||
        (value.engine !== undefined && !['auto', 'wgsl', 'webnn'].includes(value.engine))) throw new Error('Invalid OIDN experimental engine.');
  }
  if (options.weightsUrl !== undefined) {
    if (options.model !== undefined || options.weightsBaseUrl !== undefined) throw new Error('weightsUrl is mutually exclusive with model and weightsBaseUrl.');
  } else if (options.aux !== undefined || options.hdr !== undefined || options.hdrTransfer !== undefined) throw new Error('aux, hdr and hdrTransfer require weightsUrl.');
  for (const key of ['weightsUrl', 'weightsBaseUrl'] as const) if (options[key] !== undefined && !isURL(options[key])) throw new Error(`${key} must be a nonempty string or URL.`);
  if (options.auxiliaryModelUrls !== undefined) {
    const urls = options.auxiliaryModelUrls;
    if (!urls || !isURL(urls.albedo) || !isURL(urls.normal) || Object.keys(urls).some(key => !['albedo', 'normal'].includes(key))) throw new Error('auxiliaryModelUrls requires only albedo and normal URLs.');
  }
  for (const [key, values] of [['engine', ['auto', 'wgsl', 'webnn']], ['precision', ['auto', 'fp32', 'fp16']], ['hdrTransfer', ['pu', 'log']]] as const) {
    if (options[key] !== undefined && !(values as readonly string[]).includes(options[key]!)) throw new Error(`Unknown OIDN ${key}.`);
  }
  for (const key of ['aux', 'hdr'] as const) if (options[key] !== undefined && typeof options[key] !== 'boolean') throw new Error(`${key} must be boolean.`);
  if (options.dynamicTile !== undefined && typeof options.dynamicTile !== 'boolean') {
    if (!options.dynamicTile || typeof options.dynamicTile !== 'object') throw new Error('dynamicTile must be boolean or tile settings.');
    for (const [key, value] of Object.entries(options.dynamicTile)) {
      if (!['minTileSize', 'initialTileSize', 'targetTileTimeMs', 'adjustmentStep'].includes(key) || (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0))) throw new Error(`Invalid dynamicTile ${key}.`);
    }
  }
  if (options.model !== undefined && !['standard', 'small', 'cleanAuxLarge'].includes(options.model)) throw new Error('Unknown OIDN model.');
  if (options.maxTileSize !== undefined && (!Number.isInteger(options.maxTileSize) || options.maxTileSize < 1)) throw new Error('maxTileSize must be a positive integer.');
}

export function snapshotOIDNOptions<T extends OIDNFilterOptions>(options: T): Readonly<T> {
  const next = {...options};
  if (options.weightsBaseUrl !== undefined) next.weightsBaseUrl = String(options.weightsBaseUrl);
  if (options.weightsUrl !== undefined) next.weightsUrl = String(options.weightsUrl);
  if (options.auxiliaryModelUrls !== undefined) next.auxiliaryModelUrls = Object.freeze({albedo: String(options.auxiliaryModelUrls.albedo), normal: String(options.auxiliaryModelUrls.normal)});
  if (typeof options.tiling === 'object') next.tiling = Object.freeze({...options.tiling});
  if (options.experimental) next.experimental = Object.freeze({...options.experimental});
  if (typeof options.dynamicTile === 'object') next.dynamicTile = Object.freeze({...options.dynamicTile});
  return Object.freeze(next);
}

const defaultAdaptiveTiles = {minTileSize: 256, initialTileSize: 432, adjustmentStep: 16};

// Keep the upstream adaptive controller only for 0.6 options which have no
// exact replacement, such as a caller-specified upper bound on adaptive tiles.
export function oidnExecutionOptions(options: OIDNSettings) {
  const legacy = typeof options.dynamicTile === 'object' ? options.dynamicTile : undefined;
  const fixed = options.dynamicTile === false && options.tiling === undefined;
  return {
    experimental: {engine: options.experimental?.engine ?? options.engine ?? 'auto'},
    precision: options.precision ?? 'auto',
    targetSubmitMs: options.targetSubmitMs ?? legacy?.targetTileTimeMs ?? 16,
    tiling: options.tiling ?? (fixed ? {tileSize: options.maxTileSize ?? 512} : undefined),
    maxTileSize: options.tiling === undefined && !fixed ? options.maxTileSize : undefined,
    dynamicTile: legacy && {
      minTileSize: legacy.minTileSize ?? defaultAdaptiveTiles.minTileSize,
      initialTileSize: legacy.initialTileSize ?? defaultAdaptiveTiles.initialTileSize,
      adjustmentStep: legacy.adjustmentStep ?? defaultAdaptiveTiles.adjustmentStep
    }
  };
}

export function interactiveOIDNTiling(options: Pick<OIDNFilterOptions, 'model' | 'tiling' | 'maxTileSize'>): 'none' | undefined {
  if (options.model === 'small' && options.tiling === undefined && options.maxTileSize === undefined) return 'none';
  return undefined;
}

export function oidnDenoiserKey(options: Readonly<OIDNFilterOptions>) {
  const execution = oidnExecutionOptions(options);
  return JSON.stringify({type: 'oidn',
    ...(options.weightsUrl === undefined ? {model: options.model ?? 'standard', weightsBaseUrl: options.weightsBaseUrl?.toString()} : {weightsUrl: String(options.weightsUrl), aux: options.aux ?? true, hdr: options.hdr ?? true, hdrTransfer: options.hdrTransfer ?? 'pu'}),
    auxiliaryModelUrls: options.auxiliaryModelUrls && {albedo: String(options.auxiliaryModelUrls.albedo), normal: String(options.auxiliaryModelUrls.normal)},
    ...execution,
    // Every-sample renders override a legacy fixed size with a whole-image run.
    previewTiling: options.tiling ?? 'none',
    dynamicTile: execution.dynamicTile ?? defaultAdaptiveTiles
  });
}
