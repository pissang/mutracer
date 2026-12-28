import * as THREE from 'three';
import {Engine, Render} from '../../src/main.js';
import {THREESync} from '../../src/three.js';

// One vertical emissive edge. At four spp its penumbra must grow with
// exposure, while center-depth queries stay locked to the middle pose.
export async function measureCameraShutter() {
  const engine = new Engine({canvas: document.createElement('canvas'), backend: 'webgpu'});
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0);
  const edge = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial({color: 0, emissive: 0xffffff}));
  edge.position.x = -2;
  scene.add(edge);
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
    return counts;
  } finally {
    render.dispose(); sync.dispose(); engine.dispose();
    edge.geometry.dispose(); edge.material.dispose();
  }
}
