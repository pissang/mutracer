import {resolveNativePackage} from './native-package.mjs';
import {RenderError} from './errors.mjs';
import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {rawDescriptorUpdate, joinDescriptorParts} from '../../native/src/descriptor-transport.ts';

const require = createRequire(import.meta.url);
const manifest = require('../package.json');
const maxHeader = 1024 ** 2;
const maxPayload = 512 * 1024 ** 2;
const payloadLength = parts => parts.reduce((total, part) => total + part.byteLength, 0);

export class NativeError extends Error {
  constructor(message, code = 5) {
    super(message);
    this.code = code;
  }
}

class Reader {
  constructor(stream) {
    this.input = stream[Symbol.asyncIterator]();
    this.buffer = Buffer.alloc(0);
  }

  async next() {
    const event = await this.input.next();
    if (event.done) throw new NativeError('Native worker ended the stream.');
    this.buffer = event.value;
  }

  async line() {
    const parts = [];
    let length = 0;
    for (;;) {
      if (!this.buffer.length) await this.next();
      const index = this.buffer.indexOf(10);
      const cut = index < 0 ? this.buffer.length : index + 1;
      const chunk = this.buffer.subarray(0, cut);
      length += chunk.length;
      if (length > maxHeader) throw new NativeError('Worker header exceeds 1 MiB.');
      parts.push(chunk);
      this.buffer = this.buffer.subarray(cut);
      if (index >= 0) return Buffer.concat(parts, length);
    }
  }

  async exact(length) {
    const parts = [];
    let remaining = length;
    while (remaining > 0) {
      if (!this.buffer.length) await this.next();
      const cut = Math.min(remaining, this.buffer.length);
      parts.push(this.buffer.subarray(0, cut));
      this.buffer = this.buffer.subarray(cut);
      remaining -= cut;
    }
    return Buffer.concat(parts, length);
  }
}

export function binary() {
  if (process.env.MUTRACER_BIN) return process.env.MUTRACER_BIN;
  const name = process.platform === 'win32' ? 'mutracer.exe' : 'mutracer';
  // Unpacked source builds and the CLI container can use a binary on PATH.
  if (!manifest.optionalDependencies) return name;
  try {
    const directory = resolveNativePackage(manifest, process.platform, process.arch,
      process.platform === 'linux' && process.report.getReport().header.glibcVersionRuntime,
      packageName => {
        const path = require.resolve(packageName + '/package.json');
        return {directory:dirname(path), version:require(path).version};
      });
    return join(directory, 'bin', name);
  } catch (error) {
    throw new NativeError(error.message, 3);
  }
}

function spawnNative(args, stdio) {
  const env = process.platform === 'win32' && !process.env.WGPU_DX12_COMPILER
    ? {...process.env, WGPU_DX12_COMPILER:'dxc'} : process.env;
  return spawn(binary(), args, {stdio, env});
}

export class Worker {
  #next = 0;
  #warnings = new Set();
  #queue = Promise.resolve();
  // Raw clients do not have encoder snapshots, so keep their last input.
  #descriptor;
  #sceneRevision;
  #cameraOverride = false;
  #descriptorLimit;

  static async open(options) {
    const worker = new Worker(options);
    try {
      const {header} = await worker.request('hello', {protocol: 1});
      if (header.protocol !== 1 || !header.capabilities.includes('descriptor-v9') ||
          !header.capabilities.includes('image-decode')) {
        throw new NativeError('The native executable lacks a required protocol 1 capability.', 2);
      }
      const limit = header.maxDescriptorBytes;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 0xffffffff) {
        throw new NativeError('Missing or invalid maxDescriptorBytes. Install the matching native worker or rebuild MUTRACER_BIN.', 2);
      }
      worker.info = header;
      worker.#descriptorLimit = limit;
      return worker;
    } catch (error) {
      await worker.close();
      throw error;
    }
  }

  constructor({signal, quiet = false, launch = spawnNative} = {}) {
    signal?.throwIfAborted();
    this.quiet = quiet;
    this.child = launch(['serve', '--stdio'], ['pipe', 'pipe', quiet ? 'ignore' : 'inherit']);
    const abort = () => this.child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, {once:true});
    this.child.once('close', () => signal?.removeEventListener('abort',abort));
    this.reader = new Reader(this.child.stdout);
    this.status = new Promise(resolve => {
      this.child.once('error', error => {
        this.failure = new NativeError(`Could not start native executable: ${error.message}. Check MUTRACER_BIN and executable permissions.`, 3);
        resolve();
      });
      this.child.once('close', resolve);
    });
    // Surface failures through the outstanding request.
    this.child.stdin.on('error', () => {});
  }

  /** Publish an encoder update or a complete v9 descriptor from a raw client. */
  async scene(input, cameraRange) {
    let raw, rawBase;
    if (!input.parts) {
      raw = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
      if (raw.byteLength % 4) {
        await this.#sendDescriptor('descriptor-v9', raw);
        return;
      }
      const asWords = data => {
        const aligned = data.byteOffset % 4 === 0 ? data : Uint8Array.from(data);
        return new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
      };
      const [start, end] = cameraRange ?? [];
      const range = start > 0 && start % 4 === 0 && end - start === 128 && end <= raw.length
        ? [start / 4, end / 4] : undefined;
      rawBase = this.#descriptor;
      input = {
        ...rawDescriptorUpdate(rawBase && asWords(rawBase), asWords(raw), range),
        descriptor: raw, previous: rawBase && this.#sceneRevision, revision: {},
      };
    }

    const sameBase = this.#sceneRevision !== undefined && this.#sceneRevision === input.previous;
    if (sameBase && input.cameraOnly && this.info.capabilities.includes('descriptor-camera')) {
      await this.request('camera', {}, new Uint8Array(input.camera.buffer, input.camera.byteOffset, input.camera.byteLength));
      this.#cameraOverride = true;
      this.#descriptor = rawBase;
    } else if (this.info.capabilities.includes('descriptor-delta')) {
      // Include the complete camera when publishing edits after a camera override.
      const parts = sameBase && !input.full ? (this.#cameraOverride ? input.withCamera() : input.parts) : undefined;
      if (parts && payloadLength(parts) < input.descriptor.byteLength) {
        await this.#sendDescriptor('descriptor-delta', joinDescriptorParts(parts));
      } else {
        const full = input.fullParts();
        if (payloadLength(full) <= this.#descriptorLimit) await this.#sendDescriptor('descriptor-delta', full);
        else await this.#sendDescriptor('descriptor-v9', input.descriptor);
      }
    } else {
      await this.#sendDescriptor('descriptor-v9', input.descriptor);
    }
    this.#sceneRevision = input.revision;
    if (raw && !this.#cameraOverride) this.#descriptor = Buffer.from(raw);
  }

  #sendDescriptor(format,bytes) {
    const skipSceneHash = this.info.capabilities.includes('optional-scene-hash');
    return this.request('scene',{format,...(skipSceneHash && {skipSceneHash:true})},bytes);
  }

  request(type, fields, bytes) {
    if (type === 'scene' || type === 'camera') {
      this.#descriptor = undefined;
      this.#sceneRevision = undefined;
      this.#cameraOverride = false;
    }
    const result = this.#queue.then(() => this.#send(type, fields, bytes));
    this.#queue = result.catch(() => {});
    return result;
  }

  async #send(type, fields, bytes) {
    const id = ++this.#next;
    const header = {type, id, ...fields};
    const parts = bytes ? (Array.isArray(bytes) ? bytes : [bytes]) : [];
    if (bytes) {
      const length = payloadLength(parts);
      const descriptor = type === 'scene' && ['descriptor-v9','descriptor-delta'].includes(header.format);
      const limit = descriptor ? this.#descriptorLimit : maxPayload;
      if (length > limit) {
        throw new NativeError(`Request payload (${length} bytes) exceeds worker limit (${limit} bytes).`, 4);
      }
      header.bytes = length;
    }
    const line = Buffer.from(JSON.stringify(header) + '\n');
    if (line.length > maxHeader) throw new NativeError('Request header exceeds 1 MiB.', 4);
    const write = chunk => new Promise((resolve, reject) => {
      this.child.stdin.write(chunk, error => error ? reject(error) : resolve());
    });
    try {
      await write(line);
      if (bytes) {
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32LE(header.bytes);
        await write(prefix);
        for (const part of parts) await write(part);
      }
      for (;;) {
        const response = JSON.parse((await this.reader.line()).toString());
        if (response.id !== id) throw new NativeError('Worker response ID differs from the request.');
        if (response.type === 'progress') {
          for (const record of [response.device, response.traversal]) if (record) this.onReport?.(record);
          if (response.warning && typeof response.warning === 'object') {
            const key = JSON.stringify(response.warning);
            if (!this.#warnings.has(key)) {
              this.#warnings.add(key);
              this.onWarning?.(response.warning);
              const location = response.warning.pointer ? `${response.warning.pointer}: ` : '';
              if (!this.quiet) console.error(`Warning ${location}${response.warning.message} ${response.warning.hint}`.trim());
            }
          } else if (response.warning && !this.#warnings.has(response.warning)) {
            this.#warnings.add(response.warning);
            this.onWarning?.({message:response.warning});
            if (!this.quiet) console.error(`Warning: ${response.warning}`);
          }
          continue;
        }
        if (response.type === 'error') {
          throw Object.assign(new NativeError([response.pointer, response.message, response.hint].filter(Boolean).join(' '), response.code),
            {pointer:response.pointer, hint:response.hint});
        }
        if (response.bytes === undefined) return {header: response};
        const length = (await this.reader.exact(4)).readUInt32LE();
        if (length !== response.bytes || length > maxPayload) throw new NativeError('Invalid native payload length.');
        return {header: response, bytes: await this.reader.exact(length)};
      }
    } catch (error) {
      if (this.failure) throw this.failure;
      if (error instanceof NativeError || error instanceof RenderError) throw error;
      throw new NativeError(error.message);
    }
  }

  /** Submit one input at a time and yield finished frames in display order. */
  async *temporalFrames(inputs, settings, submitted, {prefetch = false} = {}) {
    if (!this.info.capabilities.includes('temporal-offline')) throw new NativeError('Update the native CLI for offline temporal rendering.', 2);
    const unpack = function* ({header, bytes}) {
      if (header.type === 'frame' && settings?.denoise === 'oidn3Temporal') {
        yield {frame:header.frame, timing:header.timing, bytes};
        return;
      }
      if (header.type !== 'frames') throw new NativeError('Expected a temporal frame batch.');
      for (const item of header.frames) yield {frame:item.frame, actualExposure:item.actualExposure, timing:item.timing, bytes:bytes.subarray(item.offset, item.offset + item.bytes)};
    };
    const iterator = inputs[Symbol.asyncIterator]?.() ?? inputs[Symbol.iterator]();
    let next = await iterator.next();
    let ahead;
    try {
      while (!next.done) {
        const {frame,t,scene,descriptor,camera,cut,tiles} = next.value;
        const sceneStarted = performance.now();
        if (scene || descriptor) await this.scene(scene ?? descriptor, camera);
        if (cut) await this.request('cut', {});
        const sceneTransferMs = performance.now() - sceneStarted;
        const renderStarted = performance.now();
        const rendering = this.request('render', {frame,t,settings}, tiles);
        if (prefetch) {
          // Scene authoring and source hashing can run while the native worker renders.
          ahead = Promise.resolve().then(() => iterator.next());
          ahead.catch(() => {});
        }
        const result = await rendering;
        if (result.header.plan) this.onPlan?.(result.header.plan);
        await submitted?.(frame, result.header, {sceneTransferMs,requestMs:performance.now()-renderStarted});
        yield* unpack(result);
        next = await (ahead ?? iterator.next());
        ahead = undefined;
      }
    } finally {
      if (ahead) await ahead.catch(() => {});
      await iterator.return?.();
    }
    for (;;) {
      const result = await this.request('flush', {});
      yield* unpack(result);
      if (result.header.done) return;
    }
  }

  async close() {
    this.child.stdin.end();
    let timeout;
    await Promise.race([this.status, new Promise(resolve => {
      timeout = setTimeout(() => {
        this.child.kill('SIGKILL');
        resolve();
      }, 2000);
      timeout.unref();
    })]);
    clearTimeout(timeout);
  }
}

/**
 * @param {string[]} args
 * @param {{signal?:AbortSignal, quiet?:boolean, expectedFrames?:number}} [options]
 */
export async function nativeCommand(args, {signal,quiet = false,expectedFrames} = {}) {
  signal?.throwIfAborted();
  const child = spawnNative(args, ['ignore', quiet ? 'pipe' : 'inherit', quiet ? 'pipe' : 'inherit']);
  let diagnostic = '';
  let encoded;
  if (quiet) {
    createInterface({input:child.stdout}).on('line', line => {
      try {
        const record = JSON.parse(line);
        if (record.event === 'encoded') encoded = record.frames;
      } catch { diagnostic = (diagnostic + line).slice(-4096); }
    });
  }
  child.stderr?.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4096); });
  const abort = () => child.kill('SIGKILL');
  signal?.addEventListener('abort',abort,{once:true});
  try {
    const [status] = await once(child, 'close');
    signal?.throwIfAborted();
    if (status !== 0) throw new NativeError(`Native command stopped with status ${status}. ${diagnostic}`.trim(),status ?? 5);
    if (expectedFrames !== undefined && encoded !== expectedFrames) {
      throw new RenderError(new Error(`Expected ${expectedFrames} encoded frames, received ${encoded ?? 0}.`),
        '/output','Check the MP4 encoder. On Linux install ffmpeg or use the CLI to retain PNG frames.');
    }
  } finally {
    signal?.removeEventListener('abort',abort);
  }
}
