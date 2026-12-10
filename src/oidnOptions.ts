import type {OIDNModel, OIDNPriority, OIDNTiling, OIDNEngine, OIDNPrecision, OIDNHDRTransfer, OIDNDynamicTileSetting, OIDNAuxiliaryModelUrls} from './oidn.js';

/** Loading and execution options shared by both OIDN network sources. */
interface OIDNSettings {
  /** Override albedo and normal prefilter networks. Default packaged filters for cleanAuxLarge, otherwise undefined. */ auxiliaryModelUrls?: OIDNAuxiliaryModelUrls;
  /** How inference shares the GPU. Defaults to throughput for every-sample renders and responsive otherwise. */
  priority?: OIDNPriority;
  /** @deprecated Use priority. 'none' requests throughput; other values select responsive. Default undefined. */
  tiling?: OIDNTiling;
  /** Target GPU time per responsive submission. Default 16 ms. */
  targetSubmitMs?: number;
  /** Experimental execution backend. Default auto (WGSL). */
  experimental?: {
    /** Default auto uses WGSL. Select webnn to opt into WebNN. */
    engine?: OIDNEngine;
  };
  /** @deprecated Use experimental.engine. Execution backend. Default auto (native WGSL unless WebNN is selected). */ engine?: OIDNEngine;
  /** WGSL precision. Default auto (fp16 when shader-f16 is available). */ precision?: OIDNPrecision;
  /** @deprecated Use targetSubmitMs. Only targetTileTimeMs still applies. Default undefined. */ dynamicTile?: OIDNDynamicTileSetting;
  /** @deprecated OIDN chooses tile sizes automatically. This option is ignored. Default undefined. */ maxTileSize?: number;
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
export const OIDN_OPTION_KEYS = ['model', 'weightsBaseUrl', 'weightsUrl', 'aux', 'hdr', 'hdrTransfer', 'auxiliaryModelUrls', 'engine', 'experimental', 'precision', 'priority', 'tiling', 'targetSubmitMs', 'dynamicTile', 'maxTileSize', 'signal'];

function isURL(value: unknown): value is string | URL {
  return (typeof value === 'string' && value.length > 0) || value instanceof URL;
}

export function validateOIDNPriority(priority: OIDNPriority | undefined) {
  if (priority !== undefined && priority !== 'responsive' && priority !== 'throughput') {
    throw new Error('Invalid OIDN priority.');
  }
}

export function validateOIDNTiling(tiling: OIDNTiling | undefined) {
  if (tiling === undefined || tiling === 'auto' || tiling === 'none' || tiling === 'tiles') return;
  if (!tiling || typeof tiling !== 'object' || !Number.isSafeInteger(tiling.tileSize) || tiling.tileSize < 1 ||
      Object.keys(tiling).some(key => key !== 'tileSize')) throw new Error('Invalid OIDN tiling or tileSize.');
}

export function validateOIDNOptions(options: OIDNFilterOptions) {
  validateOIDNPriority(options.priority);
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

export function oidnExecutionOptions(options: OIDNSettings) {
  const legacy = typeof options.dynamicTile === 'object' ? options.dynamicTile : undefined;
  return {
    experimental: {engine: options.experimental?.engine ?? options.engine ?? 'auto'},
    precision: options.precision ?? 'auto',
    targetSubmitMs: options.targetSubmitMs ?? legacy?.targetTileTimeMs ?? 16
  };
}

export function oidnPriority({priority, tiling}: Pick<OIDNSettings, 'priority' | 'tiling'>): OIDNPriority | undefined {
  return priority ?? (tiling === undefined ? undefined : tiling === 'none' ? 'throughput' : 'responsive');
}

export function interactiveOIDNPriority(options: Pick<OIDNFilterOptions, 'model' | 'priority' | 'tiling' | 'maxTileSize'>): OIDNPriority | undefined {
  return oidnPriority(options) ?? (options.model === 'small' && options.maxTileSize === undefined ? 'throughput' : undefined);
}

export function oidnDenoiserKey(options: Readonly<OIDNFilterOptions>) {
  return JSON.stringify({type: 'oidn',
    ...(options.weightsUrl === undefined ? {model: options.model ?? 'standard', weightsBaseUrl: options.weightsBaseUrl?.toString()} : {weightsUrl: String(options.weightsUrl), aux: options.aux ?? true, hdr: options.hdr ?? true, hdrTransfer: options.hdrTransfer ?? 'pu'}),
    auxiliaryModelUrls: options.auxiliaryModelUrls && {albedo: String(options.auxiliaryModelUrls.albedo), normal: String(options.auxiliaryModelUrls.normal)},
    ...oidnExecutionOptions(options),
    priority: oidnPriority(options)
  });
}
