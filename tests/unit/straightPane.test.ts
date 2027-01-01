import {packNativeGraphs} from '../../native/src/material-graph.js';
import {afterEach, expect, it} from 'vitest';
import Material from '../../src/scene/OpenPBRMaterial.js';
import Texture from '../../src/scene/Texture.js';
import {parseMaterialX} from '../../src/materialx.js';
import MaterialTable from '../../src/renderer/MaterialTable.js';
import {MATERIAL_FLOAT_COUNT, materialLayoutFields} from '../../src/renderer/materialLayoutSchema.js';
import {MaterialGraphState, setMaterialGraphPlanner} from '../../src/renderer/materialGraph/state.js';
import {packPaneFlags, packedPaneThreshold} from '../../src/renderer/straightPane.js';

const thin = materialLayoutFields().find(f => f.name === 'thin')!.offset / 4;
const clear = {thinWalled: true, transmissionWeight: 1, specularRoughness: 0, doubleSided: true};
afterEach(() => setMaterialGraphPlanner());

it.each(['web', 'native'])('preserves %s thin walls and updates eligibility on parameter and map edits', backend => {
  const pane = new Material(clear);
  const materials = [new Material(), new Material({thinWalled: true}), pane];
  const table = new MaterialTable(materials, []);
  const read = () => {
    table.repackParams(materials);
    const packed = backend === 'native' ? packNativeGraphs(table.getBufferArray(), materials, []) :
      packPaneFlags(table.getBufferArray(), materials.length);
    expect(packed[thin]).toBe(0);
    expect(packed[thin + MATERIAL_FLOAT_COUNT]).toBe(1);
    return packed[thin + 2 * MATERIAL_FLOAT_COUNT] > packedPaneThreshold;
  };
  expect(read()).toBe(true);
  pane.specularColor = [1, 1, .9];
  expect(read()).toBe(false);
  pane.specularColor = [1, 1, 1];
  expect(read()).toBe(true);

  const map = new Texture({width: 1, height: 1, data: new Uint8Array([255, 128, 0, 255])});
  const maps = [new Material({...clear, transmissionMap: map}), new Material({...clear, roughnessMap: map})];
  const data = new MaterialTable(maps, []).getBufferArray();
  const packed = backend === 'native' ? packNativeGraphs(data, maps, []) : packPaneFlags(data, maps.length);
  expect(packed[thin]).toBeGreaterThan(packedPaneThreshold);
  expect(packed[thin + MATERIAL_FLOAT_COUNT]).toBe(1);
});

it.each(['specialized', 'interpreter'] as const)('excludes %s MaterialX panes and preserves graph data', tier => {
  const {graph} = parseMaterialX(`<materialx version="1.39">
    <noise2d name="Grain" type="float"/>
    <open_pbr_surface name="Panel" type="surfaceshader">
      <input name="specular_roughness" type="float" nodename="Grain"/>
    </open_pbr_surface>
    <surfacematerial name="Window" type="material">
      <input name="surfaceshader" type="surfaceshader" nodename="Panel"/>
    </surfacematerial>
  </materialx>`);
  const pane = new Material({...clear, graph});
  const table = new MaterialTable([pane], []);
  setMaterialGraphPlanner({tier, interim: false});
  const state = new MaterialGraphState();
  state.interpreterAvailable = true;
  state.request([pane]);
  state.install(state.requested, state.revision);
  const data = state.pack(table.getBufferArray(), []);
  expect(data.length).toBeGreaterThan(MATERIAL_FLOAT_COUNT);
  expect(packPaneFlags(data.slice(), 1)).toEqual(data);
  pane.graph = undefined;
  state.request([pane]);
  state.install(state.requested, state.revision);
  expect(packPaneFlags(state.pack(table.getBufferArray(), []), 1)[thin]).toBeGreaterThan(packedPaneThreshold);
});
