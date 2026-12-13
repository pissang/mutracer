// One accumulation for every image in the AgX contact sheet.
import * as T from 'three';
import {Engine, Render, type DisplaySettings} from '../../src/main.js';
import {THREESync} from '../../src/three.js';
import {AGX_LOOKS, type AgXLook} from '../../src/renderer/toneMapping.js';

async function capture() {
  const engine = new Engine({canvas: document.querySelector('canvas')!, backend: 'webgpu'});
  engine.display.setSize(608, 240);
  const render = new Render(engine, {bounces: 3, bevel: false, clamping: 12});
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-3, 3, 1.2, -1.2, .1, 30);
  camera.position.set(0, 2, 7);
  camera.lookAt(0, .57, 0);
  for (const [x, y, z, intensity, width, height, color] of [
    [-2, 4, 2, 12, 2, 3, 0xffeeda], [3, 2, -1, 32, .4, 4, 0xbbeeff]
  ]) {
    const light = new T.RectAreaLight(color, intensity, width, height);
    light.position.set(x, y, z);
    light.lookAt(0, 0, 0);
    scene.add(light);
  }
  const sphere = new T.SphereGeometry(.56, 128, 80);
  for (const [i, color] of [0xff2010, 0xffaf02, 0xe0e0e0, 0x04bb85, 0x143aff].entries()) {
    const ball = new T.Mesh(sphere, new T.MeshStandardMaterial({color, roughness: .27, metalness: i === 2 ? .85 : .12}));
    ball.position.set((i - 2) * 1.16, .56, 0);
    scene.add(ball);
  }
  const floor = new T.Mesh(new T.PlaneGeometry(60, 60), new T.MeshStandardMaterial({color: 0x55565a, roughness: .38}));
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  const sync = new THREESync(engine, {scene, camera});
  await engine.init();
  sync.update();
  engine.update();
  const samples = 1024;
  await render.converge({samples, sampleSequenceOffset: 19, timeoutMs: 240000});
  const save = async (name: string, body: BodyInit) => {
    const response = await fetch('/evidence/' + name, {method: 'POST', body});
    if (!response.ok) throw Error('Failed to save ' + name);
  };
  const hdr = (await render.readPixels('hdr')).data;
  await save('input.f32', new Float32Array(hdr));
  const variants: Record<string, DisplaySettings> = {legacy: {toneMapping: 'agx'}};
  for (const agxLook of Object.keys(AGX_LOOKS) as AgXLook[]) variants[agxLook] = {toneMapping: 'agx-blender', agxLook};
  variants.custom = {toneMapping: 'agx-blender', agxLook: 'base', agxContrast: 1.1, agxSaturation: .55, agxSlope: 1.04, agxPower: 1.05};
  for (const [name, settings] of Object.entries(variants)) {
    Object.assign(engine.display, settings);
    engine.display.present(render);
    await save(name + '.png', await engine.display.toBlob(render));
  }
  const after = (await render.readPixels('hdr')).data;
  if (render.samples !== samples || !hdr.every((v, i) => Number.isFinite(v) && v === after[i])) throw Error('HDR input changed');
  engine.dispose();
  return {samples, images: Object.keys(variants).length};
}
Object.assign(window, {runBenchmark: capture});
