// Capture long, adaptive, shortLong, adaptiveShort, oneLong,
// adaptiveOne, halfShort, adaptiveHalf
// and adaptiveBudget with test-temporal-f2.mjs in the same F2_OUTPUT.
// CPU reference in display codes, independent of the shader's packed state.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

const root = resolve(process.env.F2_OUTPUT ?? '.cache/f2');
const read = (variant, file) => readFileSync(resolve(root,variant,file));
const metadata = variant => JSON.parse(read(variant,'run.json'));

function ramp(x,lo,hi) {
  const t = Math.min(1,Math.max(0,(x-lo)/(hi-lo)));
  return t*t*(3-2*t);
}

function reference(w,h) {
  const plane = fn => Float32Array.from({length:w*h},(_,i) => fn(i));
  const mirror = (x,n) => {
    const v = (x<0 ? -x-1 : x)%(2*n);
    return Math.min(v,2*n-1-v);
  };
  const sample = (a,i,x,y) => a[mirror(i%w+x,w)+w*mirror(Math.floor(i/w)+y,h)];
  function blur(a,sigma) {
    const radius = 4*sigma;
    const kernel = Array.from({length:2*radius+1},(_,i) => Math.exp(-.5*((i-radius)/sigma)**2));
    const sum = kernel.reduce((x,y) => x+y);
    for (const stride of [1,w]) {
      const n = stride===1 ? w : h;
      a = plane(i => {
        const at = Math.floor(i/stride)%n;
        let v = 0;
        for (let j=-radius;j<=radius;j++) v += kernel[j+radius]*a[i+(mirror(at+j,n)-at)*stride];
        return v/sum;
      });
    }
    return a;
  }
  const hp = (a,sigma) => {
    const low = blur(a,sigma);
    return a.map((v,i) => v-low[i]);
  };
  const y = rgb => plane(i => .2126*rgb[0][i]+.7152*rgb[1][i]+.0722*rgb[2][i]);
  const rms = (a,sigma) => blur(a.map(x => x*x),sigma).map(Math.sqrt);
  const product = (a,b) => blur(a.map((v,i) => v*b[i]),3);
  const rgb = bytes => {
    const codes = new Uint8ClampedArray(new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4));
    return [0,1,2].map(c => plane(i => codes[4*i+c]));
  };
  function prepare(a,b,epoch) {
    const A = y(a), B = y(b);
    const high = a.map((channel,c) => hp(channel.map((v,i) => v-b[c][i]),2));
    const residual = y(high);
    const gradient = (x,y) => plane(i => {
      const diff = k => sample(A,i,x+k*y,y+k*x)-sample(A,i,-x+k*y,-y+k*x);
      return (diff(-1)+2*diff(0)+diff(1))/8;
    });
    const dx = gradient(1,0), dy = gradient(0,1);
    const xx = product(dx,dx), yy = product(dy,dy), xy = product(dx,dy);
    const shape = plane(i => Math.sqrt(Math.max(0,(xx[i]+yy[i]-Math.hypot(xx[i]-yy[i],2*xy[i]))/2)));
    const light = blur(B,5).map(v => ramp(v,55,85));
    const prior = rms(hp(B,6),5).map((v,i) => ramp(v,12-10*light[i],20-16*light[i]));
    return {epoch,b,high,residual,shape,prior,power:rms(residual,3),texture:rms(hp(B,2),3)};
  }
  function resolveCenter(c,neighbors) {
    const same = neighbors.filter(n => n?.epoch===c.epoch);
    const corr = same.map(n => product(c.residual,n.residual).map((v,i) => v/(.04+c.power[i]*n.power[i])));
    const out = new Uint8ClampedArray(w*h*4);
    for (let i=0;i<w*h;i++) {
      let weight = c.prior[i];
      const agreement = ramp(corr.reduce((sum,a) => sum+a[i],0)/Math.max(1,same.length),.15,.6);
      for (const n of same) {
        const shape = Math.min(c.shape[i],n.shape[i]);
        weight = Math.max(weight,
          ramp(shape,1.05,1.9)*ramp(Math.min(c.power[i],n.power[i]),4.5,7.5),
          ramp(shape,1,1.9)*ramp(Math.min(c.texture[i],n.texture[i]),2.5,5)*agreement);
      }
      for (let j=0;j<3;j++) out[4*i+j] = c.b[j][i]+weight*c.high[j][i];
      out[4*i+3] = 255;
    }
    return out;
  }
  return {prepare,rgb,resolveCenter};
}

for (const [stock,variant] of [['long','adaptive'],['shortLong','adaptiveShort'],['oneLong','adaptiveOne'],
  ['halfShort','adaptiveHalf'],['halfShort','adaptiveBudget']]) {
  const {count,width,height,epochs,latency,plan} = metadata(stock);
  const data = metadata(variant);
  assert.equal(data.frames,count);
  assert.equal(data.spatial,count);
  assert.deepEqual(data.epochs,epochs);
  assert.equal(data.latency,latency+Number(!!plan.stabilizationRadius));
  const {prepare,rgb,resolveCenter} = reference(width,height);
  const frame = i => i<count ? prepare(rgb(read(variant,i+'.a')),rgb(read(stock,i+'.out')),epochs[i]) : undefined;
  let left, center, differences = 0;
  for (let i=0;i<count;i++) {
    for (const k of plan.stabilizationRadius ? ['hdr','acc','a'] : ['hdr','acc','out']) {
      assert.ok(read(stock,i+'.'+k).equals(read(variant,i+'.'+k)),variant+' '+k+' frame '+i);
    }
    if (!plan.stabilizationRadius) continue;
    center ??= frame(i);
    const right = frame(i+1);
    const expected = resolveCenter(center,[left,right]);
    const bytes = read(variant,i+'.out');
    const actual = new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4);
    assert.equal(actual.length,expected.length);
    for (let j=0;j<actual.length;j++) {
      const error = Math.abs(actual[j]-expected[j]);
      if (error===0) continue;
      assert.ok(error===1 && j%4!==3,variant+' frame '+i+' channel '+j);
      differences++;
    }
    left = center;
    center = right;
  }
  assert.ok(differences/(3*width*height*count)<.00005);
  console.log({variant,count,differences});
}
