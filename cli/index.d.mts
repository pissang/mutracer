import type {Scene, PerspectiveCamera, OrthographicCamera} from 'three';

export interface Pose {
  t: number;
  frame: number;
  scene: Scene;
  camera: PerspectiveCamera | OrthographicCamera;
}
export interface Progress {
  event: string;
  completed: number;
  total?: number;
  frame?: number;
  t?: number;
  context?: boolean;
  message?: string;
  code?: number|string;
  pointer?: string;
  hint?: string;
  settings?: RenderReport['settings'];
  timing?: Record<string,number>;
  elapsedMs?: number;
  attempt?: number;
}
export interface Animation {
  /** Caller-owned Three.js scene. Required. */
  scene: Scene;
  /** Caller-owned Three.js camera. Required. */
  camera: Pose['camera'];
  /** Assign a repeatable pose at t seconds. Defaults to a static scene. */
  frame?: (pose: Pose) => void | Promise<void>;
  /** Seconds. Required for video. Omit for an image at time zero. */
  duration?: number;
  /** Integer frames per second, 1–240. Default 24. */
  fps?: number;
  /** Output pixels, default [1280,720]. Use even edges for MP4. */
  size?: readonly [number,number];
  /** Samples per pixel, 1–16384. Defaults to the video preset or 32 for images. */
  spp?: number;
  /** Default hardware where supported. */
  tracer?: 'hardware'|'software';
  /** Default fixed. Choose frame to add the frame number. */
  seed?: 'fixed'|'frame';
  /** Unsigned 32-bit seed. Default 12345. */
  seedValue?: number;
  /** Native shot render options. Default depth 6. */
  render?: Record<string,unknown>;
  /** Native shot display options. Default AgX with exposure 1. */
  display?: Record<string,unknown>;
  /** Optional cancellation signal. Default none. */
  signal?: AbortSignal;
  /** Synchronous progress notification. Default none. */
  onProgress?: (event: Progress) => void;
}
export interface VideoOptions extends Animation {
  duration: number;
  /** Experimental video profile. Default balanced. */
  preset?: string;
  /** Inclusive zero-based frame range. Default whole shot. */
  frames?: readonly [number,number];
  /** OIDN 3 reconstruction factor from 1 to 3. Default 1. */
  upscale?: number;
  /** History controls. Defaults to continuous history. */
  temporal?: {
    /** Frame indices or times in seconds. Default empty. */
    cuts?: readonly (number | {time:number})[];
    /** Initial OIDN 3 iterations, 0–64. Default 8. */
    warmupFrames?: number;
    /** Bidirectional strength, 0–1. Default 0.5 adds up to four frames per side when tracking reflections. */
    strength?: number;
    /** Bidirectional reflection tracking. Default auto. */
    reflectionMotion?: boolean|'auto';
    /** Bidirectional vector blur. Omit or use zero to disable. */
    motionBlur?: {
      /** Centered shutter angle in degrees, 0–360. Required when motionBlur is set. */
      shutterAngle: number;
    };
    /** Bidirectional GPU memory limit in bytes. Default device budget. */
    memoryBudget?: number;
  };
  /** Reject fallback from Large to Standard. Default false. */
  strict?: boolean;
}
interface Destination {
  /** Local .mp4 or .png path in an existing directory. Required. */
  output: string;
  /** Replace the destination only after success. Default false. */
  overwrite?: boolean;
}
export interface RenderReport {
  frames: number;
  fps: number;
  settings: {size: [number,number]; spp: number; denoise: string; tracer:string};
  traceSize: [number,number];
  pixelSamples: number;
  warmupFrames: number;
  model: string;
  denoiserWeights?: string[];
  directLightCandidates?: number | "auto";
  preset?: string;
  presetVersion?: number;
  elapsedMs: number;
  device?: {name:string; api:string};
  hardwareRayQuery?: boolean;
  traversal?: string;
  reason?: string;
  gpuBytes?: number;
  latency?: number;
  window?: {requested:unknown; selected:unknown; reduced:boolean};
  warnings: {message:string; code?:string; hint?:string; pointer?:string}[];
  submitted: number;
  estimatedContextFrames: number;
  contextFrames: number;
  completed: number;
  encoded: number;
  retries: number;
}
export class RenderError extends Error {
  code: number|string;
  pointer: string;
  hint: string;
}
export function validateVideo(options: VideoOptions): Promise<RenderReport>;
export function renderVideo(options: VideoOptions & Destination & {
  /** Receive a copy of each PNG before encoding. Default none. */
  onFrame?: (frame:{frame:number; t:number; bytes:Uint8Array})=>void|Promise<void>;
}): Promise<RenderReport & {path:string}>;
export function renderImage(options: Animation & Destination & {
  /** Time in seconds within the animation. Default 0. */
  time?: number;
}): Promise<RenderReport & {path:string}>;

export class NativeError extends Error { code:number }
export class Worker {
  static open(): Promise<Worker>;
  info: Record<string,unknown>;
  scene(input:Uint8Array, cameraRange?:[number,number]): Promise<void>;
  request(type:string, fields:object, bytes?:Uint8Array): Promise<{header:Record<string,unknown>; bytes?:Uint8Array}>;
  close():Promise<void>;
}
export function binary():string;
export function nativeCommand(args:string[]):Promise<void>;
