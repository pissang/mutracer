import * as THREE from 'three';

type Hit = { object: THREE.Mesh; point: THREE.Vector3; normal: THREE.Vector3 };
export type Behavior = { click?(hit: Hit): void; advance?(dt: number): boolean };
const STEP = 1 / 60;

export class SketchBehavior {
  private elapsed = 0;
  private awake = true;
  constructor(private script: Behavior = {}) {
    for (const hook of [script.click, script.advance])
      if (hook !== undefined && typeof hook !== 'function') throw new Error('Invalid behavior hook');
  }

  get active() { return this.awake && !!this.script.advance; }

  advance(dt: number, wake: boolean) {
    if (wake) this.awake = true;
    if (!this.active) return;
    this.elapsed += dt;
    while (this.elapsed >= STEP) {
      this.elapsed -= STEP;
      if (!this.script.advance!(STEP)) {
        this.awake = false;
        this.elapsed = 0;
        break;
      }
    }
  }

  click(scene: THREE.Scene, camera: THREE.Camera, x: number, y: number) {
    if (!this.script.click) return false;
    const ray = new THREE.Raycaster(), meshes: THREE.Mesh[] = [];
    ray.setFromCamera(new THREE.Vector2(x * 2 - 1, 1 - y * 2), camera);
    scene.traverseVisible(node => { if (node instanceof THREE.Mesh) meshes.push(node); });
    const hit = ray.intersectObjects<THREE.Mesh>(meshes, false)[0];
    if (hit?.face) {
      const { object, point, instanceId } = hit;
      const matrix = object.matrixWorld.clone();
      if (object instanceof THREE.InstancedMesh && instanceId !== undefined) {
        const instance = new THREE.Matrix4();
        object.getMatrixAt(instanceId, instance);
        matrix.multiply(instance);
      }
      const normal = hit.face.normal.clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(matrix));
      this.script.click({ object, point, normal });
      this.awake = true;
    }
    return true;
  }
}
