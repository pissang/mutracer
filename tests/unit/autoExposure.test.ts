import {expect,it,vi} from 'vitest';
import Render from '../../src/Render';
import {exposureOptions, meterCPU} from '../../src/renderer/exposure';
import {renderFixture} from '../helpers/renderPipeline';
import table from '../fixtures/display-order.json';

it('applies timeline EV relative to the manual base and preserves accumulation',async()=>{
  const {engine,targets}=renderFixture({backend:'webgpu'});
  const render=new Render(engine,{width:1,height:1});
  render.refine();
  const d=engine.display;
  d.toneMappingExposure=2;
  expect(d.actualExposure).toBe(2);
  for(const row of table.autoExposure){
    d.autoExposure={locked:!!row.locked};
    if(row.cut)d.resetExposure();
    vi.mocked(targets[0].readOutput).mockResolvedValue({width:1,height:1,data:new Float32Array([row.gray,row.gray,row.gray,1])});
    await d.updateExposure(render,row.seconds);
    d.present(render);
    expect(Math.log2(d.actualExposure/2)).toBeCloseTo(row.ev,2);
    expect(targets[0].setToneMappingParams).toHaveBeenLastCalledWith(expect.objectContaining({exposure:d.actualExposure}));
  }
  expect(render.samples).toBe(1);
  d.autoExposure=undefined;
  expect(d.actualExposure).toBe(2);
  expect(()=>{d.autoExposure={minEV:2,maxEV:1};}).toThrow();
  engine.dispose();
});

it('keeps screen focus through foreground glass and uses available depth as a soft weight',()=>{
  const image={width:64,height:1,data:Float32Array.from({length:256},(_,i)=>i<128?.02:2)};
  const left=exposureOptions({metering:'focus',focusPoint:[.25,.5]});
  const avg=meterCPU(image,exposureOptions({metering:'average'}),undefined,0);
  const focus=meterCPU(image,left,undefined,0);
  const depth=Float32Array.from(image.data,(_,i)=>i<128?1:10);
  const glass=meterCPU(image,left,undefined,0,depth,10);
  expect(focus).toBeGreaterThan(glass);
  expect(glass).toBeGreaterThan(avg);
  expect(meterCPU(image,{...left,x:.75},undefined,0)).toBeLessThan(avg);
});

it('protects broad highlights and ignores isolated outliers and small changes',()=>{
  const read=(n:number,protection:number)=>meterCPU({width:64,height:1,
    data:Float32Array.from({length:256},(_,i)=>i<4*n?1000:.18)},
    exposureOptions({highlightProtection:protection}),undefined,0);
  expect(read(12,1)).toBeLessThan(read(12,0));
  expect(read(1,1)).toBeCloseTo(0,2);
  expect(meterCPU({width:1,height:1,data:new Float32Array(4).fill(.181)},exposureOptions({}),0,1)).toBe(0);
});
