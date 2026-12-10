import { afterEach, describe, expect, it, vi } from 'vitest';
import type Engine from '../../src/Engine';

const loadDenoiser = vi.hoisted(() => vi.fn());
vi.mock('oidn-webgpu', () => ({ loadDenoiser }));

import {
  resolveOIDNAuxiliaryModelUrls,
  resolveOIDNModelUrl
} from '../../src/oidn';
import { loadOIDNNetwork } from '../../src/renderer/oidnNetwork';
import { readFileSync } from 'node:fs';
import { OIDN_WEIGHTS_PACKAGE_VERSION, OIDN_WEIGHTS_PACKAGE, DEFAULT_OIDN_WEIGHTS_PACKAGE_BASE_URL, DEFAULT_OIDN_WEIGHTS_BASE_URL } from '../../src/oidn';

function createEngine(usingWebGPU = true) {
  return {
    init: vi.fn().mockResolvedValue({ backend: usingWebGPU ? 'webgpu' : 'webgl' }),
    device: usingWebGPU ? ({} as GPUDevice) : undefined,
    backend: usingWebGPU ? 'webgpu' : 'webgl',
    _getWeights: (_key: string, load: () => Promise<ArrayBuffer>) => load(),
    oidn: undefined,
    samplingPattern: 'sobol'
  } as unknown as Engine & {samplingPattern: string; oidn?: import('../../src/renderer/oidnNetwork').OIDNDenoiser};
}

describe('OIDN option loading', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['sobol', 'zsobol', 'random'] as const)('returns an unattached OIDN instance without changing %s sampling', async pattern => {
    const engine = createEngine();
    engine.samplingPattern = pattern;
    const weights = new Uint8Array([0xD7, 0x41, 0, 0]).buffer;
    const denoiser = {
      auxiliaryDenoisers: undefined as import('../../src/renderer/oidnNetwork').OIDNDenoiser['auxiliaryDenoisers'],
      getRuntimeInfo: () => ({aux: true}),
      dispose: vi.fn(),
      prepareForImage: vi.fn().mockResolvedValue(undefined),
      denoise: vi.fn()
    };
    const albedoDenoiser = {
      getRuntimeInfo: () => ({aux: false}),
      dispose: vi.fn(),
      prepareForImage: vi.fn().mockResolvedValue(undefined),
      denoise: vi.fn()
    };
    const normalDenoiser = {
      getRuntimeInfo: () => ({aux: false}),
      dispose: vi.fn(),
      prepareForImage: vi.fn().mockResolvedValue(undefined),
      denoise: vi.fn()
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: vi.fn().mockResolvedValue(weights)
      })
    );
    loadDenoiser
      .mockResolvedValueOnce(denoiser)
      .mockResolvedValueOnce(albedoDenoiser)
      .mockResolvedValueOnce(normalDenoiser);

    await expect(
      loadOIDNNetwork(engine, {
        type: 'oidn',
        model: 'cleanAuxLarge',
        tiling: {tileSize: 1024},
        targetSubmitMs: 8,
        weightsBaseUrl: '/oidn/weights/'
      })
    ).resolves.toBe(denoiser);

    expect(fetch).toHaveBeenCalledWith(
      '/oidn/weights/rt_hdr_calb_cnrm_large.tza',
      { signal: undefined }
    );
    expect(fetch).toHaveBeenCalledWith('/oidn/weights/rt_alb_large.tza', {
      signal: undefined
    });
    expect(fetch).toHaveBeenCalledWith('/oidn/weights/rt_nrm_large.tza', {
      signal: undefined
    });
    expect(engine.samplingPattern).toBe(pattern);
    expect(engine.oidn).toBeUndefined();
    expect(denoiser.auxiliaryDenoisers).toEqual({
      albedo: albedoDenoiser,
      normal: normalDenoiser
    });
    for (const filter of [denoiser, albedoDenoiser, normalDenoiser]) {
      expect(filter.prepareForImage).not.toHaveBeenCalled();
    }
    expect(loadDenoiser).toHaveBeenCalledWith(
      weights,
      expect.objectContaining({ device: {}, hdr: true, hdrTransfer: 'pu', targetSubmitMs: 8 })
    );
    expect(loadDenoiser).toHaveBeenNthCalledWith(
      2,
      weights,
      expect.objectContaining({ device: {}, hdr: false, targetSubmitMs: 8 })
    );
    expect(loadDenoiser).toHaveBeenNthCalledWith(
      3,
      weights,
      expect.objectContaining({ device: {}, hdr: false, targetSubmitMs: 8 })
    );
  });

  it('can load a custom model URL without attaching it', async () => {
    const engine = createEngine();
    const denoiser = {getRuntimeInfo: () => ({aux: false}), dispose: vi.fn(), denoise: vi.fn() };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([0xD7, 0x41]).buffer)
      })
    );
    loadDenoiser.mockResolvedValue(denoiser);

    await loadOIDNNetwork(engine, {
      type: 'oidn', weightsUrl: '/custom/model.tza',
      aux: false,
      hdr: true,
      hdrTransfer: 'log'
    });

    expect(engine.samplingPattern).toBe('sobol');
    expect(engine.oidn).toBeUndefined();
    expect(loadDenoiser).toHaveBeenCalledWith(
      expect.any(ArrayBuffer),
      expect.objectContaining({ device: {}, hdr: true, hdrTransfer: 'log' })
    );
  });

  it('resolves the packaged realtime small model', () => {
    expect(resolveOIDNModelUrl('small', '/assets/oidn')).toBe(
      '/assets/oidn/rt_hdr_alb_nrm_small.tza'
    );
  });

  it('reports WebGPU and HTTP failures clearly', async () => {
    const webglEngine = createEngine(false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      loadOIDNNetwork(webglEngine, {type: 'oidn'})
    ).rejects.toThrow('OIDN requires a WebGPU engine.');
    expect(fetchMock).not.toHaveBeenCalled();

    const webgpuEngine = createEngine();
    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found'
    });
    await expect(
      loadOIDNNetwork(webgpuEngine, {type: 'oidn', weightsUrl: '/custom/missing.tza'})
    ).rejects.toThrow(
      'Failed to load OIDN weights from /custom/missing.tza: 404 Not Found'
    );
  });

  it('resolves packaged models against a custom weights directory', () => {
    expect(resolveOIDNModelUrl('standard', '/assets/oidn')).toBe(
      '/assets/oidn/rt_hdr_alb_nrm.tza'
    );
    expect(resolveOIDNAuxiliaryModelUrls('/assets/oidn')).toEqual({
      albedo: '/assets/oidn/rt_alb_large.tza',
      normal: '/assets/oidn/rt_nrm_large.tza'
    });
  });

  it('preserves URL-object coercion and empty string directories', () => {
    const base = new URL('https://example.test/weights/');
    expect(resolveOIDNModelUrl('small', base)).toBe(
      'https://example.test/weights/rt_hdr_alb_nrm_small.tza'
    );
    expect(resolveOIDNAuxiliaryModelUrls(base)).toEqual({
      albedo: 'https://example.test/weights/rt_alb_large.tza',
      normal: 'https://example.test/weights/rt_nrm_large.tza'
    });
    expect(resolveOIDNModelUrl('small', '')).toBe('/rt_hdr_alb_nrm_small.tza');
    expect(resolveOIDNAuxiliaryModelUrls('')).toEqual({
      albedo: '/rt_alb_large.tza',
      normal: '/rt_nrm_large.tza'
    });
  });

  it.each(['standard', 'small'] as const)('defaults %s to a bundled asset', model => {
    expect(resolveOIDNModelUrl(model)).toMatch(new RegExp(`^file:.*?/oidn/weights/${model === 'small' ? 'rt_hdr_alb_nrm_small' : 'rt_hdr_alb_nrm'}\\.tza$`));
  });

  it('pins the complete networks to the independent weights package', () => {
    const template = JSON.parse(readFileSync(new URL('../../oidn/package/package.json', import.meta.url), 'utf8'));
    expect(OIDN_WEIGHTS_PACKAGE_VERSION).toBe(template.version);
    expect(OIDN_WEIGHTS_PACKAGE).toBe(template.name);
    expect(resolveOIDNModelUrl('cleanAuxLarge')).toBe(`${DEFAULT_OIDN_WEIGHTS_PACKAGE_BASE_URL}rt_hdr_calb_cnrm_large.tza`);
    expect(resolveOIDNAuxiliaryModelUrls()).toEqual({
      albedo: `${DEFAULT_OIDN_WEIGHTS_PACKAGE_BASE_URL}rt_alb_large.tza`,
      normal: `${DEFAULT_OIDN_WEIGHTS_PACKAGE_BASE_URL}rt_nrm_large.tza`
    });
  });

  it('falls back for HTML/non-TZA bundled assets and warns only once', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn().mockImplementation(async (url: string) => ({
      ok: true,
      arrayBuffer: async () => url.startsWith('file:')
        ? new TextEncoder().encode('<html>Vite fallback</html>').buffer
        : new Uint8Array([0xD7, 0x41]).buffer
    }));
    vi.stubGlobal('fetch', fetchMock);
    loadDenoiser.mockResolvedValue({ getRuntimeInfo: () => ({aux: true}), dispose() {} });
    try {
      for (const model of ['standard', 'small'] as const) {
        await loadOIDNNetwork(createEngine(), {type: 'oidn', model});
        expect(fetchMock).toHaveBeenCalledWith(resolveOIDNModelUrl(model, DEFAULT_OIDN_WEIGHTS_BASE_URL), { signal: undefined });
      }
      expect(warning).toHaveBeenCalledOnce();
      expect(warning.mock.calls[0][0]).toContain('optimizeDeps');
    } finally { warning.mockRestore(); }
  });

  it.each(['base', 'custom', 'aux'] as const)('does not fall back for explicit %s URLs', async kind => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });
    vi.stubGlobal('fetch', fetchMock);
    const engine = createEngine();
    const loading = kind === 'custom'
      ? loadOIDNNetwork(engine, {type: 'oidn', weightsUrl: '/custom.tza'})
      : loadOIDNNetwork(engine, kind === 'base' ? {type: 'oidn', weightsBaseUrl: '/own' }
        : {type: 'oidn', model: 'cleanAuxLarge', auxiliaryModelUrls: { albedo: '/own/albedo', normal: '/own/normal' } });
    await expect(loading).rejects.toThrow();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith(DEFAULT_OIDN_WEIGHTS_BASE_URL))).toHaveLength(0);
  });

  it('rejects HTML from an explicit URL without a fallback', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new TextEncoder().encode('<html>').buffer });
    vi.stubGlobal('fetch', fetchMock);
    await expect(loadOIDNNetwork(createEngine(), {type: 'oidn', weightsUrl: '/own.tza'})).rejects.toThrow('expected magic D7 41');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('explains how to self-host missing large networks', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' }));
    await expect(loadOIDNNetwork(createEngine(), {type: 'oidn', model: 'cleanAuxLarge'})).rejects.toThrow('Self-host node_modules/oidn-weights/*.tza and pass weightsBaseUrl');
  });
});

it('passes all custom network execution settings and cleans partially loaded prefilters', async () => {
  const engine = createEngine(), network = {getRuntimeInfo: () => ({aux: true}), dispose: vi.fn()}, albedo = {getRuntimeInfo: () => ({aux: false}), dispose: vi.fn()};
  const weights = new Uint8Array([0xD7, 0x41]).buffer;
  vi.stubGlobal('fetch', vi.fn(async () => ({ok: true, arrayBuffer: async () => weights})));
  loadDenoiser.mockReset().mockResolvedValueOnce(network).mockResolvedValueOnce(albedo).mockRejectedValueOnce(new Error('normal failed'));
  try {
    await expect(loadOIDNNetwork(engine, {type: 'oidn', weightsUrl: '/custom.tza', auxiliaryModelUrls: {albedo: '/a.tza', normal: '/n.tza'}, engine: 'webnn', precision: 'fp16', dynamicTile: false, maxTileSize: 1024})).rejects.toThrow('normal failed');
    expect(loadDenoiser).toHaveBeenNthCalledWith(1, weights, expect.objectContaining({device: {}, hdr: true, hdrTransfer: 'pu', experimental: {engine: 'webnn'}, precision: 'fp16'}));
    expect(network.dispose).toHaveBeenCalledOnce(); expect(albedo.dispose).toHaveBeenCalledOnce();
  } finally {vi.unstubAllGlobals();}
});
