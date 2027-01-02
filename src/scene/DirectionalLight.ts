import type { ColorRGB } from '../types.js';
import SceneNode from './SceneNode.js';

/** Analytic light placed with transform; local -Z is the emission direction and local +X is the IES reference. */
export default class DirectionalLight extends SceneNode {
  /** Light discriminator. */
  readonly type = 'DirectionalLight' as const;
  /** Linear RGB color. Default `[1, 1, 1]`. */
  color: ColorRGB = [1, 1, 1];
  /** Irradiance on a surface facing the light. Default `1`. */
  intensity: number = 1;
  /** Angular diameter in radians, from 0 to π. Default `0` gives sharp shadows. */
  angularDiameter: number = 0;

  /** Creates a light; omitted options retain the field defaults. */
  constructor(params: {
    /** Linear RGB color. Default `[1, 1, 1]`. */
    color?: ColorRGB;
    /** Irradiance on a surface facing the light. Default `1`. */
    intensity?: number;
    /** Angular diameter in radians, from 0 to π. Default `0` gives sharp shadows. */
    angularDiameter?: number;
  } = {}) {
    super();
    this.color = params.color ?? [1, 1, 1];
    this.angularDiameter = params.angularDiameter ?? 0;
    this.intensity = params.intensity ?? 1;
  }
}
