// Generates examples/assets/chess.glb, the small model used by the Three.js
// example. The geometry is procedural and released under CC0 together with
// this script.
//
// Usage: node scripts/create-example-model.mjs
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chess } from '../cli/examples/chess.mjs';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

// GLTFExporter reads Blobs through FileReader, which Node does not provide.
globalThis.FileReader ??= class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((result) => {
      this.result = result;
      this.onloadend?.();
    });
  }
  readAsDataURL(blob) {
    blob.arrayBuffer().then((buffer) => {
      this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`;
      this.onloadend?.();
    });
  }
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const scene = new THREE.Scene();
scene.add(...chess(THREE).children);

const glb = await new Promise((resolve, reject) =>
  new GLTFExporter().parse(scene, resolve, reject, { binary: true })
);
const output = path.join(root, 'examples', 'assets', 'chess.glb');
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, Buffer.from(glb));
console.log(`Wrote ${path.relative(root, output)} (${glb.byteLength} bytes)`);
