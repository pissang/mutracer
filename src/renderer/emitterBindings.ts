import {tlasInstanceSlots, type FlattendBVH} from './bvhAccel.js';
import type {MeshInstances} from './meshInstances.js';
import type MeshState from '../scene/MeshState.js';
import type Geometry from '../scene/Geometry.js';

/** Resolve current GPU addresses after visibility selection or TLAS repacking.
 * A linear instance buffer uses source order. Software traversal reorders leaves. */
export function emitterBindings<M extends MeshState>(
    bindings: {mesh: M; geometry: Geometry; materialIndices: number[]}[], instances: MeshInstances, regions: ReadonlyMap<Geometry, {vertexOffset: number; indexOffset: number; materialIndices: number[]}>,
    tlas: FlattendBVH, active: (material: number) => boolean
) {
    const result: {mesh: M; geometry: Geometry; materialIndices: number[]; instanceSlots: number[]; vertexOffset: number}[] = [];
    let reordered: Map<number, number> | undefined;
    function gpuSlot(index: number) {
        if (!tlas.buffer.byteLength) return index;
        reordered ??= tlasInstanceSlots(tlas);
        return reordered.get(index) ?? -1;
    }
    bindings.forEach((binding, index) => {
        if (!binding.materialIndices.some(active)) return;
        const slots = new Array<number>(binding.mesh.instanceData?.count ?? 1).fill(-1);
        if (Array.isArray(instances)) slots[0] = gpuSlot(index);
        else for (const slot of instances.bindingSlots[index] ?? []) slots[instances.localIndices[slot]] = gpuSlot(slot);
        result.push({...binding, instanceSlots: slots, vertexOffset: regions.get(binding.geometry)!.vertexOffset});
    });
    return result;
}
