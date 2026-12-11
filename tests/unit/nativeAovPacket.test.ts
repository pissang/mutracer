import {describe, expect, it} from 'vitest';
import {releaseSceneParameters, retainedSceneParameters, sceneAovParameters} from '../../native/src/scene-core';
import {CAMERA as C, GEOMETRY as G, HEADER as H, MATERIAL as MAT, MESH as M, VERSION} from '../../native/src/layout';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function cameraWords(x: number) {
  const f = new Float32Array(C.WORDS);
  f.set(identity, C.TRANSFORM); f[C.TRANSFORM + 12] = x; f[C.TRANSFORM + 14] = 3;
  f[C.FOV] = 45; f[C.NEAR] = .1; f[C.FAR] = 100; f[C.ZOOM] = 1;
  f[C.FOCUS_DISTANCE] = 3; f[C.SENSOR_HEIGHT] = .024; f[C.METERS_PER_UNIT] = 1;
  return f;
}

function triangleScene(meshX = 0) {
  const geometry = H.WORDS, mesh = geometry + G.WORDS, material = mesh + M.WORDS;
  const camera = material + MAT.WORDS, positions = camera + C.WORDS, indices = positions + 9;
  const bytes = new Uint8Array((indices + 3) * 4), u = new Uint32Array(bytes.buffer), f = new Float32Array(bytes.buffer);
  u[H.VERSION] = VERSION.SCENE; u[H.LENGTH] = bytes.length; u[H.WIDTH] = 8; u[H.HEIGHT] = 8;
  u[H.GEOMETRY_COUNT] = u[H.MESH_COUNT] = u[H.MATERIAL_COUNT] = 1;
  u[H.GEOMETRY_OFFSET] = geometry; u[H.MESH_OFFSET] = mesh; u[H.MATERIAL_OFFSET] = material;
  u[H.CAMERA_OFFSET] = camera;
  u[geometry + G.VERTEX_COUNT] = u[geometry + G.INDEX_COUNT] = 3;
  u[geometry + G.POSITION] = positions; u[geometry + G.INDICES] = indices;
  f.set([-1, -1, 0, 1, -1, 0, 0, 1, 0], positions); u.set([0, 1, 2], indices);
  f.set([.6, .3, .15], material + MAT.BASE_COLOR);
  f[material + MAT.ROUGHNESS] = .3; f[material + MAT.IOR] = 1.5; f[material + MAT.OPACITY] = 1;
  for (const slot of [MAT.MAP, MAT.NORMAL_MAP, MAT.METALLIC_ROUGHNESS_MAP, MAT.EMISSIVE_MAP]) u[material + slot] = 0xffffffff;
  f.set(identity, mesh + M.TRANSFORM); f[mesh + M.TRANSFORM + 12] = meshX;
  f.set(cameraWords(0), camera);
  return bytes;
}

function request(x: number, capturePositions = false) {
  const bytes = new Uint8Array(136 + (capturePositions ? 4 : 0));
  new Uint32Array(bytes.buffer, 0, 2).set([48, 32]);
  bytes.set(new Uint8Array(cameraWords(x).buffer), 8);
  if (capturePositions) new Uint32Array(bytes.buffer, 136, 1)[0] = 1;
  return bytes;
}

function aov(token: number, x: number, capturePositions = false) {
  const packet = sceneAovParameters(request(x, capturePositions), token).slice();
  expect(new Uint32Array(packet.buffer)[0]).toBe(1);
  return packet;
}

describe('native AOV packet', () => {
  it('reuses the camera-independent words when only the camera moves', () => {
    for (const capturePositions of [false, true]) {
      const moving = 7301, fresh = 7302;
      try {
        retainedSceneParameters(triangleScene(), moving);
        retainedSceneParameters(triangleScene(), fresh);
        const first = aov(moving, 0, capturePositions);
        const moved = aov(moving, .5, capturePositions);
        expect(moved).not.toEqual(first);
        expect(moved).toEqual(aov(fresh, .5, capturePositions));
        expect(aov(moving, 0, capturePositions)).toEqual(first);
      } finally { releaseSceneParameters(moving); releaseSceneParameters(fresh); }
    }
  });

  it('rebuilds the packet when the retained scene changes', () => {
    const token = 7303, fresh = 7304;
    try {
      retainedSceneParameters(triangleScene(), token);
      const before = aov(token, 0);
      retainedSceneParameters(triangleScene(2), token);
      retainedSceneParameters(triangleScene(2), fresh);
      const after = aov(token, 0);
      expect(after).not.toEqual(before);
      expect(after).toEqual(aov(fresh, 0));
    } finally { releaseSceneParameters(token); releaseSceneParameters(fresh); }
  });
});
