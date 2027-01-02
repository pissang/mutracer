import {describe, expect, it} from 'vitest';
import {shouldInlineMaterialGraphs} from '../../src/renderer/materialGraph/inlineGraph';
import {canInlineGraphPlan} from '../../src/renderer/materialGraph/inlinePolicy';
import {emptyGraphIR, graphCategories} from '../../src/renderer/materialGraph/ir';
import {MaterialGraphState} from '../../src/renderer/materialGraph/state';
import MaterialGraph from '../../src/scene/MaterialGraph';
import OpenPBRMaterial from '../../src/scene/OpenPBRMaterial';

function structure(count: number, category: typeof graphCategories[number] = 'noise3d') {
  const graph = emptyGraphIR();
  for (let i = 0; i < count; i++)
    graph.nodes.push(graphCategories.indexOf(i === count - 1 ? category : 'add'), 1, 0, 0, 0);
  return graph;
}

describe('lean graph selection', () => {
  it('limits inline dispatch to one small program', () => {
    expect(shouldInlineMaterialGraphs([])).toBe(false);
    expect(shouldInlineMaterialGraphs([structure(8)])).toBe(true);
    expect(shouldInlineMaterialGraphs([structure(16)])).toBe(true);
    expect(shouldInlineMaterialGraphs([structure(17)])).toBe(false);
    expect(shouldInlineMaterialGraphs([structure(1), structure(1)])).toBe(false);
  });

  it.each(['fractal3d', 'worleynoise2d', 'worleynoise3d', 'cellnoise2d', 'cellnoise3d'] as const)(
    'excludes %s even at the end of a short chain', category => {
      expect(shouldInlineMaterialGraphs([structure(8, category)])).toBe(false);
    });

  it.each([true, false])('checks the entire program set with interpreterAvailable=%s', available => {
    const state = new MaterialGraphState();
    state.interpreterAvailable = available;
    const material = (category: string) => new OpenPBRMaterial({graph: new MaterialGraph({
      nodes: [{id: 'x', category, type: 'float'}], terminal: {specularRoughness: {node: 'x'}}
    })});
    const a = material('noise3d');
    state.request([a, material('noise3d')]);
    const plan = state.requested;
    expect(canInlineGraphPlan(plan)).toBe(true);
    if (available) {
      const {speed, graphFreeBytes} = state.calibration;
      const sample = state.observeCompile(plan, graphFreeBytes + 4096, 5000, 0);
      expect(sample.interpreterBytes).toBe(0);
      expect(state.calibration).toMatchObject({speed, graphFreeBytes});
      const editing = state.editingPlan(() => true, true);
      expect(editing?.shape?.interpreterBytes).toBeGreaterThan(0);
    }
    expect(canInlineGraphPlan({...plan, shape: {...plan.shape!, universal: true}})).toBe(false);
    if (available) {
      const [key, program] = [...plan.shape!.fixed!][0];
      const fixed = new Map([[key, {...program, queuedSurface: undefined}]]);
      expect(canInlineGraphPlan({...plan, shape: {...plan.shape!, fixed}})).toBe(false);
    }
    state.request([a, material('noise2d')]);
    expect(canInlineGraphPlan(state.requested)).toBe(false);
  });
});
