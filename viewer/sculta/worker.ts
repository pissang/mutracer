import {createModeler, type Job} from './mesh';

let model: ReturnType<typeof createModeler>;
self.onmessage = ({data}: MessageEvent<{module?: WebAssembly.Module, job: Job}>) => {
  try {
    if (data.module) model = createModeler(data.module);
    const mesh = model(data.job);
    self.postMessage(mesh, {transfer: [mesh.parts[0].p.buffer]});
  } catch (error) {
    self.postMessage({error: String(error).slice(0, 1024)});
  }
};
