// Executed outside the checkout by check-node-packages.py after npm ci.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import * as THREE from 'three';
import {binary, renderImage, renderVideo, validateVideo} from '@meimu/mutracer-node';

const version = process.argv[2];
assert.equal(execFileSync(binary(), ['--version'], {encoding:'utf8'}).trim(), 'mutracer ' + version);
const cjs = createRequire(import.meta.url)('@meimu/mutracer-node');
for (const fn of [renderImage, renderVideo, validateVideo, cjs.renderImage, cjs.renderVideo, cjs.validateVideo]) {
  assert.equal(typeof fn, 'function');
}
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40);
camera.position.z = 4;
scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
const report = await cjs.validateVideo({scene, camera, duration:1, fps:24, preset:'balanced', strict:true});
assert.equal(report.frames, 24);
assert.equal(report.denoiserWeights.length, 3);
