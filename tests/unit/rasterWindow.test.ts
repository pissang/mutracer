import {describe, expect, it} from 'vitest';
import {mat4, vec3} from '../../src/math.js';
import {rasterWindow, windowProjection} from '../../src/renderer/rasterWindow.js';
import Camera from '../../src/scene/Camera.js';
import type {Mat4} from '../../src/types.js';

const size = {width: 403, height: 305};

function project(camera: Camera, projection: Mat4, point: number[], width: number, height: number) {
  const view = mat4.invert([], camera.transform)!;
  const ndc = vec3.transformMat4([], point, mat4.multiply([], projection, view));
  return [(ndc[0] + 1) * width / 2, (1 - ndc[1]) * height / 2];
}

describe('raster window', () => {
  it.each([
    new Camera({projection: 'perspective', fov: 55}),
    new Camera({projection: 'orthographic', left: -2.5, right: 3, bottom: -1.5, top: 2}),
  ])('projects a world point onto the corresponding $projection local pixel', camera => {
    const region = {x: 52, y: 62, width: 121, height: 94};
    const window = rasterWindow(size, region, 12, 'webgpu');
    camera.position = [2, 1, 5];
    camera.lookAt([0, 0, 0]);
    const point = vec3.transformMat4([], [-1.05, 0.65, -4], camera.transform);
    const {fullWidth, fullHeight, crop} = window;
    const [fullX, fullY] = project(camera, camera.getProjectionMatrix(fullWidth / fullHeight), point, fullWidth, fullHeight);
    const [localX, localY] = project(camera, windowProjection(camera, window), point, window.width, window.height);
    expect(localX).toBeCloseTo(fullX - Math.floor((fullWidth - size.width) / 2) - region.x + crop.x, 8);
    expect(localY).toBeCloseTo(fullY - Math.floor((fullHeight - size.height) / 2) - region.y + crop.y, 8);
    expect(localX).toBeGreaterThan(crop.x);
    expect(localY).toBeGreaterThan(crop.y);
    expect(localX).toBeLessThan(crop.x + crop.width);
    expect(localY).toBeLessThan(crop.y + crop.height);
  });

  it.each([
    {name: 'top left', left: 1, top: 2, x: 0, y: 272, cropX: 7, cropY: 9},
    {name: 'top right', left: 383, top: 2, x: 336, y: 272, cropX: 53, cropY: 9},
    {name: 'bottom left', left: 1, top: 284, x: 0, y: 0, cropX: 7, cropY: 51},
    {name: 'bottom right', left: 383, top: 284, x: 336, y: 0, cropX: 53, cropY: 51},
  ])('clips the aligned margin at the $name and preserves the requested crop', ({left, top, x, y, cropX, cropY}) => {
    const window = rasterWindow(size, {x: left, y: top, width: 19, height: 21}, 18, 'webgpu');
    expect(window).toEqual({
      x, y, width: x ? 80 : 48, height: y ? 48 : 80, fullWidth: 416, fullHeight: 320,
      crop: {x: cropX, y: cropY, width: 19, height: 21},
    });
  });

  it('preserves the coarsest WebGPU display motion grid without padding the full raster to that grid', () => {
    const region = {x: 166, y: 161, width: 79, height: 93};
    const window = rasterWindow(size, region, 128, 'webgpu');
    expect(window).toEqual({
      x: 0, y: 0, width: 384, height: 320, fullWidth: 416, fullHeight: 320,
      crop: {x: 172, y: 168, width: 79, height: 93},
    });
    expect(rasterWindow(size, region, 0, 'webgl')).toEqual({
      x: 166, y: 51, width: 79, height: 93, fullWidth: 403, fullHeight: 305,
      crop: {x: 0, y: 0, width: 79, height: 93},
    });
  });
});
