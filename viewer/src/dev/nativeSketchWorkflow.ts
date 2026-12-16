import { loaders, setupSketch } from '../engine/sketchModule';
import type { WebEngine } from '../engine/WebEngine';
import { setSettings, useViewer } from '../store';

const state = useViewer.getState;

async function waitFor(test: () => boolean) {
  for (let i = 0; i < 600; i++) {
    if (test()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw Error('Sketch did not update: ' + state().toast?.message);
}

function click(label: string) {
  const button = document.querySelector<HTMLButtonElement>(`.sketch-controls button[aria-label="${label}"]`);
  if (!button) throw Error('Missing control ' + label);
  button.click();
}

export async function checkSketches(engine: WebEngine, capture: (label: string) => Promise<void>) {
  const quality = () => setSettings({ maxSamples: 2, resolutionScale: 0.35, previewEnabled: true, denoise: false });
  const load = async (id: string) => {
    if (!await engine.loadPreset(id)) throw Error(id + ': ' + state().toast?.message);
    quality();
    await capture(id);
  };
  await load('night-desk');
  const still = state().animation;
  if (!still?.controls || still.duration || still.ui?.layout !== 'bar' || engine.final.bounces !== 14)
    throw Error('Invalid still sketch settings');
  click('Desk lamp');
  await waitFor(() => still.controls!.state.lamp === 0);
  await capture('lamp-off');
  click('Next view');
  await waitFor(() => state().settings.cameraIndex === 1);
  await capture('right');
  engine.beginOrbit();
  if (state().settings.cameraIndex !== -1) throw Error('Orbit unavailable');
  engine.fit();
  if (state().settings.cameraIndex !== 1) throw Error('Reset view failed');
  engine.resetAll();
  await waitFor(() => state().animation?.controls !== still.controls && state().animation?.controls?.state.lamp === 1);
  quality();
  await capture('reset');
  for (const id of ['clocktower', 'velocity']) {
    await load(id);
    if (id === 'clocktower' && (!engine.engine.scene?.volumes?.length || engine.engine.camera?.fStop !== 9))
      throw Error('Missing authored volume or lens');
    if (!state().animation?.duration) throw Error('Missing timeline');
    engine.setAnimation({ playing: true });
    await waitFor(() => (state().animation?.time ?? 0) > 0.3);
    engine.setAnimation({ playing: false, time: 2 });
    await capture(id + '-seek');
  }
  await checkHit(engine, capture);
}

// No catalog example currently exports behavior. Exercise the split-window
// input path with an off-axis target and an intentionally wrong frame aspect.
async function checkHit(engine: WebEngine, capture: (label: string) => Promise<void>) {
  const model = await setupSketch({
    output: {},
    controls: { lit: { type: 'toggle', label: 'Lit', default: false } },
    setup({ THREE }) {
      const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(90);
      camera.position.z = 2;
      const box = new THREE.Mesh(new THREE.BoxGeometry(.35, .35, .35), new THREE.MeshStandardMaterial());
      box.position.x = .75;
      const light = new THREE.PointLight();
      light.position.set(0, 1, 2);
      scene.add(box, light);
      return { scene, camera };
    },
    frame({ scene, camera, state }) {
      if ('aspect' in camera) camera.aspect = 3;
      camera.updateProjectionMatrix();
      (scene.children[1] as import('three').PointLight).intensity = state.lit ? 20 : 1;
    },
    behavior({ set }) {
      return { click() { set('lit', true); } };
    }
  }, 'Hit test', loaders(document.baseURI, new AbortController().signal));
  await engine.loadModel(model);
  await capture('before-hit');
  const { width, height } = engine.viewportSize;
  const point = { x: .5 + .75 * height / (4 * width), y: .5 };
  const hit = (alt: boolean) => window.mutracerNativeReceive?.({ event: 'viewportClick', value: { ...point, alt } });
  hit(true);
  if (model.sketch!.controls.state.lit) throw Error('Alt-click triggered behavior');
  hit(false);
  await waitFor(() => model.sketch!.controls.state.lit === 1);
  await capture('after-hit');
  const scene = engine.engine.scene;
  if (scene?.meshes.length !== 1 || scene.lights.length !== 1 || scene.volumes?.length)
    throw Error('Unexpected viewer stage');
}
