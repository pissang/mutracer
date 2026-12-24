import { MathUtils, Quaternion, Vector3, type PerspectiveCamera } from 'three';

export type NavigationMode = 'orbit' | 'fly' | 'walk';

const directions = {
  KeyW: [0, 0, 1], ArrowUp: [0, 0, 1],
  KeyS: [0, 0, -1], ArrowDown: [0, 0, -1],
  KeyD: [1, 0, 0], ArrowRight: [1, 0, 0],
  KeyA: [-1, 0, 0], ArrowLeft: [-1, 0, 0],
  KeyE: [0, 1, 0], KeyQ: [0, -1, 0]
} as const;
const LOOK_SPEED = 0.003;
const MAX_PITCH = MathUtils.degToRad(89);
export const LOOK_DRAG_THRESHOLD = 4;

export type NavigationInput =
  | { code: string; pressed: boolean }
  | { dx: number; dy: number }
  | { reset: true };

export class FirstPersonNavigation {
  private keys = new Set<string>();
  private dx = 0;
  private dy = 0;
  private readonly forward = new Vector3();
  private readonly right = new Vector3();
  private readonly motion = new Vector3();
  private readonly rotation = new Quaternion();
  private readonly position = new Vector3();

  accepts(mode: NavigationMode, code: string) {
    if (mode === 'orbit' || (mode === 'walk' && (code === 'KeyE' || code === 'KeyQ'))) return false;
    return code === 'ShiftLeft' || code === 'ShiftRight' || Object.hasOwn(directions, code);
  }

  input(mode: NavigationMode, event: NavigationInput) {
    if ('reset' in event) {
      this.clear();
    } else if ('code' in event) {
      if (!event.pressed) this.keys.delete(event.code);
      else if (this.accepts(mode, event.code)) this.keys.add(event.code);
    } else if (mode !== 'orbit') {
      this.dx += event.dx;
      this.dy += event.dy;
    }
  }

  clear() {
    this.dx = this.dy = 0;
    this.keys.clear();
  }

  get moving() {
    if (this.dx || this.dy) return true;
    for (const code of this.keys) if (Object.hasOwn(directions, code)) return true;
    return false;
  }

  update(camera: PerspectiveCamera, mode: 'fly' | 'walk', dt: number, unitsPerMetre: number, target: Vector3,
    walk?: (position: Vector3, motion: Vector3) => void) {
    let x = 0, y = 0, z = 0;
    for (const key of this.keys) {
      const direction = directions[key as keyof typeof directions];
      if (!direction) continue;
      x += direction[0]; y += direction[1]; z += direction[2];
    }
    if (!(this.dx || this.dy || (dt && (x || y || z)))) return false;
    const looking = this.dx !== 0 || this.dy !== 0;
    const up = camera.up;
    const distance = Math.max(0.1 * unitsPerMetre, camera.position.distanceTo(target));
    const forward = camera.getWorldDirection(this.forward);
    const right = this.right;
    if (looking) {
      const pitch = Math.asin(MathUtils.clamp(forward.dot(up), -1, 1));
      // Reflected sketch views reverse screen-space yaw and strafing.
      const sign = Math.sign(camera.scale.x) || 1;
      const yaw = -this.dx * LOOK_SPEED * sign;
      camera.quaternion.premultiply(this.rotation.setFromAxisAngle(up, yaw));
      forward.applyAxisAngle(up, yaw);
      right.crossVectors(forward, up);
      if (right.lengthSq() < 1e-10) right.set(1, 0, 0).applyQuaternion(camera.quaternion);
      right.normalize();
      const turn = MathUtils.clamp(pitch - this.dy * LOOK_SPEED, -MAX_PITCH, MAX_PITCH) - pitch;
      camera.quaternion.premultiply(this.rotation.setFromAxisAngle(right, turn));
      forward.applyAxisAngle(right, turn);
      this.dx = this.dy = 0;
    }
    right.crossVectors(forward, up).normalize().multiplyScalar(Math.sign(camera.scale.x) || 1);
    const motion = this.motion.copy(forward);
    if (mode === 'walk') motion.projectOnPlane(up).normalize();
    motion.multiplyScalar(z).addScaledVector(right, x).addScaledVector(up, mode === 'fly' ? y : 0);
    this.position.copy(camera.position);
    if (dt && motion.lengthSq() > 0) {
      const speed = (mode === 'walk' ? 1.5 : 4) * (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') ? 2.5 : 1);
      motion.normalize().multiplyScalar(speed * unitsPerMetre * dt);
      if (mode === 'walk' && walk) walk(camera.position, motion);
      else camera.position.add(motion);
    }
    if (!looking && camera.position.equals(this.position)) return false;
    target.copy(camera.position).addScaledVector(forward, distance);
    camera.updateMatrixWorld();
    return true;
  }
}
