import * as THREE from 'three';

/** `userData` flag of viewer objects placed in a sketch scene, such as studio lights; the scene tree leaves them out. */
export const VIEWER_OWNED = 'mutracerViewerOwned';

const USER_DATA = ['mutracerHiddenBackground', 'mutracerGroundedSkybox'] as const;

/**
 * A sketch's own environment and background, kept while the viewer's
 * lighting replaces them and written back when it is removed.
 */
export class SketchLook {
  private readonly environment: THREE.Texture | null;
  private readonly environmentIntensity: number;
  private readonly environmentRotation: THREE.Euler;
  private readonly background: THREE.Scene['background'];
  private readonly backgroundIntensity: number;
  private readonly backgroundRotation: THREE.Euler;
  private readonly userData: Record<string, unknown>;

  constructor(private readonly scene: THREE.Scene) {
    this.environment = scene.environment;
    this.environmentIntensity = scene.environmentIntensity;
    this.environmentRotation = scene.environmentRotation.clone();
    this.background = scene.background;
    this.backgroundIntensity = scene.backgroundIntensity;
    this.backgroundRotation = scene.backgroundRotation.clone();
    this.userData = Object.fromEntries(USER_DATA.map(key => [key, scene.userData[key]]));
  }

  restoreEnvironment() {
    this.scene.environment = this.environment;
    this.scene.environmentIntensity = this.environmentIntensity;
    this.scene.environmentRotation.copy(this.environmentRotation);
  }

  restore() {
    this.restoreEnvironment();
    this.scene.background = this.background;
    this.scene.backgroundIntensity = this.backgroundIntensity;
    this.scene.backgroundRotation.copy(this.backgroundRotation);
    for (const key of USER_DATA) {
      if (this.userData[key] === undefined) delete this.scene.userData[key];
      else this.scene.userData[key] = this.userData[key];
    }
  }
}
