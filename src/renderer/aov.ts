/**
 * Optional surface outputs, separate from beauty and OIDN guides. Default selection [].
 * centerNormal/centerDepth/centerPosition use the ID pixel-center pinhole hit once,
 * skipping alpha < .5 and shadow catchers (up to 32 layers). Their alpha is 1 on
 * hit, otherwise zero RGBA. centerNormal is signed unit world shading normal including
 * the base normal map, without camera-facing flips, including on double-sided
 * backfaces; centerDepth is nonnegative camera-forward distance, centerPosition
 * is world xyz. Depth, position, roughness, reflectance and color retain jitter/DOF averaging.
 */
export type AovKind = 'depth' | 'position' | 'roughness' | 'diffuseAlbedo' | 'specularAlbedo' | 'id' | 'motion' | 'diffuseColor' | 'specularColor' | 'centerNormal' | 'centerDepth' | 'centerPosition';
export const AOV_KINDS: readonly AovKind[] = ['depth', 'position', 'roughness', 'diffuseAlbedo', 'specularAlbedo', 'id', 'motion', 'diffuseColor', 'specularColor', 'centerNormal', 'centerDepth', 'centerPosition'];
export {AOV_BACKGROUND_ID, allocateAovId, validateAovId} from '../scene/aovId.js';
/** Display-resolution AOVs only guide texture detail; 4 jittered samples match 16 within measurement noise. */
export const DISPLAY_AOV_SAMPLE_CAP = 4;
/** Mask bits of directional reflectance quadrature (diffuseAlbedo, specularAlbedo). */
export const AOV_REFLECTANCE_MASK = 24;
/** Mask bits of resolved texture colors (diffuseColor, specularColor). */
export const AOV_COLOR_MASK = 384;
/** Mask bits of optional pixel-center shading normal, depth and position. */
export const AOV_PRIMARY_MASK = 3584;
/** Internal AOV trace policy for an external temporal reconstruction model. */
export const AOV_VIEWPORT_GUIDES_BIT = 0x40000000;
/** Keep public first-surface AOVs in a separate pass when requested with viewport guides. */
export type ViewportGuideMode = boolean | 'separate';
export const VIEWPORT_AOVS: readonly AovKind[] = ['centerDepth', 'centerNormal', 'motion', 'roughness', 'diffuseAlbedo', 'specularAlbedo'];
/** Whether a kind uses one unjittered pinhole sample. */
export function isCenterAov(kind: AovKind): boolean {
  return kind === 'id' || kind === 'motion' || kind === 'centerNormal' || kind === 'centerDepth' || kind === 'centerPosition';
}
/** Mask bits of kinds accumulated over jittered samples. */
export const AOV_ACCUMULATED_MASK = 31 | AOV_COLOR_MASK;
/** Kinds that fit the compact display-resolution storage. */
export const COMPACT_AOV_KINDS: readonly AovKind[] = ['depth', 'diffuseColor', 'specularColor'];
// Four vec4 lanes for accumulated geometry/reflectance; two for center ID/motion.
// Depth and roughness share a lane; coverage is position.w. A lobe's albedo and
// color share its reflectance lane, so a render requests at most one of them.
export const AOV_LAYOUT = {accumulatedBytes: 64, centerBytes: 32, primaryBytes: 32,
  depthRoughness: 0, position: 4, diffuseAlbedo: 8, specularAlbedo: 12,
  id: 0, motion: 4} as const;
/** Kind index read by resolve and display shaders; colors resolve like the albedo sharing their lane. */
export function aovLaneKind(kind: AovKind): number {
  return kind === 'diffuseColor' ? 3 : kind === 'specularColor' ? 4 : AOV_KINDS.indexOf(kind);
}
export function aovMask(kinds: readonly AovKind[]): number {
  let mask = 0;
  for (const kind of kinds) {
    const index = AOV_KINDS.indexOf(kind);
    if (index < 0) throw new RangeError(`Unknown AOV: ${kind}`);
    mask |= 1 << index;
  }
  if ((mask & 8) && (mask & 128)) throw new RangeError('diffuseAlbedo and diffuseColor cannot be requested together');
  if ((mask & 16) && (mask & 256)) throw new RangeError('specularAlbedo and specularColor cannot be requested together');
  return mask;
}
export interface AovInstanceSnapshot {
  object: number; instance: number; topology: number; vertices: number; geometry: number;
  transform: Float32Array;
}
export interface AovFrameSnapshot {
  width: number; height: number;
  cameraEye?: Float32Array; cameraForward?: Float32Array;
  viewProjection: Float32Array; instances: readonly AovInstanceSnapshot[];
  /** CPU history used to pack the previous positions of meshes that deformed. */
  geometryPositions?: ReadonlyMap<number, Float32Array>;
  geometryVersions?: ReadonlyMap<number, number>;
}
/** Per-render history; camera pose, projection and rigid transforms may change without resetting. */
export class AovHistory {
  private frame?: AovFrameSnapshot;
  private instances=new Map<string,AovInstanceSnapshot>();
  constructor(public captureDeformation = false) {}
  clear() { this.frame = undefined; this.instances.clear(); }
  previous(next: AovFrameSnapshot): AovFrameSnapshot | undefined {
    const old = this.frame;
    return old && old.width === next.width && old.height === next.height ? old : undefined;
  }
  match(next: AovFrameSnapshot, instance: AovInstanceSnapshot): AovInstanceSnapshot | undefined {
    const old = this.previous(next) ? this.instances.get(`${instance.object}:${instance.instance}`) : undefined;
    return old && old.topology === instance.topology ? old : undefined;
  }
  positions(next: AovFrameSnapshot, geometry: number): Float32Array | undefined {
    return this.previous(next)?.geometryPositions?.get(geometry);
  }
  accept(frame: AovFrameSnapshot) {
    const oldPositions = this.frame?.geometryPositions, oldVersions = this.frame?.geometryVersions;
    const positions = this.captureDeformation && frame.geometryPositions ? new Map([...frame.geometryPositions].map(([id, values]) =>
      [id, oldVersions?.get(id) === frame.geometryVersions?.get(id) ? oldPositions?.get(id) ?? values.slice() : values.slice()])) : undefined;
    this.frame = {...frame, cameraEye: frame.cameraEye?.slice(), cameraForward: frame.cameraForward?.slice(), viewProjection: frame.viewProjection.slice(),
      instances: frame.instances.map(i => ({...i, transform: i.transform.slice()})), geometryPositions: positions,
      geometryVersions: this.captureDeformation ? new Map(frame.geometryVersions) : undefined};
    this.instances.clear();
    for (const instance of this.frame.instances) this.instances.set(`${instance.object}:${instance.instance}`,instance);
  }
}
