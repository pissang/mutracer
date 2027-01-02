// Run test-temporal-f2.mjs once per variant below, using the same F2_OUTPUT.
// The short-window snapshot comes from the stock long run, not strength 0.5.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

const root = resolve(process.env.F2_OUTPUT ?? '.cache/f2');
const read = (run, file) => readFileSync(resolve(root, run, file));
const metadata = run => JSON.parse(read(run, 'run.json'));
function pixels(run, file) {
  const b = read(run, file);
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
}

function reflect(x, n) {
  while (x < 0 || x >= n) x = x < 0 ? -1-x : 2*n-1-x;
  return x;
}

// Independent reference. Uint8ClampedArray rounds ties to even.
function compare(a, b, result, width, height) {
  const base = new Uint8ClampedArray(a);
  const delta = Float32Array.from(new Uint8ClampedArray(b), (v,i) => v-base[i]);
  for (const [length, stride] of [[height,4*width],[width,4]]) {
    const src = delta.slice();
    for (let i=0; i<delta.length; i++) {
      if (i%4 === 3) continue;
      const center = Math.floor(i/stride)%length;
      let sum = 0, mass = 0;
      for (let j=-8; j<=8; j++) {
        const w = Math.exp(-.5*(j/2)**2);
        sum += w*src[i+(reflect(center+j,length)-center)*stride];
        mass += w;
      }
      delta[i] = sum/mass;
    }
  }
  let differences = 0;
  const expected = new Uint8ClampedArray(1);
  assert.equal(result.length, width*height*4);
  for (let i=0; i<result.length; i++) {
    if (i%4 === 3) { assert.equal(result[i], b[i]); continue; }
    const f = Math.fround(base[i]+delta[i]);
    expected[0] = f;
    if (result[i] === expected[0]) continue;
    assert.ok(Math.abs(result[i]-expected[0]) === 1 && Math.abs(f%1-.5)<.0002, 'Mismatch at '+i);
    differences++;
  }
  return differences;
}

function identical(left, right, i, kind) {
  const file = i+'.'+kind;
  assert.ok(read(left,file).equals(read(right,file)), [left,right,file].join(' '));
}

{
  const stock = 'long', experiment = 'fixed';
  const {width,height,count,latency,plan,epochs} = metadata(stock);
  const actual = metadata(experiment);
  assert.deepEqual(actual.plan,plan);
  assert.equal(plan.stabilizationRadius,16);
  assert.equal(actual.latency,35);
  assert.equal(latency,35);
  assert.deepEqual(actual.epochs,epochs);
  let differences = 0;
  for (let i=0; i<count; i++) {
    for (const kind of ['hdr','acc','a']) identical(stock,experiment,i,kind);
    differences += compare(pixels(stock,i+'.a'), pixels(stock,i+'.out'), pixels(experiment,i+'.out'),width,height);
  }
  console.log(experiment,{count,differences});
}
for (const [w,h] of [[1,1],[3,5],[37,19]]) {
  const a = new Float32Array(w*h*4), b = a.slice();
  for (let i=0; i<w*h; i++) {
    const x = i%w, y = Math.floor(i/w);
    a.set([x<w/2 ? 0 : 255, x === 0 ? 255 : 0, 127.499,255],i*4);
    b.set([x<w/2 ? 35 : 255, y === 0 ? 255 : 0, 127.501,33],i*4);
  }
  assert.equal(compare(a,b,read('edges',w+'x'+h+'.rgba'),w,h),0);
}
