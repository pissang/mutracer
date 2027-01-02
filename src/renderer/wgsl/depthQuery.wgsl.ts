import {queryCoordinates, queryIntersection} from './queuedQuery.wgsl.js';
import {WORKGROUP_SIZE} from '../continuationLayout.js';
import {materialCall, type MaterialShaderHooks} from './materialShaderHooks.js';
import { DEPTH_SAMPLE_GRID } from '../depthQuery.js';

/** Extra entry point in the ray-tracing module; reuses its scene bindings. */
export function createDepthQueryWgsl(materialHooks: MaterialShaderHooks = {}) {
  const queued = !!materialHooks.queuedQueries;
  const coords = queued ? 'coord' : 'id';
  const edge = queued ? WORKGROUP_SIZE : DEPTH_SAMPLE_GRID;
  return /* wgsl */ `
@group(3) @binding(4) var<uniform> depthArea: vec4f;

@compute @workgroup_size(${edge}, ${edge})
fn depthQuery(@builtin(global_invocation_id) id: vec3u) {${queued ? queryCoordinates(DEPTH_SAMPLE_GRID + 'u') + `
  if (any(coord >= vec2u(${DEPTH_SAMPLE_GRID}u))) { return; }` : ''}
  let index = ${coords}.x + ${coords}.y * ${DEPTH_SAMPLE_GRID}u;
  let picking = depthArea.z < 0.0;
  if (picking && index != 0u) {return;}
  let offset = vec2f(${queued ? 'coord' : 'id.xy'}) / ${DEPTH_SAMPLE_GRID - 1}.0 * 2.0 - 1.0;
  let uv = select(depthArea.xy + depthArea.zw * offset * vec2f(1.0, -1.0), depthArea.xy, picking);
  outColor[index] = vec4f(0.0);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return; }
  var ray = initCameraRay(uv);
  let eye = cameraUniform.viewInv[3].xyz;
  let forward = -normalize(cameraUniform.viewInv[2].xyz);
  var si: SurfaceInteraction;
  si.triangleIndex = -1;
  // Ignore invisible catchers and alpha-cutout holes, without stochastic DOF
  // or pixel jitter. A bounded continuation prevents coincident surfaces
  // from keeping the query alive indefinitely.
  ${queryIntersection(queued, true)}
    var material: OpenPbrResolvedMaterial;
    ${materialCall('&material', 'si', materialHooks)}
    if (material.materialType != SHADOW_CATCHER && material.alpha > 0.0) {
      if (picking) {
        let instance = u32(si.instanceIndex) + 1u;
        let materialIndex = u32(si.materialIndex) + 1u;
        outColor[index] = vec4f(f32(instance & 65535u), f32(instance >> 16u),
          f32(materialIndex & 65535u), f32(materialIndex >> 16u));
      } else {
        outColor[index] = vec4f(max(dot(si.position - eye, forward), 0.0), 0.0, 0.0, 0.0);
      }
      return;
    }
    ray = continueAlpha(ray, si);
  }
}
`;
}
export default createDepthQueryWgsl();
