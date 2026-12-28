import * as THREE from 'three';
import {Engine, Render} from '../../src/main.js';
import {TemporalDenoiser} from '../../src/temporal.js';
import {THREESync} from '../../src/three.js';

// One vertical emissive edge. At four spp its penumbra must grow with
// exposure, while center-depth queries stay locked to the middle pose.
export async function measureCameraShutter() {
  const engine = new Engine({canvas: document.createElement('canvas'), backend: 'webgpu'});
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0);
  const edge = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial({color: 0, emissive: 0xffffff}));
  edge.position.x = -2;
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({color: 0, metalness: 1}));
  wall.position.z = -2;
  scene.add(edge, wall);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 10);
  camera.position.z = 2;
  const sync = new THREESync(engine, {scene, camera});
  const render = new Render(engine, {width: 64, height: 32, aovs: ['centerDepth']});
  try {
    await engine.init();
    sync.update();
    const pose = camera.matrixWorld.clone();
    async function capture(angle: number, speed: number, batch = 4) {
      engine.camera!.setShutter(angle, offset => pose.setPosition(offset*speed, 0, 2).elements);
      engine.update();
      const result = await render.converge({samples: 4, samplesPerBatch: batch});
      if (result.averageSamplesPerPixel !== 4) throw Error('Unexpected shutter sample budget');
      const hdr = (await render.readPixels('hdr')).data;
      const depth = (await render.readPixels('centerDepth')).data;
      const mixed = hdr.filter((value, i) => i%4 === 0 && value > .01 && value < .99).length;
      return {hdr, depth, mixed};
    }
    const off = await capture(0, 2), still = await capture(120, 0);
    const short = await capture(90, 2), long = await capture(120, 2), single = await capture(120, 2, 1);
    const equal = (a: Float32Array, b: Float32Array) => a.length === b.length && a.every((v,i) => v === b[i]);
    if (!equal(off.hdr, still.hdr) || !equal(long.hdr, single.hdr) || !equal(off.depth, long.depth))
      throw Error('Shutter changed stationary, batched or center-depth results');
    const counts = [off.mixed, short.mixed, long.mixed];
    if (!(off.mixed < short.mixed && short.mixed < long.mixed)) throw Error('Unexpected edge coverage ' + counts);
    await checkShutterHistory(engine, render, pose);
    return counts;
  } finally {
    render.dispose(); sync.dispose(); engine.dispose();
    edge.geometry.dispose(); edge.material.dispose();
    wall.geometry.dispose(); wall.material.dispose();
  }
}

// The center camera always sees the wall on the right. Only the middle
// exposure sweeps the light over it. Check both directions of the window.
async function checkShutterHistory(engine: Engine, render: Render, pose: THREE.Matrix4) {
  const filter = new TemporalDenoiser(engine, {spatial: null, reflectionMotion: false, historyInvalidation: 'manual'});
  const sequence = filter.begin(render, {frameCount: 3});
  try {
    const raw: Float32Array[] = [];
    for (const angle of [0, 360, 0]) {
      engine.camera!.setShutter(angle, offset => pose.setPosition(offset, 0, 2).elements);
      engine.update();
      await render.converge({samples: 4});
      raw.push((await render.readPixels('hdr')).data);
      if (await sequence.push()) throw Error('Expected a delayed temporal frame');
    }
    let checked = 0;
    for await (const frame of sequence.flush()) {
      const history = (await frame.readPixels('accumulated')).data;
      for (let y = 0; y < render.height; y++) {
        const i = (y * render.width + render.width / 2 + 4) * 4;
        if (raw[1][i] < .2 || raw[0][i] > .01 || raw[2][i] > .01)
          throw Error('Expected only the moving shutter to see the light');
        if (Math.abs(history[i] - raw[frame.index][i]) > .001)
          throw Error('Mixed shutter radiance leaked between frames');
      }
      checked++;
    }
    if (checked !== raw.length) throw Error('Missing temporal shutter frame');
  } finally { sequence.dispose(); filter.dispose(); }
}
