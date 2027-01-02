import {demoStage} from '../examples/demo-stage.js';
import {NativeError} from './worker.mjs';

export function modelShot(url, values) {
  const duration = Number(values.duration ?? 5);
  if (!(duration > 0 && Number.isFinite(duration))) throw Error('Use --duration with positive seconds.');
  if (values.motion !== undefined && values.motion !== 'turntable') throw Error('Use --motion turntable.');
  const output = {duration, fps:24, display:{toneMapping:'agx', autoExposure:{metering:'focus',minEV:-2,maxEV:2}}};
  const elevation = .31;
  let target, distance;
  return {
    output,
    async setup({THREE,load,size}) {
      const {scene,camera} = demoStage(THREE, 200);
      let model;
      try {
        ({scene:model} = await load.gltf(url));
      } catch (error) {
        throw new NativeError(`Cannot load ${url.href}: ${error.message}. Check local buffers and textures.`,
          error instanceof NativeError ? error.code : error.code === 'ENOENT' ? 3 : 2);
      }
      const bounds = new THREE.Box3().setFromObject(model, true);
      const extent = bounds.getSize(new THREE.Vector3());
      const span = Math.max(...extent.toArray());
      if (!Number.isFinite(span) || span <= 0) throw Error('Expected a model with finite, non-empty geometry.');
      const scale = 2 / span;
      const center = bounds.getCenter(new THREE.Vector3());
      const mount = new THREE.Group();
      mount.scale.setScalar(scale);
      mount.position.set(-center.x, -bounds.min.y, -center.z).multiplyScalar(scale);
      mount.add(model);
      scene.add(mount);
      target = new THREE.Vector3(0, extent.y * scale / 2, 0);
      // Fit the swept cylinder into both pairs of frustum planes at every azimuth.
      const radius = Math.hypot(extent.x, extent.z) * scale / 2;
      const vertical = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      const horizontal = vertical * size[0] / size[1];
      const sin = Math.sin(elevation), cos = Math.cos(elevation);
      const fit = Math.max(
        radius * Math.hypot(cos, 1 / horizontal) + target.y * sin,
        radius * (cos + sin / vertical) + target.y * Math.abs(sin - cos / vertical),
        radius * Math.abs(cos - sin / vertical) + target.y * (sin + cos / vertical));
      distance = 1.12 * fit;
      camera.far = Math.max(camera.far, distance + 5);
      return {scene,camera};
    },
    frame({camera,t}) {
      const yaw = .48 + 2 * Math.PI * t / duration;
      camera.position.setFromSphericalCoords(distance, Math.PI/2 - elevation, yaw).add(target);
      camera.lookAt(target);
    },
  };
}
