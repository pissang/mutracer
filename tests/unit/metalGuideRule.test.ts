import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const { loadOIDNNetwork } = vi.hoisted(() => ({loadOIDNNetwork: vi.fn()}));
vi.mock('../../src/renderer/oidnNetwork', () => ({loadOIDNNetwork}));
import Render from '../../src/Render';
import { BuiltinTemporalDenoiser } from '../../src/temporal/builtin';
import type { Denoiser } from '../../src/main';
import { renderFixture } from '../helpers/renderPipeline';
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const custom: Denoiser = {denoise: async () => {}};
afterEach(() => { vi.restoreAllMocks(); });
beforeEach(() => loadOIDNNetwork.mockImplementation(async () => ({denoise: vi.fn(), dispose: vi.fn(), prepareForImage: vi.fn(async () => {})})));

describe('metal guide rule', () => {
  it('uses reflected metal guides only for OIDN on WebGPU', () => {
    const {engine} = renderFixture();
    const render = new Render(engine);
    expect(render._reflectedMetalGuides()).toBe(false);
    render.setDenoiser({type: 'oidn'}); expect(render._reflectedMetalGuides()).toBe(true);
    render.setDenoiser({type: 'oidn', model: 'small', schedule: 'progressive'}); expect(render._reflectedMetalGuides()).toBe(true);
    render.setDenoiser({type: 'jnlm'}); expect(render._reflectedMetalGuides()).toBe(false);
    render.setDenoiser({type: 'custom', denoiser: custom}); expect(render._reflectedMetalGuides()).toBe(false);
    render.setDenoiser(null); expect(render._reflectedMetalGuides()).toBe(false);
    engine.dispose();
  });
  it('follows an attached temporal denoiser instead of the render denoiser', () => {
    const {engine} = renderFixture();
    const render = new Render(engine, {denoiser: {type: 'jnlm'}});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const detach = new BuiltinTemporalDenoiser(engine).attach(render);
    expect(render._reflectedMetalGuides()).toBe(true);
    detach(); expect(render._reflectedMetalGuides()).toBe(false);
    const detachCustom = new BuiltinTemporalDenoiser(engine, {spatial: {type: 'custom', denoiser: custom}}).attach(render);
    expect(render._reflectedMetalGuides()).toBe(false);
    detachCustom(); warn.mockRestore(); engine.dispose();
  });
  it('lets a custom spatial or offline filter opt into OIDN guides without changing its identity', async () => {
    const {engine} = renderFixture();
    const filter = {type: 'custom', denoiser: custom} as const;
    const render = new Render(engine, {denoiser: filter});
    render.refine();
    await render.setDenoiser({...filter, oidnGuides: true});
    render.refine();
    expect(render.samples).toBe(1);
    expect(render._reflectedMetalGuides()).toBe(true);
    expect(() => render.setDenoiser({...filter, oidnGuides: 1 as unknown as boolean})).toThrow(/oidnGuides/);
    expect(render._reflectedMetalGuides()).toBe(true);
    await render.setDenoiser(null);
    const temporal = new BuiltinTemporalDenoiser(engine, {spatial: {...filter, oidnGuides: true}});
    const detach = temporal.attach(render);
    expect(render._reflectedMetalGuides()).toBe(true);
    detach();
    expect(render._reflectedMetalGuides()).toBe(false);
    temporal.dispose();
    engine.dispose();
  });
  it('restarts accumulation from zero only when the rule changes', async () => {
    const {engine, targets} = renderFixture();
    const render = new Render(engine, {denoiser: {type: 'jnlm'}});
    render.refine(); render.refine(); expect(render.samples).toBe(2);
    const restarts = () => vi.mocked(targets[0].restartSamples).mock.calls.length;
    const before = restarts();
    // Same rule: JNLM to none, then back.
    render.setDenoiser(null); render.refine(); render.setDenoiser({type: 'jnlm'}); render.refine();
    expect(render.samples).toBe(4); expect(restarts()).toBe(before);
    expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({reflectedMetalGuides: false}));
    // Rule change: JNLM to OIDN starts over.
    render.setDenoiser({type: 'oidn'}); await settle();
    render.refine(); expect(restarts()).toBe(before + 1); expect(render.samples).toBe(1);
    expect(targets[0].configure).toHaveBeenLastCalledWith(expect.objectContaining({reflectedMetalGuides: true}));
    // Same rule: another OIDN model, then another schedule.
    render.setDenoiser({type: 'oidn', model: 'small'}); await settle();
    render.refine(); expect(restarts()).toBe(before + 1); expect(render.samples).toBe(2);
    render.setDenoiser({type: 'oidn', model: 'small', schedule: 'every-sample'}); await settle();
    render.refine(); await settle(); expect(restarts()).toBe(before + 1); expect(render.samples).toBeGreaterThanOrEqual(2);
    // Rule change: OIDN to none.
    render.setDenoiser(null); render.refine(); expect(restarts()).toBe(before + 2); expect(render.samples).toBe(1);
    engine.dispose();
  });
});
