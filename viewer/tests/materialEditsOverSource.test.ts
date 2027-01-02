import * as THREE from 'three';
import { afterAll, expect, it, vi } from 'vitest';
vi.hoisted(() => { vi.stubGlobal('location', { hash: '', href: 'https://viewer.example.com/' }); });
afterAll(() => vi.unstubAllGlobals());
import { OpenPBRMaterial } from '@meimu/mutracer';
import { MaterialEditor } from '../src/engine/materialEditor';
import { undo } from '../src/history';

it('keeps user edits when conversion rewrites a material the source changed', () => {
  const material = new OpenPBRMaterial({ specularRoughness: 0.5, emissionLuminance: 1 });
  const source = new THREE.MeshStandardMaterial();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), source);
  const editor = new MaterialEditor(() => {});
  editor.setModel(mesh, null);
  editor.onConverted(source, material, mesh.uuid);
  try {
    editor.setValues(source.uuid, { specularRoughness: 0.1 }, 'Roughness');
    // A sketch dims its lamp; conversion copies every input of the changed source.
    material.specularRoughness = 0.5;
    material.emissionLuminance = 0;
    editor.onConverted(source, material, mesh.uuid);
    expect(material.specularRoughness).toBe(0.1);
    expect(material.emissionLuminance).toBe(0);
    // Resetting returns to the source's current value, not the one at load.
    editor.reset(source.uuid);
    expect(material.specularRoughness).toBe(0.5);
    expect(material.emissionLuminance).toBe(0);
    undo();
    expect(material.specularRoughness).toBe(0.1);
    // Without edits, a source change is not reverted.
    undo();
    material.emissionLuminance = 3;
    editor.onConverted(source, material, mesh.uuid);
    expect(material.emissionLuminance).toBe(3);
    expect(material.specularRoughness).toBe(0.5);
  } finally {
    editor.setModel(null, null);
    mesh.geometry.dispose();
    source.dispose();
  }
});

it('keeps the earlier source value of an edited input that conversion did not replace', () => {
  const material = new OpenPBRMaterial({ specularRoughness: 0.5, emissionLuminance: 1 });
  const source = new THREE.MeshStandardMaterial();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), source);
  const editor = new MaterialEditor(() => {});
  editor.setModel(mesh, null);
  editor.onConverted(source, material, mesh.uuid);
  try {
    editor.setValues(source.uuid, { specularRoughness: 0.1, emissionLuminance: 4 }, 'Edit');
    // Only roughness is replaced, with a new source value.
    material.specularRoughness = 0.8;
    editor.onConverted(source, material, mesh.uuid);
    expect(material.specularRoughness).toBe(0.1);
    editor.reset(source.uuid);
    expect(material.specularRoughness).toBe(0.8);
    expect(material.emissionLuminance).toBe(1);
  } finally {
    editor.setModel(null, null);
    mesh.geometry.dispose();
    source.dispose();
  }
});
