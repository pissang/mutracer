import * as THREE from 'three';
import {Engine, Render} from '../../src/main';
import {THREESync} from '../../src/three';
import {TemporalDenoiser} from '../../src/temporal';

// With a fixed camera, the edge advances 24 then 12 pixels. A centered
// 120-degree exposure should reach four pixels back and two pixels ahead.
export async function exerciseVectorBlur(device: GPUDevice) {
  const engine = new Engine({canvas: document.createElement('canvas'), device});
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0);
  const edge = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshStandardMaterial({color: 0, emissive: 0xffffff}));
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({color: 0, metalness: 1}));
  wall.position.z = -2;
  const post = new THREE.Mesh(new THREE.PlaneGeometry(2/64, .25), wall.material);
  post.position.set(1/64, .25, .5);
  scene.add(edge, wall, post);
  const camera = new THREE.OrthographicCamera(-1, 1, .5, -.5, .1, 10);
  camera.position.z = 2;
  const sync = new THREESync(engine, {scene, camera});
  const render = new Render(engine, {width: 128, height: 64});
  const filter = new TemporalDenoiser(engine, {spatial: null, motionBlur: {shutterAngle: 120},
    reflectionMotion: false, historyInvalidation: 'manual'});
  const edges = [40,64,76,36,36];
  try {
    await engine.init();
    sync.update();
    engine.update();
    const sequence = filter.begin(render, {frameCount: edges.length});
    for (const [index,x] of edges.entries()) {
      if (index === 3) sequence.reset();
      edge.position.x = (x-64)/64-2;
      sync.update();
      engine.update();
      await render.converge({samples: 4});
      if (await sequence.push()) throw Error('Unexpected early vector frame');
    }
    const widths: number[] = [];
    for await (const frame of sequence.flush()) {
      const x = edges[frame.index];
      const row = (data: Float32Array) => Array.from({length: 24}, (_,i) => data[4*(32*128+x-12+i)]);
      const before = row((await frame.readPixels('accumulated')).data);
      const image = (await frame.readPixels()).data;
      const after = row(image);
      if (frame.index === 1 && !(image[4*(16*128+64)] < .01)) throw Error('Moving background bled through a static post');
      if (before.some((v,i) => !(Math.abs(v-Number(i<12)) < .01))) throw Error('Blur leaked into accumulated history: '+before);
      if (after.some((v,i) => !Number.isFinite(v) || (i && v > after[i-1]+.01))) throw Error('Invalid vector edge: '+after);
      const mixed = after.filter(v => v > .01 && v < .99);
      widths.push(mixed.length);
      if (frame.index === 1 && !(after[8] < .99 && after[7] > .99 && after[13] > .01 && after[14] < .01)) {
        throw Error('Expected asymmetric edge from past and future motion: '+after);
      }
    }
    if (widths.join() !== '8,6,4,0,0') throw Error('Wrong motion at shot boundaries: '+widths);
    const conflict = filter.begin(render, {frameCount: 1});
    const pose = camera.matrixWorld.clone();
    engine.camera!.setShutter(90, offset => pose.setPosition(offset, 0, 2).elements);
    engine.update();
    await render.converge({samples: 4});
    try { await conflict.push(); throw Error('Allowed double exposure'); }
    catch (error) { if (!String(error).includes('setShutter')) throw error; }
    finally { conflict.dispose(); }
    return widths;
  } finally {
    filter.dispose(); render.dispose(); sync.dispose(); engine.dispose();
    post.geometry.dispose(); edge.geometry.dispose(); edge.material.dispose(); wall.geometry.dispose(); wall.material.dispose();
  }
}
