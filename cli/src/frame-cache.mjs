import {createHash} from 'node:crypto';
import {hostname, release} from 'node:os';
import {access, constants, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import {delimiter, resolve} from 'node:path';
import {binary} from './worker.mjs';

export const digest = data => createHash('sha256').update(data).digest('hex');
export const hashJson = object => digest(JSON.stringify(object));

export async function atomic(file, data) {
  const temporary = `${file}.${process.pid}.tmp`;
  try { await writeFile(temporary,data); await rename(temporary,file); }
  finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

// A locally rebuilt worker can have the same git revision. Include its bytes
// and native overrides in addition to the build and denoiser IDs from check.
export async function runtimeIdentity() {
  const name = binary();
  const paths = !name.includes('/') && !name.includes('\\')
    ? (process.env.PATH ?? '').split(delimiter).map(dir => resolve(dir,name)) : [name];
  const env = Object.entries(process.env).filter(([k]) => /^(MUTRACER_|WGPU_|OIDN_|CUDA_|NVIDIA_)/.test(k)).sort();
  const library = process.env.MUTRACER_OIDN_LIBRARY;
  const oidn = library && digest(await readFile(library));
  for (const path of paths) {
    try {
      await access(path,constants.X_OK);
      return hashJson([hostname(), release(), process.arch, env, oidn, digest(await readFile(path))]);
    } catch (error) {
      if (!['ENOENT','EACCES','ENOTDIR'].includes(error.code)) throw error;
    }
  }
  throw Error('Cannot identify the render worker for --cache-dir.');
}

export const framePath = (directory, index) => resolve(directory,`frame_${String(index).padStart(6,'0')}.png`);

export async function readFrame(path, identify, strictIndex) {
  try {
    const record = JSON.parse(await readFile(path+'.json','utf8'));
    if (typeof record?.source !== 'string' || typeof record.png !== 'string') return;
    const bytes = await readFile(path);
    if (record.source !== identify()) {
      if (strictIndex !== undefined) throw Error(`Frame ${strictIndex} changed. Use a new frame directory.`);
      return;
    }
    if (digest(bytes) === record.png) return bytes;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
}

export async function writeFrame(path, source, bytes) {
  await atomic(path,bytes);
  await atomic(path+'.json',JSON.stringify({source,png:digest(bytes)}));
}

// Temporal output depends on the complete ordered input, including frames
// outside the requested range. Never splice cached PNGs into a new history.
export function sequenceCache(directory, key, begin, end, first, last, stride) {
  const receipt = resolve(directory,'sequence.sha256');
  const inputs = [], outputs = [];
  const checksum = () => hashJson([key,begin,end,inputs,outputs]);
  return {
    async verify(frame) {
      let expected;
      try { expected = (await readFile(receipt,'utf8')).trim(); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      if (!/^[a-f0-9]{64} [a-f0-9]{64}$/.test(expected)) return;
      const [images,sequence] = expected.split(' ');
      try {
        for (let i=first; i<=last; i+=stride) {
          try { outputs.push(digest(await readFile(framePath(directory,i)))); }
          catch (error) { if (error.code === 'ENOENT') return; throw error; }
        }
        // Reject damaged output before replaying any scene. The combined
        // checksum still binds the ordered images to the ordered inputs.
        if (hashJson(outputs) !== images) return;
        for (let i=begin; i<=end; i+=stride) inputs.push((await frame(i)).source);
        return checksum() === sequence;
      } finally {
        inputs.length = outputs.length = 0;
      }
    },
    async start() { await unlink(receipt).catch(error => { if (error.code !== 'ENOENT') throw error; }); },
    input(source) { inputs.push(source); },
    output(bytes) { outputs.push(digest(bytes)); },
    async complete() {
      // A GPU retry may have replayed an overlapping context.
      if (inputs.length !== Math.floor((end-begin)/stride)+1 || outputs.length !== Math.floor((last-first)/stride)+1) return;
      await atomic(receipt,hashJson(outputs)+' '+checksum());
    },
  };
}
