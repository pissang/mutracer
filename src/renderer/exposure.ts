import {exposureShader} from './wgsl/exposure.wgsl.js';

export interface AutoExposureOptions {
  /** Timeline seconds. Default wall clock for present(), frame index / 24 for offline temporal frames. */ time?: number;
  /** Spatial weighting. Default centerWeighted. */ metering?: 'average' | 'centerWeighted' | 'focus';
  /** Normalized screen coordinates from top left. Default center. */ focusPoint?: readonly [number, number];
  /** Exposure bias in stops. Default 0. */ compensation?: number;
  /** Lower automatic offset in stops. Default -6. */ minEV?: number;
  /** Upper automatic offset in stops. Default 6. */ maxEV?: number;
  /** Darkening speed in EV/s when the scene brightens. Default 3. */ speedUp?: number;
  /** Brightening speed in EV/s when the scene darkens. Default 1.5. */ speedDown?: number;
  /** Highlight protection from 0 to 1. Default 0.5. */ highlightProtection?: number;
  /** Freeze the automatic offset after initialization. Default false. */ locked?: boolean;
}

export function exposureOptions(o: AutoExposureOptions) {
  const {metering='centerWeighted', focusPoint=[.5,.5], compensation=0, minEV=-6, maxEV=6,
    speedUp=3, speedDown=1.5, highlightProtection=.5, locked=false}=o;
  if ((o.time!==undefined && !Number.isFinite(o.time)) || typeof locked!=='boolean' || !['average','centerWeighted','focus'].includes(metering) || focusPoint.length!==2 ||
      !focusPoint.every(v=>v>=0 && v<=1) || minEV>maxEV || speedUp<0 || speedDown<0 ||
      highlightProtection<0 || highlightProtection>1 ||
      ![...focusPoint,compensation,minEV,maxEV,speedUp,speedDown,highlightProtection].every(v=>Number.isFinite(Math.fround(v))))
    throw new RangeError('Invalid autoExposure settings.');
  const [x,y]=metering==='focus'?focusPoint:[.5,.5];
  return {x,y,focus:metering==='focus',falloff:metering==='average'?0:metering==='focus'?48:12,compensation,minEV,maxEV,speedUp,speedDown,highlightProtection,locked};
}

type Options=ReturnType<typeof exposureOptions>;
const texturePipelines=new WeakMap<GPUDevice,GPUComputePipeline>();
const bufferPipelines=new WeakMap<GPUDevice,GPUComputePipeline>();
export async function meterGPU(device: GPUDevice, image: GPUTexture | GPUBuffer, width:number, height:number, o:Options,
  previous:number|undefined, seconds:number, depth?:GPUTexture, distance=0) {
  const buffer=image instanceof GPUBuffer;
  const pipelines=buffer?bufferPipelines:texturePipelines;
  let pipeline=pipelines.get(device);
  if (!pipeline) {
    pipeline=device.createComputePipeline({layout:'auto',compute:{module:device.createShaderModule({code:exposureShader(buffer)}),entryPoint:'main'}});
    pipelines.set(device,pipeline);
  }
  const params=device.createBuffer({size:64,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC,mappedAtCreation:true});
  const result=device.createBuffer({size:4,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  try {
    new Float32Array(params.getMappedRange()).set([width,height,o.x,buffer?1-o.y:o.y,o.falloff,depth?distance:0,o.highlightProtection,
      o.compensation,o.minEV,o.maxEV,previous??0,o.speedUp,o.speedDown,seconds,Number(previous===undefined),1]);
    params.unmap();
    const encoder=device.createCommandEncoder(), pass=encoder.beginComputePass();
    pass.setPipeline(pipeline);
    const entries: GPUBindGroupEntry[]=[
      {binding:0,resource:buffer?{buffer:image}:image.createView()},{binding:1,resource:{buffer:params}}];
    if (!buffer) entries.push({binding:2,resource:(depth??image).createView()});
    pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));
    pass.dispatchWorkgroups(1); pass.end();
    encoder.copyBufferToBuffer(params,40,result,0,4);
    device.queue.submit([encoder.finish()]);
    await result.mapAsync(GPUMapMode.READ);
    return new Float32Array(result.getMappedRange())[0];
  } finally { params.destroy(); result.destroy(); }
}

// WebGL 2 lacks compute. Use the same grid, log histogram and time response.
export function meterCPU({data,width,height}:{data:Float32Array;width:number;height:number},o:Options,
  previous:number|undefined,seconds:number,depth?:Float32Array,distance=0) {
  const bins=new Float64Array(256);
  let total=0;
  for(let i=0;i<4096;i++){
    const x=(i%64+.5)/64,y=(Math.floor(i/64)+.5)/64;
    const p=4*(Math.floor(y*height)*width+Math.floor(x*width));
    const l=data[p]*.2126+data[p+1]*.7152+data[p+2]*.0722;
    if(!(l>0)) continue;
    let w=.18+Math.exp(-o.falloff*((x-o.x)**2+(y-o.y)**2));
    if(depth && distance>0) w*=1+.6*Math.exp(-8*Math.abs(depth[p]/distance-1));
    const b=Math.max(0,Math.min(254,Math.log2(l)*8+128)), j=Math.floor(b);
    bins[j]+=w*(1-b+j); bins[j+1]+=w*(b-j); total+=w;
  }
  if(!total) return previous??0;
  const clamp=(x:number,a:number,b:number)=>Math.max(a,Math.min(b,x));
  let sum=0,top=0,c=0;
  bins.forEach((weight,j)=>{
    const next=c+weight/total,ev=(j-128)/8;
    sum+=ev*(clamp(next,.05,.98)-clamp(c,.05,.98));
    top+=ev*(clamp(next,.9,.99)-clamp(c,.9,.99));
    c=next;
  });
  const mid=Math.log2(.18)-sum/.93;
  const goal=clamp(mid-o.highlightProtection*Math.max(0,mid+top/.09-3)+o.compensation,o.minEV,o.maxEV);
  if(previous===undefined) return goal;
  const diff=goal-previous, rate=diff<0?o.speedUp:o.speedDown;
  const step=Math.min(rate*seconds,Math.max(0,Math.abs(diff)-.025)*(1-Math.exp(-rate*seconds)));
  return clamp(previous+Math.sign(diff)*step,o.minEV,o.maxEV);
}
