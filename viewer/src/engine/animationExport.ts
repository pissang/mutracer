import { Matrix4, type Vector3 } from 'three';
import { Zip, ZipPassThrough } from 'fflate';
import type { TemporalExportSettings } from './temporalExport';
import type { ExportFormat } from './ViewerEngine';

export type VideoFormat = 'mp4' | 'webm';
export interface VideoResult { blob: Blob; name: string; save(): void }
export type Motion = { kind: 'turntable' | 'clip'; fps: number; duration: number; temporal?: TemporalExportSettings };

export const MAX_ARCHIVE_BYTES = 2 ** 31;
export const MAX_FRAMES = 65534;

export function frameCount({fps, duration}: Motion) {
  // glTF key times are float32. Avoid adding a nearly duplicate endpoint.
  return Math.max(1, Math.ceil(duration * fps - 1e-6 * duration * fps));
}

export function orbitMatrix(world: Matrix4, pivot: Vector3, fraction: number) {
  return new Matrix4().makeTranslation(pivot.x, pivot.y, pivot.z)
    .multiply(new Matrix4().makeRotationY(2 * Math.PI * fraction))
    .multiply(new Matrix4().makeTranslation(-pivot.x, -pivot.y, -pivot.z))
    .multiply(world);
}

export async function* checkedFrames(motion: Motion, signal: AbortSignal, render: (count: number) => AsyncIterable<Blob>) {
  const count = frameCount(motion);
  if (!Number.isSafeInteger(count) || count > MAX_FRAMES || !(motion.fps > 0 && motion.duration > 0))
    throw new Error('Choose a duration and frame rate giving 1–65534 frames.');
  let received = 0;
  signal.throwIfAborted();
  for await (const frame of render(count)) {
    signal.throwIfAborted();
    if (++received > count) throw new Error('Too many animation frames.');
    yield frame;
  }
  signal.throwIfAborted();
  if (received !== count) throw new Error(`Expected ${count} frames, received ${received}.`);
}

// Frames are already encoded. Store each immediately so we only need one
// decoded array buffer at a time, including in a WebView without file APIs.
export async function renderSequence(motion: Motion, format: ExportFormat, signal: AbortSignal,
  render: (count: number) => AsyncIterable<Blob>) {
  const parts: Blob[] = [];
  let bytes = 0;
  const zip = new Zip((error, data) => {
    if (error) throw error;
    bytes += data.byteLength;
    if (bytes >= MAX_ARCHIVE_BYTES) throw new Error('Animation exceeds 2 GiB. Reduce size or frame rate.');
    parts.push(new Blob([data as Uint8Array<ArrayBuffer>]));
  });
  try {
    let i = 0;
    for await (const blob of checkedFrames(motion, signal, render)) {
      const data = new Uint8Array(await blob.arrayBuffer());
      signal.throwIfAborted();
      const entry = new ZipPassThrough(`frame-${String(i + 1).padStart(5, '0')}.${format}`);
      zip.add(entry);
      entry.push(data, true);
      ++i;
    }
    zip.end();
    return new Blob(parts, {type: 'application/zip'});
  } finally {
    zip.terminate();
  }
}
