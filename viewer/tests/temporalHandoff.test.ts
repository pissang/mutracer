import {afterEach, expect, it, vi} from 'vitest';
import schedule from '../../tests/fixtures/display-schedule.json';

vi.hoisted(() => {
  vi.stubGlobal('location', {href: 'https://viewer.example.com/', search: '', hash: ''});
  vi.stubGlobal('document', {baseURI: 'https://viewer.example.com/'});
  vi.stubGlobal('window', {});
});

import {WebEngine} from '../src/engine/WebEngine';
import {TemporalPreviewResolution} from '../src/engine/temporalPreviewPolicy';
import {DEFAULT_SETTINGS} from '../src/store';

function fixture(filter: boolean, maxSamples = 16) {
  const final = {samples: 1, maxSamples, status: 'converging', _complete: true, _denoisedSampleCount: 0};
  const present = vi.fn((render: unknown) => render);
  const setPresenter = vi.fn();
  const reset = vi.fn();
  const viewer = Object.assign(Object.create(WebEngine.prototype), {
    settings: {...DEFAULT_SETTINGS, temporalPreview: true, denoiseWhileConverging: filter},
    temporalActive: true, temporalFrameOnCanvas: true, temporalHandoffDeadline: 350, temporalHandoffSnapshot: null,
    temporalResolution: new TemporalPreviewResolution(),
    temporal: {busy: false, reset}, final, loop: {_setTickPresenter: setPresenter, addSync: vi.fn()},
    engine: {backend: 'webgpu', display: {present}}
  });
  return {viewer, final, present, setPresenter, reset};
}

afterEach(() => vi.restoreAllMocks());

it.each(schedule.temporalHandoff)('$name', row => {
  const {viewer, final, present, setPresenter} = fixture(row.filter, row.maxSamples);
  viewer.settings.denoise = row.denoise ?? true;
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  for (const [index, event] of row.events.entries()) {
    if (event === 'filtered') final._denoisedSampleCount = 1;
    if (event === 'two') final.samples = 2;
    if (event === 'three') final.samples = 3;
    if (event === 'four') final.samples = 4;
    if (event.endsWith('Timeout') || event === 'timeout') clock.mockReturnValue(350);
    if (event === 'staleTimeout') final._complete = false;
    if (event === 'complete') final._complete = true;
    if (event === 'finished') final.status = 'finished';
    expect(Boolean(viewer.presentTemporalHandoff(event === 'preview' ? {} : final))).toBe(row.presented[index]);
  }
  expect(present).toHaveBeenCalledTimes(row.presented.filter(Boolean).length);
  expect(setPresenter).toHaveBeenCalledOnce();
  expect(viewer.temporalFrameOnCanvas).toBe(false);
});

it('gives a newly presented temporal image ownership of the canvas during a handoff', () => {
  const {viewer, setPresenter, present} = fixture(true);
  viewer.noteTemporalPresentation();
  expect(viewer.temporalHandoffDeadline).toBeUndefined();
  expect(viewer.temporalFrameOnCanvas).toBe(true);
  expect(setPresenter).toHaveBeenCalledWith();
  expect(present).not.toHaveBeenCalled();
});

it('restores ordinary presentation when temporal preview is turned off', () => {
  const {viewer, setPresenter, reset} = fixture(true);
  viewer.settings.temporalPreview = false;
  expect(viewer.tickTemporal(100)).toBe(false);
  expect(viewer.temporalFrameOnCanvas).toBe(false);
  expect(viewer.temporalHandoffDeadline).toBeUndefined();
  expect(setPresenter).toHaveBeenCalledWith();
  expect(reset).toHaveBeenCalledOnce();
});
