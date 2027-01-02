import {describe, expect, it} from 'vitest';
import {LightHitTree} from '../../src/renderer/lightHitTree';
import {AUTO_LIGHT_TREE_MIN_COUNT, MAX_ANALYTIC_LIGHTS, TREE_TEXELS, LIGHT_CHOICE_ENVIRONMENT, LIGHT_CHOICE_EMISSIVE_TRIANGLE} from '../../src/renderer/lightConstants';
import {prepareSceneLightSampling} from '../../src/renderer/sceneAssembly';
import {collectEmissiveTriangles} from '../../src/renderer/lightSampling';
import type {AnalyticLightState} from '../../src/renderer/analyticLightState';
import DirectionalLight from '../../src/scene/DirectionalLight';
import SphereLight from '../../src/scene/SphereLight';
import SpotLight from '../../src/scene/SpotLight';
import Mesh from '../../src/scene/Mesh';
import OpenPBRMaterial from '../../src/scene/OpenPBRMaterial';
import {createPlaneGeometry} from '../../src/util/commonGeometry';

function pack(lights: AnalyticLightState[], tree = new LightHitTree('tree')) {
  return prepareSceneLightSampling(lights, [], 0, 4096, undefined, undefined, undefined, true, tree);
}

describe('spatial analytic sampling', () => {
  it('counts powered analytic lights alone and reuses bounds when crossing the threshold', () => {
    const n = AUTO_LIGHT_TREE_MIN_COUNT;
    const auto = new LightHitTree('auto');
    const material = new OpenPBRMaterial({emissionLuminance: 5, emissionColor: [1, 1, 1]});
    const mesh = new Mesh(createPlaneGeometry(), material);
    const triangles = collectEmissiveTriangles([{mesh, geometry: mesh.geometry, materialIndices: [0]}], [material]);
    const sun = new DirectionalLight({intensity: 0});
    const lights = [...Array.from({length: n - 1}, () => new SphereLight()), sun, new SphereLight({color: [0, 0, 0]})];
    const make = (tree: LightHitTree) => prepareSceneLightSampling(lights, triangles, 7, 4096,
      undefined, undefined, undefined, true, tree);
    const alias = make(auto);
    expect(alias.choiceCount).toBeGreaterThan(n);
    expect(auto.spatial).toBe(false);
    expect(alias.lightData).toEqual(make(new LightHitTree('alias')).lightData);
    const bounds = auto.update(lights, n - 1);
    sun.intensity = 2;
    const spatial = make(auto);
    expect(auto.spatial).toBe(true);
    expect(spatial.lightData).toEqual(make(new LightHitTree('tree')).lightData);
    expect(spatial.choiceOffset).toBeGreaterThan(make(new LightHitTree('alias')).choiceOffset);
    const sampling = auto.update(lights, n);
    sun.intensity = 0;
    expect(make(auto).lightData).toEqual(alias.lightData);
    expect(auto.update(lights, n - 1)).toBe(bounds);
    sun.intensity = 1;
    expect(auto.update(lights, n)).toBe(sampling);
  });

  it.each([2, 3, 19, MAX_ANALYTIC_LIGHTS])('partitions preorder by source and replays finite leaves for %i lights', count => {
    const lights = Array.from({length: count}, (_, i) => {
      if (i % 4 === 0) return new DirectionalLight();
      const light = new SphereLight({intensity: i % 3 ? i : 0});
      light.position = [i * 7 % count, i % 17, -i];
      return light;
    });
    const {choiceOffset, lightData: data, analyticPmfs} = pack(lights);
    const stride = TREE_TEXELS * 4;
    const header = (choiceOffset - 1) * 4;
    const hit = header - data[header] * 8;
    const seen = new Set<number>();
    function visit(node: number): number {
      const link = data[node * stride + 5], power = data[node * stride + 4];
      if (link < 0) {
        const source = -1 - link;
        seen.add(source);
        expect(power).toBe(analyticPmfs[source]);
        expect(data[node * stride + 3] < 0).toBe(lights[source].type === 'DirectionalLight');
        return node + 1;
      }
      expect(visit(node + 1)).toBe(link);
      expect(power).toBeCloseTo(data[(node + 1) * stride + 4] + data[link * stride + 4], 6);
      return visit(link);
    }
    expect(visit(0) * stride).toBe(hit);
    expect(seen.size).toBe(count);
    for (let i = hit; i < header; i += 8) {
      if (data[i + 3] < 0) expect(data[data[i + 7] * stride + 5]).toBe(data[i + 3]);
    }
  });

  it('refits power without rebuilding geometry and refreshes cone and position edits', () => {
    const tree = new LightHitTree('tree');
    const spot = new SpotLight();
    const lights = [spot, new SphereLight({intensity: 0})];
    const geometry = tree.update(lights);
    const before = pack(lights, tree);
    spot.intensity = 0;
    expect(tree.update(lights)).toBe(geometry);
    const dark = pack(lights, tree);
    expect(dark.choiceCount).toBe(0);
    expect(dark.lightData[4]).toBe(0);
    expect(dark.choiceOffset).toBe(before.choiceOffset);
    expect(dark.lightData[dark.choiceOffset * 4 - 4]).toBe(3);
    spot.color = [.5, 1, 0];
    spot.intensity = 2;
    expect(pack(lights, tree).lightData[4]).toBe(1);
    expect(tree.update(lights)).toBe(geometry);
    spot.outerAngle = 60;
    const wider = tree.update(lights)!;
    expect(wider).not.toBe(geometry);
    expect(wider[TREE_TEXELS * 4 + 11]).toBeCloseTo(.5);
    spot.position = [3, 4, 5];
    expect(tree.update(lights)).not.toBe(wider);
  });

  it('preserves absolute environment and mesh probabilities and the original catcher distribution', () => {
    const material = new OpenPBRMaterial({emissionLuminance: 5, emissionColor: [1, 1, 1]});
    const mesh = new Mesh(createPlaneGeometry(), material);
    const triangles = collectEmissiveTriangles([{mesh, geometry: mesh.geometry, materialIndices: [0]}], [material]);
    const lights = [new DirectionalLight(), new SphereLight()];
    const make = (tree?: LightHitTree) => prepareSceneLightSampling(lights, triangles, 7, 4096,
      undefined, undefined, undefined, true, tree);
    const original = make();
    const expected = [original.environmentPmf, ...triangles.map(t => t.selectionPmf)];
    const result = make(new LightHitTree('tree'));
    const {choiceOffset, lightData: data, shadowCatcherChoiceOffset: n} = result;
    expect(n).toBe(3);
    const mass = data[choiceOffset * 4 - 1];
    expect(mass + data[choiceOffset * 4 - 2]).toBeCloseTo(1, 6);
    const words = new Uint32Array(data.buffer);
    const actual = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      const at = (choiceOffset + i) * 4;
      expect(words[at + 2]).toBe(i === 0 ? LIGHT_CHOICE_ENVIRONMENT : LIGHT_CHOICE_EMISSIVE_TRIANGLE);
      actual[i] += mass * data[at] / n;
      actual[words[at + 1]] += mass * (1 - data[at]) / n;
    }
    expected.forEach((p, i) => expect(actual[i]).toBeCloseTo(p, 6));
    const catcher = (x: typeof result) => {
      const at = (x.choiceOffset + x.shadowCatcherChoiceOffset) * 4;
      return x.lightData.slice(at, at + x.shadowCatcherChoiceCount * 4);
    };
    expect(catcher(result)).toEqual(catcher(original));
  });

  it('supports only distant lights and switches back to one light', () => {
    const tree = new LightHitTree('tree');
    const lights = [new DirectionalLight(), new DirectionalLight({intensity: 3})];
    const {choiceOffset, lightData} = pack(lights, tree);
    expect(lightData[choiceOffset * 4 - 4]).toBe(0);
    expect(lightData[TREE_TEXELS * 4 + 4]).toBe(.25);
    expect(pack(lights.slice(1), tree).choiceOffset).toBe(0);
  });
});
