import {describe, expect, it} from 'vitest';
import {continuesTemporalFrame, invalidateTemporalHistory, type TemporalFrameMetadata,
  type TemporalInvalidationConfig} from '../../src/temporal/invalidation.js';
import type {ColorRGB} from '../../src/types.js';

const scene = {};
const lit = new Map<number, ColorRGB>([[1, [1, 1, 1]]]);
const dark = new Map<number, ColorRGB>([[1, [0, 0, 0]]]);
const frame = (overrides: Partial<TemporalFrameMetadata> = {}): TemporalFrameMetadata => ({frameSequence: 1, scene,
  sceneRevision: 3, lightingRevision: 5, sampleSequenceOffset: 0, jittered: false, ...overrides});
const interactive: TemporalInvalidationConfig = {mode: 'viewport', historyInvalidation: 'auto'};
const offline: TemporalInvalidationConfig = {mode: 'offline', historyInvalidation: 'auto'};
const manual: TemporalInvalidationConfig = {mode: 'viewport', historyInvalidation: 'manual'};

/** Pushes `first`, then returns the decision for the next frame. */
function second(next: Partial<TemporalFrameMetadata>, config = interactive, first: Partial<TemporalFrameMetadata> = {}) {
  const previous = invalidateTemporalHistory(undefined, frame(first), config).next;
  return invalidateTemporalHistory(previous, frame({frameSequence: 2, sampleSequenceOffset: 1, ...next}), config);
}

describe('temporal history invalidation', () => {
  it('continues history across consecutive unchanged frames', () => {
    expect(invalidateTemporalHistory(undefined, frame({frameSequence: 7}), interactive).cut).toBe(false);
    expect(second({}).cut).toBe(false);
  });

  it.each([
    ['a different scene object', {scene: {}}],
    ['a scene revision', {sceneRevision: 4}],
    ['a skipped frame', {frameSequence: 3}],
    ['a lighting revision', {lightingRevision: 6}],
  ])('cuts interactive history on %s', (_, change) => {
    expect(second(change).cut).toBe(true);
  });

  it('cuts interactive history on an emission step and ignores small emission edits', () => {
    expect(second({emissions: dark}, interactive, {emissions: lit}).cut).toBe(true);
    expect(second({emissions: new Map<number, ColorRGB>([[1, [.9, 1, 1]]])}, interactive, {emissions: lit}).cut).toBe(false);
  });

  it.each([interactive, manual, offline])('handles jitter changes in $mode with $historyInvalidation invalidation', config => {
    expect(second({jittered: true}, config).cut).toBe(config.mode === 'viewport');
    expect(second({jittered: false}, config, {jittered: true}).cut).toBe(config.mode === 'viewport');
    expect(second({jittered: true}, config, {jittered: true}).cut).toBe(false);
  });

  it('keeps offline history across lighting and emission edits and versions the frame instead', () => {
    const lighting = second({lightingRevision: 6}, offline);
    expect(lighting.cut).toBe(false);
    expect(lighting.next.lightingRevision).toBe(6);
    const emission = second({emissions: dark}, offline, {emissions: lit});
    expect(emission.cut).toBe(false);
    expect(emission.next.lightingRevision).toBe(6);
    const after = invalidateTemporalHistory(emission.next, frame({frameSequence: 3, sampleSequenceOffset: 2}), offline);
    expect(after.next.lightingRevision).toBe(6);
    expect(after.next.emissions).toBe(dark);
  });

  it('ignores scene and lighting changes but respects frame gaps under manual invalidation', () => {
    for (const change of [{scene: {}}, {sceneRevision: 4}, {lightingRevision: 6}, {emissions: dark}]) {
      expect(second(change, manual, {emissions: lit}).cut).toBe(false);
    }
    expect(second({frameSequence: 3}, manual).cut).toBe(true);
    expect(second({lightingRevision: 6}, manual).next.lightingRevision).toBe(0);
  });

  it('reports a repeated sample sequence offset', () => {
    expect(second({sampleSequenceOffset: 0}).repeatedOffset).toBe(true);
    expect(second({}).repeatedOffset).toBe(false);
  });

  it('continues a frame only directly after it in the same scene and revision', () => {
    const previous = invalidateTemporalHistory(undefined, frame(), offline).next;
    expect(continuesTemporalFrame(undefined, frame())).toBe(false);
    expect(continuesTemporalFrame(previous, frame({frameSequence: 2}))).toBe(true);
    expect(continuesTemporalFrame(previous, frame({frameSequence: 3}))).toBe(false);
    expect(continuesTemporalFrame(previous, frame({frameSequence: 2, sceneRevision: 4}))).toBe(false);
    expect(continuesTemporalFrame(previous, frame({frameSequence: 2, scene: {}}))).toBe(false);
  });
});
