import {CausticSeedCache} from './seeds.js';
// Adapters live with the experiment so production hosts allocate no seed caches or textures.
export function prepareResearch(pass: any, state: any, backend: 'webgpu', lighting?: any) {
  state.seeds ??= new CausticSeedCache();
  if (backend === 'webgpu') {
    if (state.enabled && pass._preparedMeshData) {
      const seed = state.seeds.collect(
        pass._preparedMeshData.instanceBindings,
        pass._preparedMeshData.materials
      );
      const offset = lighting.lightData.length / 4;
      pass._constants.CAUSTIC_SEED_OFFSET = offset;
      pass._constants.CAUSTIC_SEED_COUNT = seed.count;
      const texels = offset + seed.data.length / 4,
        width = Math.min(Math.max(1, texels), pass._device.limits.maxTextureDimension2D),
        height = Math.ceil(texels / width);
      const data = new Float32Array(width * height * 4);
      data.set(lighting.lightData);
      data.set(seed.data, offset * 4);
      lighting.lightData = data;
      lighting.lightWidth = width;
      lighting.lightHeight = height;
    } else {
      delete pass._constants.CAUSTIC_SEED_OFFSET;
      delete pass._constants.CAUSTIC_SEED_COUNT;
    }

  }
}
