import { cameraFocalLength, cameraApertureRadius } from '../../src/renderer/cameraLens';
import { describe, expect, it } from 'vitest';
import {cameraShutter} from '../../src/scene/cameraShutter';
import Camera from '../../src/scene/Camera';

describe('Camera', () => {
  it('uses valid perspective defaults', () => {
    const camera = new Camera({projection: 'perspective'});

    expect(camera.fov).toBe(45);
    expect(camera.aspect).toBeUndefined();
    expect(camera.near).toBe(0.1);
    expect(camera.far).toBe(2000);
    expect(Array.from(camera.getProjectionMatrix()).every(Number.isFinite)).toBe(true);
  });

  it('keeps explicit perspective parameters', () => {
    const camera = new Camera({projection: 'perspective', fov: 60, aspect: 16 / 9, near: 0.01, far: 500});
    expect(camera).toMatchObject({ fov: 60, aspect: 16 / 9, near: 0.01, far: 500 });
  });

  it('applies zoom to the perspective projection', () => {
    const camera = new Camera({projection: 'perspective', fov: 60, aspect: 16 / 9, near: 0.01, far: 500});
    const baseProjection = camera.getProjectionMatrix();
    camera.zoom = 2;
    const zoomedProjection = camera.getProjectionMatrix();

    expect(zoomedProjection[0]).toBeCloseTo(baseProjection[0] * 2);
    expect(zoomedProjection[5]).toBeCloseTo(baseProjection[5] * 2);
  });

  it('derives the lens radius from f-number, focal length and scene units', () => {
    const camera = new Camera({projection: 'perspective', fov: 45});
    expect(cameraApertureRadius(camera)).toBe(0);

    // 24 mm sensor at a 45° vertical field of view: f ≈ 28.97 mm.
    const focalLength = 12 / Math.tan(Math.PI / 8);
    expect(cameraFocalLength(camera)).toBeCloseTo(focalLength);
    camera.fStop = 2;
    expect(cameraApertureRadius(camera)).toBeCloseTo(focalLength / 4 / 1000);
    camera.metersPerUnit = 0.01;
    expect(cameraApertureRadius(camera)).toBeCloseTo(focalLength / 4 / 10);

    // Zoom lengthens the focal length and so the aperture at the same f-number.
    camera.zoom = 2;
    expect(cameraFocalLength(camera)).toBeCloseTo(focalLength * 2);

    camera.metersPerUnit = 0;
    expect(cameraApertureRadius(camera)).toBe(0);
    const ortho = new Camera({projection: 'orthographic'});
    ortho.fStop = 2;
    expect(cameraApertureRadius(ortho)).toBe(0);
  });
});

it('uses target aspect automatically and honors an explicit override',()=>{
 const camera=new Camera({projection:'perspective'});
 const square=camera.getProjectionMatrix(1),wide=camera.getProjectionMatrix(2);
 expect(wide[0]).toBeCloseTo(square[0]/2);expect(wide[5]).toBe(square[5]);
 camera.aspect=3;expect(camera.getProjectionMatrix(2)[0]).toBeCloseTo(square[0]/3);
});
it('copies and clones settings without sharing transform storage',()=>{
 const source=new Camera({projection:'orthographic',left:-3,right:4,near:.2,far:42});source.position=[1,2,3];source.fStop=2;
 const clone=source.clone();expect(clone).toMatchObject({projection:'orthographic',left:-3,right:4,near:.2,far:42,fStop:2});expect(clone.transform).not.toBe(source.transform);
 clone.position=[4,5,6];expect(source.position).toEqual([1,2,3]);expect(clone.copy(source)).toBe(clone);expect(clone.position).toEqual([1,2,3]);
});

describe('Camera.setShutter', () => {
  it('evaluates centered offsets in frames and freezes each pose before the next callback', () => {
    const camera = new Camera({projection: 'perspective'});
    const pose = camera.clone(), offsets: number[] = [];
    const shutter = cameraShutter(camera.transform, 90, offset => {
      offsets.push(offset);
      pose.position = [offset*8,0,0];
      return pose.transform;
    });
    expect(offsets).toEqual([-.125,.125]);
    camera.setShutter(0, () => { throw Error('disabled shutter sampled'); });
    expect(Array.from(shutter!)).toEqual([0,0,0,1,-1,0,0,1, 0,0,0,1,1,0,0,1]);
  });

  it('retains rotation about the eye even for a half turn', () => {
    const camera = new Camera({projection: 'orthographic'});
    camera.position = [4,5,6];
    const shutter = cameraShutter(camera.transform, 360, () => [-1,0,0,0, 0,1,0,0, 0,0,-1,0, 4,5,6,1]);
    expect(Array.from(shutter!.slice(0,8))).toEqual([0,1,0,0, 0,0,0,1]);
  });

  it('rejects invalid angles and non-rigid transforms', () => {
    const camera = new Camera({projection: 'perspective'});
    for (const angle of [-1,361,NaN,Infinity]) expect(() => camera.setShutter(angle)).toThrow(RangeError);
    expect(() => camera.setShutter(90)).toThrow(TypeError);
    for (const scale of [0,-1,2,NaN]) {
      const pose = camera.transform.slice();
      pose[0] = scale;
      expect(() => camera.setShutter(120, () => pose)).toThrow(RangeError);
    }
  });
});
