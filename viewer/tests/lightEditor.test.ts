import * as THREE from 'three';
import { expect, it } from 'vitest';
import { LightEditor } from '../src/engine/lightEditor';
import { undo, redo } from '../src/history';

it('keeps light edits over a sketch that sets its lights again, and restores them on reset', () => {
  const scene = new THREE.Scene(), light = new THREE.PointLight(0xffffff, 5);
  scene.add(light);
  const restored: string[] = [];
  const editor = new LightEditor((id, back) => { if (back) restored.push(id); });
  editor.setModel(scene);
  editor.set(light.uuid, { intensity: 2 }, 'Intensity');
  editor.set(light.uuid, { color: '#ff0000' }, 'Color');
  expect(editor.describe(light.uuid)).toMatchObject({ intensity: 2, color: '#ff0000', edited: true, maxIntensity: 50 });
  // The sketch turns its lamp up; the edit stays.
  light.intensity = 9;
  editor.reapply();
  expect(light.intensity).toBe(2);
  undo();
  expect(light.color.getHexString()).toBe('ffffff');
  expect(light.intensity).toBe(2);
  redo();
  editor.reset(light.uuid);
  expect(light.intensity).toBe(5);
  expect(restored).toEqual([light.uuid]);
  expect(editor.describe(light.uuid)?.edited).toBe(false);
  editor.setModel(null);
});
