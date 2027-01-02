import { Box3, Group, OrthographicCamera, PerspectiveCamera, Vector3 } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { createCameraTargetReader, modelCameraPivot, readModelCamera } from '../src/engine/modelCamera';

describe('asset default camera', () => {
  const camera = { position: [3, 1, 4], target: [0, 1, 0], fov: 45, space: 'grounded' };
  it('accepts cameras in the same coordinate space as the grounded viewer model', () => {
    expect(readModelCamera(camera)).toEqual(camera);
  });
  it('ignores malformed cameras rather than breaking model loading', () => {
    for (const value of [null, {}, {...camera,space:'source'}, {...camera,position:[Infinity,1,4]},
      {...camera,position:camera.target}, {...camera,fov:180}, {...camera,target:[0,1]}]) {
      expect(readModelCamera(value)).toBeNull();
    }
  });
});

describe('model camera orbit target', () => {
  it('uses the authored subject even when a studio rig dominates the bounds', () => {
    const camera = new PerspectiveCamera();
    camera.position.z = 500;
    const bounds = vi.fn(() => new Box3().setFromCenterAndSize(new Vector3(0, 2000, -500), new Vector3(8000, 4000, 6000)));
    const read = createCameraTargetReader(() => camera, new Vector3(), bounds);
    camera.userData.mutracerOrbitTarget = [0, 0, 45];
    expect(modelCameraPivot(camera, new Vector3(0, 2000, -500)).toArray()).toEqual([0, 0, 45]);
    expect(read(true)).toEqual([0, 0, 45]);
    camera.userData.mutracerOrbitTarget[2] = 114;
    expect(read(false)).toEqual([0, 0, 114]);
    expect(bounds).not.toHaveBeenCalled();
    camera.userData.mutracerOrbitTarget = [0, NaN, 1];
    expect(read(false)).toEqual([0, 0, -500]);
  });

  it.each([new PerspectiveCamera(), new OrthographicCamera()])('tracks the world pose of a $type without rescanning a static model', camera => {
    const parent = new Group();
    parent.add(camera);
    camera.position.set(1, 2, 5);
    const bounds = vi.fn(() => new Box3(new Vector3(-2, 0, -3), new Vector3(2, 2, -1)));
    const target = createCameraTargetReader(() => camera, new Vector3(), bounds);
    expect(target(true)).toEqual([1, 2, -2]);
    for (let i = 0; i < 100; i++) {
      parent.position.x = i;
      expect(target(false)).toEqual([i + 1, 2, -2]);
    }
    camera.rotation.y = Math.PI / 2;
    expect(target(false)[0]).toBeCloseTo(0);
    expect(target(false)[2]).toBeCloseTo(5);
    expect(bounds).toHaveBeenCalledTimes(1);
  });

  it('remembers bounds changes while orbit controls are active', () => {
    const camera = new PerspectiveCamera();
    camera.position.z = 5;
    const orbit = new Vector3(1, 2, 3);
    let selected = true, depth = 0;
    const bounds = vi.fn(() => new Box3().setFromCenterAndSize(new Vector3(0, 0, depth), new Vector3(2, 2, 2)));
    const target = createCameraTargetReader(() => selected ? camera : undefined, orbit, bounds);
    expect(target(false)).toEqual([0, 0, 0]);
    selected = false;
    depth = -3;
    expect(target(true)).toEqual([1, 2, 3]);
    orbit.x = -1;
    expect(target(false)).toEqual([-1, 2, 3]);
    expect(bounds).toHaveBeenCalledTimes(1);
    selected = true;
    expect(target(false)).toEqual([0, 0, -3]);
    expect(bounds).toHaveBeenCalledTimes(2);
  });
});
