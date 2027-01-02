import {describe, expect, it, vi} from 'vitest';
import Geometry from '../../src/scene/Geometry';
import MeshState from '../../src/scene/MeshState';
import {acceptSceneTransform, sceneTransformParameters, releaseSceneParameters, retainedSceneParameters, sceneAovParameters} from '../../native/src/scene-core';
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

function request(x: number, capturePositions = false, knownBodyRevision?: number, sceneRevision?: number) {
  const extra = sceneRevision !== undefined ? 12 : knownBodyRevision !== undefined ? 8 : capturePositions ? 4 : 0;
  const bytes = new Uint8Array(136 + extra);
  new Uint32Array(bytes.buffer, 0, 2).set([48, 32]);
  bytes.set(new Uint8Array(cameraWords(x).buffer), 8);
  new Uint32Array(bytes.buffer, 136, extra / 4).set([capturePositions ? 1 : 0, knownBodyRevision ?? 0, sceneRevision ?? 0].slice(0, extra / 4));
  return bytes;
}

function aov(token: number, x: number, capturePositions = false, knownBodyRevision?: number, sceneRevision?: number) {
  const packet = sceneAovParameters(request(x, capturePositions, knownBodyRevision, sceneRevision), token).slice();
  expect(new Uint32Array(packet.buffer)[0]).toBe(1);
  return packet;
}

function envelope(packet: Uint8Array) {
  const u = new Uint32Array(packet.buffer, packet.byteOffset, 4);
  return {version: u[0], words: u[1], revision: u[2], flags: u[3]};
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
        const reference = aov(fresh, .5, capturePositions);
        expect(envelope(first).revision).toBeGreaterThan(0);
        expect(envelope(moved).revision).toBe(envelope(first).revision);
        expect(envelope(moved).flags).toBe(0);
        expect(moved.subarray(16)).not.toEqual(first.subarray(16));
        expect(moved.subarray(16)).toEqual(reference.subarray(16));
        expect(aov(moving, 0, capturePositions).subarray(16)).toEqual(first.subarray(16));

        const compact = aov(moving, .5, capturePositions, envelope(first).revision);
        expect(compact.byteLength).toBe(56 * 4);
        expect(envelope(compact)).toEqual({version: 1, words: 52, revision: envelope(first).revision, flags: 1});
        expect(compact.subarray(16)).toEqual(reference.subarray(16, 16 + 52 * 4));
      } finally { releaseSceneParameters(moving); releaseSceneParameters(fresh); }
    }
  });

  it('publishes only accepted refits and never rescans static geometry for motion', () => {
    const token = 7307;
    const indices = vi.spyOn(Geometry.prototype, 'indexArray', 'get');
    const meshIds = vi.spyOn(MeshState.prototype, 'aovId', 'get');
    try {
      retainedSceneParameters(triangleScene(), token);
      const first = envelope(aov(token, 0, true, 0, 1));
      expect(indices).toHaveBeenCalled();
      const transform = new Uint32Array(20);
      transform[0] = 1;
      const matrix = new Float32Array(transform.buffer, 16);
      matrix.set(identity);
      matrix[12] = 2;
      sceneTransformParameters(new Uint8Array(transform.buffer), token);
      // A pending candidate must not displace the published pose.
      expect(envelope(aov(token, .2, true, first.revision, 1)).flags).toBe(1);
      acceptSceneTransform(token);
      indices.mockClear(); meshIds.mockClear();
      const changed = aov(token, .3, true, first.revision, 2);
      expect(envelope(changed).flags).toBe(2);
      expect(changed.byteLength).toBe(332);
      const latest = envelope(changed).revision;
      expect(envelope(aov(token, .4, true, latest, 2)).flags).toBe(1);
      const stale = aov(token, .4, true, first.revision, 2);
      expect(envelope(stale).flags).toBe(0);
      expect(new Float32Array(stale.buffer)[4 + 52 + 4 + 12]).toBe(2);
      expect(indices).not.toHaveBeenCalled();
      expect(meshIds).not.toHaveBeenCalled();
      expect(envelope(aov(token, .4, false, latest, 2)).flags).toBe(0);
    } finally { indices.mockRestore(); meshIds.mockRestore(); releaseSceneParameters(token); }
  });

  it('rebuilds the packet when the retained scene changes', () => {
    const token = 7303, fresh = 7304;
    try {
      retainedSceneParameters(triangleScene(), token);
      const before = aov(token, 0);
      const oldRevision = envelope(before).revision;
      retainedSceneParameters(triangleScene(2), token);
      retainedSceneParameters(triangleScene(2), fresh);
      const after = aov(token, 0, false, oldRevision);
      const reference = aov(fresh, 0);
      expect(envelope(after).flags).toBe(0);
      expect(envelope(after).revision).not.toBe(oldRevision);
      expect(after.subarray(16)).not.toEqual(before.subarray(16));
      expect(after.subarray(16)).toEqual(reference.subarray(16));
    } finally { releaseSceneParameters(token); releaseSceneParameters(fresh); }
  });

  it('skips walking an unchanged scene for a known scene revision', () => {
    const token = 7305, fresh = 7306;
    const meshIds = vi.spyOn(MeshState.prototype, 'aovId', 'get');
    try {
      retainedSceneParameters(triangleScene(), token);
      const first = aov(token, 0, true, 0, 4);
      meshIds.mockClear();
      const moved = aov(token, .5, true, envelope(first).revision, 4);
      expect(meshIds).not.toHaveBeenCalled();
      expect(envelope(moved)).toEqual({version: 1, words: 52, revision: envelope(first).revision, flags: 1});

      // A new scene revision checks the retained scene again.
      retainedSceneParameters(triangleScene(2), token);
      retainedSceneParameters(triangleScene(2), fresh);
      const after = aov(token, 0, true, envelope(first).revision, 5);
      expect(meshIds).toHaveBeenCalled();
      expect(envelope(after).flags).toBe(0);
      expect(after.subarray(16)).toEqual(aov(fresh, 0, true).subarray(16));
    } finally { meshIds.mockRestore(); releaseSceneParameters(token); releaseSceneParameters(fresh); }
  });
});
