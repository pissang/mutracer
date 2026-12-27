import * as T from 'three';
import { readFileSync } from 'node:fs';
import { renderImage, renderVideo, validateVideo } from '@meimu/mutracer-node';
import { aim, cuts, fps, duration } from './lens.mjs';
import { pieces } from './pieces.mjs';
import { buildStage } from './stage.mjs';
const [out, quality, res, ...times] = process.argv.slice(2);
const video = out?.endsWith('.mp4');
const panoramic = times[0] === 'panorama';
if (panoramic) times.shift();
if (!out || (video && (panoramic || times.length)) || (!video && !times.length))
  throw Error(
    'Use node render.mjs movie.mp4 [preset] [width] or node render.mjs prefix spp width [panorama] seconds...'
  );
const w = Number(res || 1920),
  size = [w, panoramic ? w * 0.3 : (w * 9) / 16];
const scene = new T.Scene(),
  camera = new T.PerspectiveCamera(30, size[0] / size[1], 0.025, 1000);
const layout = JSON.parse(readFileSync('scratch/route.json'));
const data = readFileSync('scratch/rigid.bin');
const update = pieces(
  scene,
  layout.tiles,
  new Float32Array(data.buffer, data.byteOffset, data.length / 4)
);
buildStage(scene, layout);
const options = {
  display: { toneMappingExposure: 0.57, contrast: 1.08, saturation: 1.2, vignette: 0.22 },
  scene,
  camera,
  size,
  fps,
  duration,
  frame({ t }) {
    update(t);
    if (panoramic) {
      camera.fov = 19;
      camera.position.set(6, 83, 31);
      camera.lookAt(6, 0.2, 1.1);
      camera.updateProjectionMatrix();
    } else aim(camera, t);
  },
};
if (video) {
  const shot = {
    ...options,
    preset: quality || 'balanced',
    temporal: { cuts: cuts.map((t) => Math.round(t * fps)) },
  };
  const plan = await validateVideo(shot);
  console.log(JSON.stringify(plan));
  const result = await renderVideo({
    ...shot,
    output: out,
    onProgress(e) {
      if (e.event === 'retry' || e.event === 'warning') console.log(JSON.stringify(e));
      if (e.event === 'frame' && e.completed % 10 === 0)
        console.log(new Date().toISOString(), e.completed, e.total);
    },
  });
  console.log(JSON.stringify(result));
  if (result.encoded !== Math.ceil(fps * shot.duration)) throw Error('Frame loss');
} else {
  for (const t of times) {
    const result = await renderImage({
      ...options,
      spp: +quality,
      time: +t,
      output: out + '-' + t + '.png',
    });
    console.log(JSON.stringify(result));
  }
}
