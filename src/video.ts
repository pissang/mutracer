import {generateFrames,videoSettings,type VideoOptions} from './video/frames.js';
export {renderFrames, type VideoOptions, type VideoProgress} from './video/frames.js';

/** Export a silent H.264 MP4 at the shot frame rate. Requires WebCodecs and mp4box. */
export async function renderVideo(options: VideoOptions): Promise<Blob> {
  const settings = videoSettings(options);
  const {fps,count,size:[width,height]} = settings;
  if (width % 2 || height % 2) throw new Error('Use even MP4 dimensions.');
  if (typeof VideoEncoder === 'undefined') throw new Error('WebCodecs unavailable. Use renderFrames.');
  const config: VideoEncoderConfig = {
    codec:'avc1.420034',width,height,framerate:fps,latencyMode:'realtime',
    bitrate:Math.max(500000,Math.round(width*height*fps*0.24)),avc:{format:'avc'}
  };
  if (!(await VideoEncoder.isConfigSupported(config)).supported)
    throw new Error('H.264 is unavailable at this size and frame rate. Use renderFrames.');
  const {createFile} = await import('mp4box');
  const file = createFile();
  let track = 0, written = 0, failure: unknown;
  const encoder = new VideoEncoder({
    error: error => { failure = error; },
    output(chunk,metadata) {
      try {
        if (!track) {
          const record = metadata?.decoderConfig?.description;
          if (!record) throw new Error('Missing AVC decoder configuration.');
          const bytes = ArrayBuffer.isView(record) ? new Uint8Array(record.buffer,record.byteOffset,record.byteLength) : new Uint8Array(record);
          track = file.addTrack({type:'avc1',width,height,timescale:fps,
            avcDecoderConfigRecord:bytes.slice().buffer});
        }
        if (chunk.timestamp !== Math.round(written*1e6/fps)) throw new Error('Unexpected AVC frame timestamp.');
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        file.addSample(track,data,{duration:1,cts:written,dts:written,is_sync:chunk.type === 'key'});
        written++;
      } catch (error) { failure = error; }
    }
  });
  let index = 0;
  try {
    encoder.configure(config);
    for await (const png of generateFrames(options,settings)) {
      if (failure) throw failure;
      const bitmap = await createImageBitmap(png);
      try {
        options.signal?.throwIfAborted();
        const frame = new VideoFrame(bitmap,{timestamp:Math.round(index*1e6/fps),alpha:'discard'});
        try { encoder.encode(frame,{keyFrame:index % (2*fps) === 0}); }
        finally { frame.close(); }
      } finally { bitmap.close(); }
      index++;
      if (encoder.encodeQueueSize > 3) await encoder.flush();
    }
    await encoder.flush();
    if (failure) throw failure;
    options.signal?.throwIfAborted();
    if (written !== count) throw new Error(`Expected ${count} frames, encoded ${written}.`);
    const result = new Blob([file.getBuffer().buffer],{type:'video/mp4'});
    options.onProgress?.({event:'encoded',completed:written,total:count});
    options.signal?.throwIfAborted();
    return result;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}
