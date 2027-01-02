import { BufferTarget, CanvasSource, Mp4OutputFormat, Output, QUALITY_HIGH, WebMOutputFormat, canEncodeVideo } from 'mediabunny';
import type { VideoFormat } from './animationExport';

export async function encodeVideo(format: VideoFormat, width: number, height: number, fps: number,
  frames: AsyncIterable<Blob>, signal: AbortSignal, finishing: () => void) {
  signal.throwIfAborted();
  // Pad the far edges for 4:2:0. Keep the rendered pixels at their original scale.
  const canvas = document.createElement('canvas');
  canvas.width = width + width % 2;
  canvas.height = height + height % 2;
  const context = canvas.getContext('2d', {alpha: false});
  if (!context) throw new Error('Video canvas unavailable.');
  const options = {width: canvas.width, height: canvas.height, quality: QUALITY_HIGH, frameRate: fps};
  const codecs = format === 'mp4' ? ['avc'] as const : ['vp9', 'vp8'] as const;
  let codec: typeof codecs[number] | undefined;
  for (const candidate of codecs) {
    if (await canEncodeVideo(candidate, options)) { codec = candidate; break; }
  }
  signal.throwIfAborted();
  if (!codec) throw new Error(`Cannot encode ${format.toUpperCase()} here at ${canvas.width} × ${canvas.height}. Try a smaller size or PNG ZIP.`);
  const target = new BufferTarget();
  const output = new Output({target, format: format === 'mp4' ? new Mp4OutputFormat() : new WebMOutputFormat()});
  const source = new CanvasSource(canvas, {codec, quality: options.quality});
  output.addVideoTrack(source, {frameRate: fps});
  try {
    await output.start();
    let index = 0;
    for await (const frame of frames) {
      signal.throwIfAborted();
      const bitmap = await createImageBitmap(frame);
      try {
        signal.throwIfAborted();
        context.drawImage(bitmap, 0, 0);
      } finally { bitmap.close(); }
      // Render time varies with scene complexity. Always use the shot clock.
      await source.add(index++ / fps, 1 / fps);
    }
    signal.throwIfAborted();
    finishing();
    await output.finalize();
    signal.throwIfAborted();
    if (!target.buffer?.byteLength) throw new Error('The video encoder returned no data.');
    return new Blob([target.buffer], {type: `video/${format}`});
  } finally {
    if (output.state === 'started') await output.cancel();
    canvas.width = canvas.height = 0;
  }
}
