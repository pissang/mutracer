import { Box3, Matrix3, Mesh, Raycaster, Vector3, type Intersection, type Object3D } from 'three';

const STEP_HEIGHT = 0.32;
const MAX_DROP = 0.75;
const CLEARANCE = 0.18;
const WALKABLE_NORMAL = 0.65;

type Surface = { mesh: Mesh; bounds: Box3 };
const isVisible = (object: Object3D): boolean => object.visible && (!object.parent || isVisible(object.parent));

/** Short probes against the static geometry of the catalog's walkable sketches, in metres. */
export class WalkSurface {
  private readonly surfaces: Surface[] = [];
  private readonly ray = new Raycaster();
  private readonly hits: Intersection[] = [];
  private readonly normal = new Vector3();
  private readonly normalMatrix = new Matrix3();
  private readonly origin = new Vector3();
  private readonly proposed = new Vector3();
  private readonly direction = new Vector3();
  private readonly down = new Vector3();
  private eyeHeight?: number;

  constructor(root: Object3D, private readonly up: Vector3) {
    root.updateMatrixWorld(true);
    this.down.copy(up).negate();
    root.traverse(object => {
      if (!(object instanceof Mesh) || !object.geometry.hasAttribute('position')) return;
      // Instanced decorations can have large bounds and are not needed for floor/wall probes.
      if ('isInstancedMesh' in object) return;
      if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
      const bounds = object.geometry.boundingBox!.clone().applyMatrix4(object.matrixWorld);
      if (!bounds.isEmpty()) this.surfaces.push({ mesh: object, bounds });
    });
  }

  private probe(origin: Vector3, direction: Vector3, far: number, floor: boolean) {
    this.ray.set(origin, direction);
    this.ray.far = far;
    let nearest: Intersection | undefined;
    for (const { mesh, bounds } of this.surfaces) {
      if (!bounds.containsPoint(origin) &&
        (!this.ray.ray.intersectBox(bounds, this.normal) || this.normal.distanceToSquared(origin) > this.ray.far ** 2)) continue;
      if (!isVisible(mesh)) continue;
      this.hits.length = 0;
      this.ray.intersectObject(mesh, false, this.hits);
      for (const hit of this.hits) {
        if (!hit.face) continue;
        const slope = this.normal.copy(hit.face.normal).applyNormalMatrix(this.normalMatrix.getNormalMatrix(mesh.matrixWorld)).dot(this.up);
        if ((slope >= WALKABLE_NORMAL) !== floor) continue;
        nearest = hit;
        this.ray.far = hit.distance;
        break;
      }
    }
    return nearest;
  }

  move = (position: Vector3, motion: Vector3) => {
    if (this.eyeHeight === undefined) {
      const ground = this.probe(position, this.down, 2.5, true);
      this.eyeHeight = ground && ground.distance > 0.4 ? ground.distance : 1.55;
    }
    const distance = motion.length();
    const direction = this.direction.copy(motion).divideScalar(distance);
    this.origin.copy(position).addScaledVector(this.up, STEP_HEIGHT + 0.05 - this.eyeHeight);
    const low = this.probe(this.origin, direction, distance + CLEARANCE, false)?.distance ?? Infinity;
    const high = this.probe(position, direction, distance + CLEARANCE, false)?.distance ?? Infinity;
    const wall = Math.min(low, high);
    if (wall < distance + CLEARANCE) {
      motion.multiplyScalar(Math.max(0, wall - CLEARANCE) / distance);
      if (motion.lengthSq() === 0) return;
    }
    const proposed = this.proposed.copy(position).add(motion);
    this.origin.copy(proposed).addScaledVector(this.up, STEP_HEIGHT - this.eyeHeight);
    const ground = this.probe(this.origin, this.down, STEP_HEIGHT + MAX_DROP, true);
    if (ground) proposed.addScaledVector(this.up, STEP_HEIGHT - ground.distance);
    position.copy(proposed);
  };
}
