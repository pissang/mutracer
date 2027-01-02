import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {encodeVideo} from '../src/engine/videoExport';
import {temporalStatus} from '../src/components/TemporalExportProgress';

const media = vi.hoisted(() => ({
  codecs: vi.fn(), add: vi.fn(), cancel: vi.fn(), close: vi.fn(), draw: vi.fn(), finish: vi.fn()
}));
vi.mock('mediabunny', () => ({
  BufferTarget: class { buffer = new ArrayBuffer(10); },
  CanvasSource: class { add = media.add; },
  Output: class {
    state = 'pending';
    addVideoTrack() {}
    start() { this.state = 'started'; }
    cancel = media.cancel;
    finalize() { this.state = 'finalized'; }
  },
  Mp4OutputFormat: class {}, WebMOutputFormat: class {},
  QUALITY_HIGH: 1, canEncodeVideo: media.codecs
}));

beforeEach(() => {
  vi.resetAllMocks();
  media.codecs.mockResolvedValue(true);
  vi.stubGlobal('document', {createElement: () => ({getContext: () => ({drawImage: media.draw})})});
  vi.stubGlobal('createImageBitmap', async () => ({close: media.close}));
});
afterEach(() => vi.unstubAllGlobals());

async function* frames() {
  for (let i = 0; i < 3; i++) yield new Blob();
}

it('encodes the shot at exact frame times and pads odd dimensions without resampling', async () => {
  const blob = await encodeVideo('mp4', 99, 71, 24, frames(), new AbortController().signal, media.finish);
  expect(blob.type).toBe('video/mp4');
  expect(media.codecs).toHaveBeenCalledWith('avc', expect.objectContaining({width: 100, height: 72, frameRate: 24}));
  expect(media.add.mock.calls).toEqual([[0, 1/24], [1/24, 1/24], [2/24, 1/24]]);
  expect(media.draw).toHaveBeenCalledWith(expect.anything(), 0, 0);
  expect(media.close).toHaveBeenCalledTimes(3);
  expect(media.finish).toHaveBeenCalledOnce();
  expect(media.cancel).not.toHaveBeenCalled();
});

it('checks codec availability before consuming the first render', async () => {
  media.codecs.mockResolvedValue(false);
  const input = frames();
  const next = vi.spyOn(input, 'next');
  await expect(encodeVideo('webm', 640, 480, 30, input, new AbortController().signal, media.finish))
    .rejects.toThrow('PNG ZIP');
  expect(media.codecs.mock.calls.map(([name]) => name)).toEqual(['vp9', 'vp8']);
  expect(next).not.toHaveBeenCalled();
});

it('cancels the encoder when rendering stops', async () => {
  const controller = new AbortController();
  media.add.mockImplementationOnce(() => controller.abort());
  await expect(encodeVideo('mp4', 640, 480, 30, frames(), controller.signal, media.finish))
    .rejects.toMatchObject({name: 'AbortError'});
  expect(media.add).toHaveBeenCalledOnce();
  expect(media.cancel).toHaveBeenCalledOnce();
  expect(media.finish).not.toHaveBeenCalled();
});

it('distinguishes first-frame setup from waiting for lookahead and flushing outputs', () => {
  const first = {stage:'final' as const, frame:1, frames:5, samples:4, target:4, filtered:0};
  expect(temporalStatus({...first, samples:0})).toContain('first frame');
  expect(temporalStatus(first)).toContain('Preparing temporal');
  expect(temporalStatus({...first, frame:2, firstOutput:3})).toContain('history');
  expect(temporalStatus({...first, frame:3, firstOutput:3})).toContain('encoding frame 1');
  expect(temporalStatus({...first, stage:'filtering', frame:5, filtered:4})).toContain('encoding frame 5');
});
