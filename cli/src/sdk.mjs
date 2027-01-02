import {link, lstat, mkdtemp, rename, rm, stat} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {runJob} from './job.mjs';
import {defaultPreset} from './options.mjs';
import {RenderError} from './errors.mjs';

export {Worker, NativeError, binary, nativeCommand} from './worker.mjs';

export {RenderError};

function validate(input,command) {
  if (!input?.scene?.isScene || !(input.camera?.isPerspectiveCamera || input.camera?.isOrthographicCamera)) {
    throw new Error('Pass a Three.js Scene and a PerspectiveCamera or OrthographicCamera.');
  }
  if (command !== 'still' && !(input.duration > 0)) throw new Error('Supply a positive video duration in seconds.');
  if (input.frames !== undefined && (!Array.isArray(input.frames) || input.frames.length !== 2 ||
      !input.frames.every(Number.isInteger))) throw new Error('Supply frames as [first,last].');
  if (command !== 'validate' && (typeof input.output !== 'string' ||
    !input.output.toLowerCase().endsWith(command === 'still' ? '.png' : '.mp4'))) {
    throw new RenderError(new Error('Invalid output path.'),'/output','Choose a .png image or .mp4 video.');
  }
}

async function destination(output, overwrite) {
  if (!overwrite) {
    try {
      await lstat(output);
      throw new RenderError(new Error('Output already exists.'),'/output','Choose a new path or set overwrite to true.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return mkdtemp(resolve(dirname(output),'.mutracer-'));
}

function observer(onProgress) {
  const result = {warnings:[],submitted:0,contextFrames:0,completed:0,encoded:0,retries:0};
  function emit(record) {
    switch (record.event) {
      case 'validated': case 'plan': Object.assign(result,record); delete result.event; break;
      case 'device': result.device = record.adapter; result.hardwareRayQuery = record.hardwareRayQuery; break;
      case 'traversal': result.traversal = record.traversal; result.reason = record.reason; break;
      case 'temporal': result.window = record.temporal; result.gpuBytes = record.gpuBytes; result.latency = record.latency; break;
      case 'submitted': result.submitted++; if (record.context) result.contextFrames++; break;
      case 'warning': result.warnings.push(record); break;
      case 'retry': result.retries++; break;
      case 'frame': result.completed++; break;
      case 'encoded': result.encoded = result.completed; break;
    }
    if (onProgress) {
      // Intermediate files belong to the task. Never expose a path that disappears on return.
      const {path, ...event} = record;
      try { onProgress(structuredClone({...event,completed:result.completed,total:result.frames})); }
      catch (error) { throw new RenderError(error,'/onProgress','Check the progress callback.'); }
    }
  }
  return {emit,result};
}

async function execute(command,input) {
  const start = performance.now();
  const {signal} = input ?? {};
  let directory;
  try {
    signal?.throwIfAborted();
    validate(input,command);
    const {scene,camera,frame,output,overwrite,frames,time,onProgress,strict,onFrame,...settings} = input;
    const still = command === 'still';
    if (still) {
      delete settings.preset;
      delete settings.temporal;
      delete settings.upscale;
      settings.denoise = 'oidn';
    } else {
      settings.preset ??= defaultPreset;
      delete settings.denoise;
    }
    const module = {
      output:settings,
      setup:()=>({scene,camera}),
      async frame(context) {
        try { await frame?.(context); }
        catch (error) { throw new RenderError(error,`/frame/${context.frame}`,'Set an absolute pose at the requested time.'); }
      },
    };
    const report = observer(onProgress);
    const path = command === 'validate' ? undefined : resolve(output);
    if (path) directory = await destination(path,overwrite);
    const temporary = directory && resolve(directory,still ? 'image.png' : 'video.mp4');
    const values = {output:temporary,t:time,frames:still ? undefined : frames?.join('-')};
    const consume = onFrame && (async frame => {
      try { await onFrame(frame); }
      catch (error) { throw new RenderError(error,'/onFrame','Check the PNG consumer.'); }
    });
    await runJob({command,module,values,report,signal,quiet:true,strict,onFrame:consume});
    signal?.throwIfAborted();
    if (path) {
      if (!still) {
        const info = await stat(temporary).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          throw new RenderError(new Error('MP4 encoder unavailable.'),'/output','Install ffmpeg on Linux or use the CLI to retain PNG frames.');
        });
        if (!info.size) throw new Error('Empty MP4.');
        report.emit({event:'encoded'});
      }
      signal?.throwIfAborted();
      if (overwrite) await rename(temporary,path);
      else await link(temporary,path);
    }
    return {...report.result,path,elapsedMs:performance.now()-start};
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof RenderError) throw error;
    throw new RenderError(error,'/animation',error?.code === 5 ? 'Check GPU availability and memory.' :
      'Check the shot, output directory and native installation.');
  } finally {
    if (directory) await rm(directory,{recursive:true,force:true});
  }
}

export const renderVideo = input => execute('render',input);
export const renderImage = input => execute('still',input);
export const validateVideo = input => execute('validate',input);
