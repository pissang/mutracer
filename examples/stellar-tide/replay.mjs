import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { poseRate } from './track.mjs';
import { aim, cuts, duration, fps } from './lens.mjs';
import { pieces } from './pieces.mjs';
import { buildStage } from './stage.mjs';
const $ = (id) => document.getElementById(id);
async function unpack() {
  const packed = Uint8Array.from(atob($('archive').textContent), (c) => c.charCodeAt(0));
  $('archive').remove();
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const bytes = await new Response(stream).arrayBuffer();
  const length = new DataView(bytes).getUint32(0, true);
  const layout = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, length)));
  const stride = (layout.tiles.length + 1) * 7 * 4;
  const buffer = new Uint8Array(bytes.slice(length + 4));
  for (let i = stride; i < buffer.length; i++) buffer[i] ^= buffer[i - stride];
  return { layout, data: new Float32Array(buffer.buffer) };
}
async function run() {
  const { layout, data } = await unpack();
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(30, 16 / 9, 0.025, 1000);
  const setPose = pieces(scene, layout.tiles, data);
  buildStage(scene, layout);
  for (const o of [...scene.children]) if (o.isLight) scene.remove(o);
  const gpu = new T.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  gpu.setPixelRatio(Math.min(devicePixelRatio, 1.75));
  gpu.toneMapping = T.ACESFilmicToneMapping;
  gpu.toneMappingExposure = 1.07;
  gpu.shadowMap.enabled = true;
  gpu.shadowMap.type = T.PCFShadowMap;
  const pmrem = new T.PMREMGenerator(gpu),
    room = new RoomEnvironment();
  scene.environment = pmrem.fromScene(room, 0.025).texture;
  scene.environmentIntensity = 0.44;
  pmrem.dispose();
  room.dispose();
  scene.background = new T.Color(0x06111f);
  const key = new T.DirectionalLight(0xffe5c6, 2.18);
  key.position.set(-13, 32, 18);
  key.target.position.set(6, 0, 0);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 3072);
  Object.assign(key.shadow.camera, { left: -43, right: 43, bottom: -35, top: 35, near: 0.1, far: 86 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.normalBias = 0.014;
  key.shadow.bias = -0.00011;
  scene.add(key, key.target, new T.HemisphereLight(0xb2ddff, 0x915a2e, 0.31));
  scene.traverse((o) => {
    if (o.isMesh) {
      o.castShadow = o.receiveShadow = true;
      o.frustumCulled = false;
    }
  });
  const controls = new OrbitControls(camera, gpu.domElement);
  controls.maxPolarAngle = 1.535;
  controls.minDistance = 0.9;
  controls.maxDistance = 310;
  controls.zoomToCursor = true;
  let t = 0,
    last = performance.now(),
    playing = false,
    mode = 'cinema',
    dirty = true;
  const fit = () => {
    gpu.setSize(innerWidth, innerHeight);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    dirty = true;
  };
  addEventListener('resize', fit);
  fit();
  const view = () => {
    if (mode === 'cinema') {
      aim(camera, t);
      camera.fov =
        (2 *
          Math.atan(
            Math.tan((camera.fov * Math.PI) / 360) * Math.min(3.8, Math.max(1.24, 1.82 / camera.aspect))
          ) *
          180) /
        Math.PI;
      const distance = camera.position.y / Math.max(0.25, -camera.getWorldDirection(new T.Vector3()).y);
      controls.target
        .copy(camera.position)
        .addScaledVector(camera.getWorldDirection(new T.Vector3()), distance * 0.96);
    } else if (mode === 'wide') {
      camera.fov = 31;
      const size = Math.max(37, 95 / camera.aspect);
      const r = size / (2 * Math.tan((15.5 * Math.PI) / 180));
      controls.target.set(6, 0, 0);
      camera.position.set(6, 0.926 * r, 0.378 * r);
      camera.lookAt(controls.target);
    }
    camera.near = Math.max(0.08, camera.position.distanceTo(controls.target) * 0.064);
    camera.updateProjectionMatrix();
  };
  function select(id) {
    mode = id;
    for (const m of ['free', 'cinema', 'wide']) $(m).classList.toggle('active', m === id);
    dirty = true;
  }
  for (const m of ['free', 'cinema', 'wide']) $(m).onclick = () => select(m);
  controls.addEventListener('start', () => select('free'));
  controls.addEventListener('change', () => (dirty = true));
  const sound = $('sound');
  sound.preservesPitch = false;
  const counts = Array.from({ length: Math.ceil(duration * poseRate) + 1 }, (_, i) =>
    layout.tiles.reduce((n, d) => n + Number(d.time <= i / poseRate), 0)
  );
  $('mute').onclick = () => {
    sound.muted = !sound.muted;
    $('mute').textContent = sound.muted ? '静音' : '有声';
    $('mute').setAttribute('aria-pressed', String(!sound.muted));
  };
  $('speed').onchange = () => {
    sound.playbackRate = +$('speed').value;
  };
  function toggle(on) {
    playing = on;
    if (on && t >= duration) t = 0;
    if (on) {
      sound.currentTime = t;
      sound.play().catch(() => {
        if (sound.error) $('mute').textContent = '无音频';
      });
    } else sound.pause();
    $('play').textContent = on ? 'Ⅱ' : '▶';
    $('play').setAttribute('aria-label', on ? '暂停' : '播放');
    last = performance.now();
    dirty = true;
  }
  const jump = (x) => {
    sound.currentTime = x;
    t = x;
    $('seek').value = x;
    dirty = true;
  };
  $('seek').max = duration;
  $('seek').step = 1 / poseRate;
  $('seek').oninput = (e) => jump(+e.currentTarget.value);
  $('play').onclick = () => toggle(!playing);
  $('reset').onclick = () => jump(0);
  addEventListener('keydown', (e) => {
    if (e.target.tagName === 'SELECT') return;
    if (e.code === 'Space') {
      e.preventDefault();
      toggle(!playing);
    }
    if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
      e.preventDefault();
      toggle(false);
      jump(T.MathUtils.clamp(t + (e.code === 'ArrowLeft' ? -1 : 1) / fps, 0, duration));
    }
  });
  for (const time of cuts) {
    const tick = document.createElement('i');
    tick.style.left = (time / duration) * 100 + '%';
    $('rail').appendChild(tick);
  }
  function frame(now) {
    if (playing) {
      t = Math.min(
        duration,
        t + Math.min(0.12, Math.max(0, (now - last) / 1000)) * Number($('speed').value)
      );
      if (!sound.paused && Math.abs(sound.currentTime - t) > 0.08) t = sound.currentTime;
      if (t >= duration) toggle(false);
      dirty = true;
    }
    last = now;
    if (dirty) {
      setPose(t);
      view();
      gpu.render(scene, camera);
      $('seek').value = t;
      $('tally').textContent =
        '已倒 ' +
        counts[Math.round(t * poseRate)].toLocaleString('en-US') +
        ' / ' +
        layout.tiles.length.toLocaleString('en-US');
      $('clock').textContent = t.toFixed(1).padStart(4, '0') + ' / ' + duration;
      dirty = false;
    }
    requestAnimationFrame(frame);
  }
  document.body.appendChild(gpu.domElement);
  frame(performance.now());
  $('message').hidden = true;
}
run().catch((e) => {
  $('message').textContent = '请用支持 WebGL 2 的新版浏览器打开回放。';
  console.error(e);
});
