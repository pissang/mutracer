import { chromium } from 'playwright-core';
import fs from 'node:fs';
import { join } from 'node:path';
const [, , clear, block, output] = process.argv;
if (!clear || !block || !output) throw Error('Use node preview-gas.mjs CLEAR BLOCK NEW_DIRECTORY');
fs.mkdirSync(output);
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--headless=new'] });
try {
  const p = await browser.newPage();
  await p.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/')
      return route.fulfill({ contentType: 'text/html', body: '<canvas width="960" height="480"></canvas>' });
    const m = /^\/(clear|block)\/(\d+\.raw)$/.exec(path);
    if (!m) return route.abort();
    return route.fulfill({ path: join(m[1] === 'clear' ? clear : block, m[2]) });
  });
  await p.goto('http://127.0.0.1/');
  await p.evaluate(async () => {
    const a = await navigator.gpu.requestAdapter();

    if (!a) throw Error('No WebGPU adapter available');
    const d = await a.requestDevice(),
      c = document.querySelector('canvas'),
      g = c.getContext('webgpu'),
      format = navigator.gpu.getPreferredCanvasFormat();
    g.configure({ device: d, format, alphaMode: 'opaque' });
    const mod = d.createShaderModule({
      code: `
@group(0) @binding(0) var grid:texture_3d<f32>;
@group(0) @binding(1) var filt:sampler;
@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
 return vec4f(array(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3))[i],0,1);
}
@fragment fn fs(@builtin(position) pixel:vec4f)->@location(0) vec4f {
 let uv=vec2f(fract(pixel.x/480.),1.-pixel.y/480.);
 let box=pixel.x>=480. && all(abs(uv-.5)<vec2f(.115));
 var bg=mix(vec3f(.045,.105,.17),vec3f(.15,.23,.31),uv.y);
 if(box){bg=vec3f(.95,.42,.16)*(.8+uv.y*.35);}
 var light=vec3f(0);var tr=1.;
 for(var i=0;i<96;i++){
  let y=(f32(i)+.5)/96.;
  if(box && y>.385){break;}
  let q=vec3f(uv.x,y,uv.y);
  let rho=textureSampleLevel(grid,filt,q,0.).x;
  let att=exp(-rho*.29);
  let sun=exp(-textureSampleLevel(grid,filt,q+vec3f(-.035,0,.05),0.).x*1.8);
  light+=tr*(1.-att)*mix(vec3f(.49,.63,.79),vec3f(1.,.97,.9),sun);
  tr*=att;
 }
 return vec4f(light+tr*bg,1.);
}`,
    });
    const pipe = await d.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs' },
      fragment: { module: mod, entryPoint: 'fs', targets: [{ format }] },
    });
    const sampler = d.createSampler({ minFilter: 'linear', magFilter: 'linear' });
    const grids = ['clear', 'block'].map((name) => {
      const t = d.createTexture({
        dimension: '3d',
        format: 'r16float',
        size: [48, 48, 48],
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      const bind = d.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: t.createView() },
          { binding: 1, resource: sampler },
        ],
      });
      return { name, t, bind };
    });
    globalThis.draw = async (frame) => {
      const fields = await Promise.all(
        grids.map(
          async ({ name }) =>
            new Float16Array(
              new Float32Array(await (await fetch('/' + name + '/' + frame + '.raw')).arrayBuffer())
            )
        )
      );
      const cmd = d.createCommandEncoder(),
        pass = cmd.beginRenderPass({
          colorAttachments: [{ view: g.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }],
        });
      pass.setPipeline(pipe);
      grids.forEach(({ t, bind }, i) => {
        d.queue.writeTexture({ texture: t }, fields[i], { bytesPerRow: 96, rowsPerImage: 48 }, [48, 48, 48]);
        pass.setScissorRect(i * 480, 0, 480, 480);
        pass.setBindGroup(0, bind);
        pass.draw(3);
      });
      pass.end();
      d.queue.submit([cmd.finish()]);
      const png = c.toDataURL().split(',')[1];
      await d.queue.onSubmittedWorkDone();
      return png;
    };
  });
  for (let i = 1; i <= 48; i++) {
    const png = await p.evaluate((i) => globalThis.draw(i), i);
    fs.writeFileSync(join(output, i + '.png'), Buffer.from(png, 'base64'));
  }
} finally {
  await browser.close();
}
