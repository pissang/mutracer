import {describe,expect,it} from 'vitest';
import {Scene,PerspectiveCamera} from 'three';
import {renderVideo} from '../../src/video';
import {videoSettings,renderFrames} from '../../src/video/frames';

const shot = {scene:new Scene(),camera:new PerspectiveCamera(),duration:.14};
describe('Three.js video inputs', () => {
  it('keeps portrait pixels, absolute frame indices and fractional durations', () => {
    const options = videoSettings({...shot,size:[360,640],temporal:{cuts:[1,{time:.083}]}});
    expect(options).toMatchObject({count:4,fps:24,spp:4,size:[360,640],preview:false,upscale:1});
    expect([...options.cuts]).toEqual([1,2]);
  });
  it('preserves the output size at every quality and accepts explicit samples', () => {
    for (const [preset,spp] of Object.entries({draft:1,fast:2,balanced:4,high:8,final:16})) {
      expect(videoSettings({...shot,preset,size:[512,512]})).toMatchObject({
        spp,preview:spp < 4,upscale:1,size:[512,512]
      });
    }
    expect(videoSettings({...shot,preset:'final',spp:32}).spp).toBe(32);
  });
  it('rejects incompatible filters, invalid cuts and impossible timelines before GPU work', async () => {
    expect(()=>renderFrames({...shot,upscale:2})).toThrow(/upscale/);
    expect(()=>renderFrames({...shot,temporal:{warmupFrames:0}})).toThrow(/warmupFrames/);
    expect(()=>renderFrames({...shot,temporal:{cuts:[4]}})).toThrow(/cut/);
    expect(()=>renderFrames({...shot,duration:Infinity})).toThrow(/frames/);
    expect(()=>renderFrames({...shot,preset:'constructor'})).toThrow(/preset/);
    await expect(renderVideo({...shot,size:[101,200]})).rejects.toThrow(/even/);
    await expect(renderVideo({...shot,signal:AbortSignal.abort()})).rejects.toMatchObject({name:'AbortError'});
  });
});
