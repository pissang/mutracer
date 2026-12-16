import { Matrix4, Vector3, type Box3, type Camera } from 'three';

/** Camera stored by the asset pipeline, after the viewer grounds the model. */
export interface ModelCamera {
  position: [number, number, number];
  target: [number, number, number];
  fov: number;
  space: 'grounded';
}

function vector(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 &&
    Number.isFinite(value[0]) && Number.isFinite(value[1]) && Number.isFinite(value[2]);
}

export function readModelCamera(value: unknown): ModelCamera | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<ModelCamera>;
  if (candidate.space !== 'grounded' || !vector(candidate.position) || !vector(candidate.target) ||
    typeof candidate.fov !== 'number' || !Number.isFinite(candidate.fov) || candidate.fov <= 0 || candidate.fov >= 180 ||
    candidate.position.every((v, i) => v === candidate.target![i])) return null;
  return candidate as ModelCamera;
}

// A sketch can frame a detail independently of its floor and lighting rig.
function authoredTarget(camera: Camera): [number, number, number] | undefined {
  const value = camera.userData.mutracerOrbitTarget;
  if (vector(value)) return [...value];
}

export function modelCameraPivot(camera: Camera, center: Vector3) {
  const target = authoredTarget(camera);
  if (target) return new Vector3(...target);
  const position = camera.getWorldPosition(new Vector3());
  const direction = camera.getWorldDirection(new Vector3());
  const offset = center.clone().sub(position);
  const depth = offset.dot(direction);
  return position.addScaledVector(direction, depth > 1e-4 ? depth : Math.max(offset.length(), 1e-3));
}

// Native handles the first drag before the viewer switches to orbit controls.
// A camera (or its parent) can move without changing the model bounds.
export function createCameraTargetReader(
  modelCamera: () => Camera | undefined, controlsTarget: Vector3, modelBounds: () => Box3
) {
  let center: Vector3 | undefined;
  const pose = new Matrix4();
  const pivot = new Vector3();
  return (boundsChanged: boolean): [number, number, number] => {
    if (boundsChanged) center = undefined;
    const camera = modelCamera();
    if (!camera) return controlsTarget.toArray();
    const target = authoredTarget(camera);
    if (target) return target;
    camera.updateWorldMatrix(true, false);
    if (!center || !pose.equals(camera.matrixWorld)) {
      center ??= modelBounds().getCenter(new Vector3());
      pivot.copy(modelCameraPivot(camera, center));
      pose.copy(camera.matrixWorld);
    }
    return pivot.toArray();
  };
}
