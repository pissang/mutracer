import {describe, expect, it} from 'vitest';
import {LightHitTree} from '../../src/renderer/lightHitTree';
import {LIGHT_HIT_TREE_MIN_COUNT as minimum, MAX_ANALYTIC_LIGHTS} from '../../src/renderer/lightConstants';
import {prepareSceneLightSampling, writeTraceLighting} from '../../src/renderer/sceneAssembly';
import {makeRayTraceUniform} from '../../src/renderer/wgpuSceneUniform';
import {collectEmissiveTriangles} from '../../src/renderer/lightSampling';
import {parseIESProfile} from '../../src/scene/IESProfile';
import {createPlaneGeometry} from '../../src/util/commonGeometry';
import Mesh from '../../src/scene/Mesh';
import OpenPBRMaterial from '../../src/scene/OpenPBRMaterial';
import SphereLight from '../../src/scene/SphereLight';
import RectLight from '../../src/scene/RectLight';
import SpotLight from '../../src/scene/SpotLight';
import CylinderLight from '../../src/scene/CylinderLight';
import DiskLight from '../../src/scene/DiskLight';
import DirectionalLight from '../../src/scene/DirectionalLight';

function spheres(n: number) {
  return Array.from({length: n}, (_, i) => {
    const light = new SphereLight({radius: (i % 3) * 0.1, intensity: i + 1});
    light.position = [(i * 17) % n, i % 5, -i % 7];
    return light;
  });
}

describe('analytic hit tree', () => {
  it.each([minimum, minimum + 1, MAX_ANALYTIC_LIGHTS])('covers each finite source once with valid subtree skips at %i lights', n => {
    const lights = spheres(n);
    lights[0].intensity = 0;
    const data = new LightHitTree().update(lights)!;
    const seen: number[] = [];
    function visit(node: number): number {
      const at = node * 8, link = data[at + 3];
      if (link < 0) {
        const source = -link - 1;
        const light = lights[source];
        for (let k = 0; k < 3; k++) {
          const radius = light.radius || 0.0001;
          expect(data[at + k]).toBeLessThanOrEqual(light.position[k] - radius);
          expect(data[at + 4 + k]).toBeGreaterThanOrEqual(light.position[k] + radius);
        }
        seen.push(source);
        return node + 1;
      }
      const right = visit(node + 1);
      expect(visit(right)).toBe(link);
      for (const child of [node + 1, right]) {
        for (let k = 0; k < 3; k++) {
          expect(data[at + k]).toBeLessThanOrEqual(data[child * 8 + k]);
          expect(data[at + 4 + k]).toBeGreaterThanOrEqual(data[child * 8 + 4 + k]);
        }
      }
      return link;
    }
    expect(visit(0)).toBe(data[data.length - 4]);
    expect(seen.sort((a, b) => a - b)).toEqual(lights.map((_, i) => i));
  });

  it('retains dark geometry and original indices across switches, including mixed infinite lights', () => {
    const tree = new LightHitTree();
    const lights = Array.from({length: minimum - 1}, () => new DirectionalLight());
    expect(tree.update(lights)).toBeUndefined();
    expect(tree.update([...lights, new DirectionalLight()])).toEqual(new Float32Array(4));
    const rect = new RectLight({size: [6, 2]});
    const mixed = [...lights, rect];
    const data = tree.update(mixed)!;
    expect(data[3]).toBe(-minimum);
    expect(data[4]).toBeGreaterThanOrEqual(3);
    rect.intensity = 0;
    expect(tree.update(mixed)).toBe(data);
    rect.intensity = 4;
    rect.color = [1, 0, 0];
    expect(tree.update(mixed)).toBe(data);
    rect.lookAt([1, 0, 0]);
    expect(tree.update(mixed)![6]).toBeGreaterThanOrEqual(3);
    rect.size[0] = 10;
    rect.transform[14] = 20;
    expect(tree.update(mixed)![6]).toBeGreaterThanOrEqual(25);
    const cylinder = new CylinderLight({radius: 2, length: 10});
    expect(tree.update([...lights, cylinder])![4]).toBeGreaterThanOrEqual(5);
    const disk = new DiskLight({radius: 8});
    expect(tree.update([...lights, disk])![4]).toBeGreaterThanOrEqual(8);
    disk.radius = 9;
    expect(tree.update([...lights, disk])![4]).toBeGreaterThanOrEqual(9);
  });

  it.each([false, true])('keeps alias tables and IES addressing intact through all-off, instance indices %s', instances => {
    const iesProfile = parseIESProfile('IESNA:LM-63-1995\nTILT=NONE\n1 1000 1 3 1 1 1 0 0 0\n1 1 10\n0 45 90\n0\n100 50 0');
    const lights = [new SpotLight({iesProfile}), ...spheres(minimum - 1)];
    const material = new OpenPBRMaterial();
    material.emissionLuminance = 100;
    material.emissionColor = [1, 1, 1];
    const mesh = new Mesh(createPlaneGeometry(), material);
    const triangles = collectEmissiveTriangles([{mesh, geometry: mesh.geometry, materialIndices: [0]}], [material]);
    const tree = new LightHitTree();
    const pack = (cache?: LightHitTree) => prepareSceneLightSampling(lights, triangles, 0, 4096,
      undefined, undefined, undefined, instances, cache);
    const original = pack(tree);
    for (const intensity of [0, 1]) {
      for (const light of lights) light.intensity = intensity;
      const plain = pack(), result = pack(tree);
      const {views} = makeRayTraceUniform();
      writeTraceLighting(views, result);
      const start = views.lightChoiceTexelOffset[0] * 4;
      expect(result.lightWidth).toBe(original.lightWidth);
      expect(result.lightHeight).toBe(original.lightHeight);
      expect(result.profiles.offsets).toEqual(original.profiles.offsets);
      expect(result.analyticPmfs).toEqual(plain.analyticPmfs);
      expect(result.shadowCatcherChoiceCount).toBe(intensity ? lights.length : 0);
      expect(result.lightData.subarray(result.emissiveTexels * 4, start)).toEqual(tree.update(lights));
      const count = (result.choiceCount + result.shadowCatcherChoiceCount) * 4;
      const from = plain.choiceOffset * 4;
      expect(result.lightData.subarray(start, start + count)).toEqual(plain.lightData.subarray(from, from + count));
      const profile = result.profiles.offsets[0] * 4;
      expect(result.lightData.subarray(profile, profile + iesProfile.data.length)).toEqual(iesProfile.data);
    }
  });
});
