import { BoxGeometry, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { FirstPersonNavigation } from '../src/engine/firstPersonNavigation';
import { WalkSurface } from '../src/engine/walkSurface';

describe('first-person camera', () => {
  it('looks in place, then walks level at the same speed diagonally', () => {
    const navigation = new FirstPersonNavigation();
    const camera = new PerspectiveCamera();
    const target = new Vector3(0, 0, -4);
    navigation.input('walk', { dx: 80, dy: -100 });
    navigation.update(camera, 'walk', 0, 1, target);
    expect(camera.position.length()).toBe(0);
    expect(camera.getWorldDirection(new Vector3()).y).toBeGreaterThan(0.2);
    expect(target.distanceTo(camera.position)).toBeCloseTo(4);

    navigation.input('walk', { code: 'KeyW', pressed: true });
    navigation.input('walk', { code: 'KeyD', pressed: true });
    navigation.input('walk', { code: 'KeyE', pressed: true });
    navigation.update(camera, 'walk', 1, 1, target);
    expect(camera.position.y).toBe(0);
    expect(camera.position.length()).toBeCloseTo(1.5);
    navigation.input('walk', { reset: true });
    expect(navigation.moving).toBe(false);
  });

  it('flies up along the scene axis and clears motion on key release', () => {
    const navigation = new FirstPersonNavigation();
    const camera = new PerspectiveCamera();
    camera.up.set(0, 0, 1);
    const target = new Vector3(0, 0, -4);
    navigation.input('fly', { code: 'KeyE', pressed: true });
    navigation.update(camera, 'fly', 0.5, 1, target);
    expect(camera.position.toArray()).toEqual([0, 0, 2]);
    navigation.input('fly', { code: 'KeyE', pressed: false });
    expect(navigation.update(camera, 'fly', 1, 1, target)).toBe(false);
  });

  it('follows a small step and stops before a wall', () => {
    const scene = new Scene();
    const material = new MeshBasicMaterial();
    const floor = new Mesh(new BoxGeometry(6, 0.2, 6), material);
    const step = new Mesh(new BoxGeometry(2, 0.2, 2), material);
    const wall = new Mesh(new BoxGeometry(2, 3, 0.2), material);
    floor.position.y = -0.1;
    step.position.set(0, 0.1, -1.5);
    wall.position.set(0, 1.5, -2.5);
    scene.add(floor, step, wall);
    const walk = new WalkSurface(scene, new Vector3(0, 1, 0));
    const position = new Vector3(0, 1.5, 0);
    walk.move(position, new Vector3(0, 0, -0.65));
    expect(position.y).toBeCloseTo(1.7);
    walk.move(position, new Vector3(0, 0, -2));
    expect(position.z).toBeGreaterThan(-2.4);
    expect(position.z).toBeLessThan(-2);
    expect(position.y).toBeCloseTo(1.7);
  });
});
