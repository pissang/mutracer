import * as THREE from 'three';

/** `userData` flag of viewer objects placed in a sketch scene, such as studio lights; the scene tree leaves them out. */
export const VIEWER_OWNED = 'mutracerViewerOwned';

const USER_DATA = ['mutracerHiddenBackground', 'mutracerGroundedSkybox'] as const;

interface Look {
  environment: THREE.Texture | null;
  environmentIntensity: number;
  environmentRotation: THREE.Euler;
  background: THREE.Scene['background'];
  backgroundIntensity: number;
  backgroundRotation: THREE.Euler;
  userData: Record<string, unknown>;
}

function read(scene: THREE.Scene): Look {
  return {
    environment: scene.environment, environmentIntensity: scene.environmentIntensity,
    environmentRotation: scene.environmentRotation.clone(), background: scene.background,
    backgroundIntensity: scene.backgroundIntensity, backgroundRotation: scene.backgroundRotation.clone(),
    userData: Object.fromEntries(USER_DATA.map(key => [key, scene.userData[key]]))
  };
}

const same = (a: unknown, b: unknown) => a instanceof THREE.Euler && b instanceof THREE.Euler ? a.equals(b) : a === b;

/**
 * A sketch's own environment and background, kept while the viewer's
 * lighting replaces them and written back when it is removed.
 */
export class SketchLook {
  private readonly own: Look;
  private written: Look | null = null;

  constructor(private readonly scene: THREE.Scene) {
    this.own = read(scene);
  }

  /** Takes the values the sketch set since the viewer last wrote as its own. */
  absorb() {
    const written = this.written;
    if (!written) return;
    const now = read(this.scene);
    for (const key of Object.keys(now) as (keyof Look)[]) {
      if (key === 'userData') continue;
      if (!same(now[key], written[key])) (this.own as unknown as Record<string, unknown>)[key] = now[key];
    }
    for (const key of USER_DATA) if (now.userData[key] !== written.userData[key]) this.own.userData[key] = now.userData[key];
  }

  /** Records what the viewer wrote, to tell the sketch's later changes apart. */
  wrote() {
    this.written = read(this.scene);
  }

  restoreEnvironment() {
    this.scene.environment = this.own.environment;
    this.scene.environmentIntensity = this.own.environmentIntensity;
    this.scene.environmentRotation.copy(this.own.environmentRotation);
  }

  restore() {
    this.restoreEnvironment();
    this.scene.background = this.own.background;
    this.scene.backgroundIntensity = this.own.backgroundIntensity;
    this.scene.backgroundRotation.copy(this.own.backgroundRotation);
    for (const key of USER_DATA) {
      if (this.own.userData[key] === undefined) delete this.scene.userData[key];
      else this.scene.userData[key] = this.own.userData[key];
    }
  }
}
