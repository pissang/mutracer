import {doctor} from './doctor.mjs';
import {demo, guide, help, init} from './start.mjs';
import {modelShot} from './model.mjs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {Report} from './report.mjs';
import {NativeError} from './worker.mjs';
import {remoteRender} from './remote.mjs';
import {runJob} from './job.mjs';

const report = Object.assign(new Report(record => process.stdout.write(JSON.stringify(record) + '\n')), {
  warn: warning => console.error(`Warning ${warning.pointer}: ${warning.message} ${warning.hint}`.trim()),
  scan(first,last) { process.env.MUTRACER_TEMPORAL_SCAN_FRAMES = `${first}-${last}`; },
});

function args() {
  const {values, positionals} = parseArgs({
    allowPositionals: true,
    options: {
      pod: {type:'string'}, 'max-minutes': {type:'string'}, remote: {type:'string'}, gpu: {type:'string'}, include: {type:'string',multiple:true},
      json: {type:'boolean'}, motion: {type:'string'}, duration: {type:'string'},
      preset: {type:'string'}, output: {type: 'string', short: 'o'}, help: {type: 'boolean', short: 'h'},
      size: {type: 'string'}, spp: {type: 'string'}, upscale: {type:'string'}, 'warmup-frames': {type:'string'}, fps: {type: 'string'}, frames: {type: 'string'},
      t: {type: 'string'}, set: {type: 'string', multiple: true}, seed: {type: 'string'}, denoise: {type: 'string'}, tracer: {type: 'string'},
      bounces: {type: 'string'}, format: {type: 'string'}, 'png-compression': {type:'string'}, 'sample-sequence': {type: 'string'},
      'cache-dir': {type:'string'}, 'refresh-cache': {type:'boolean'},
      'keep-frames': {type: 'string'}, 'contact-sheet': {type: 'string'},
      'seed-value': {type: 'string'}, 'sample-stride': {type: 'string'},
      'reflection-motion': {type: 'string'}, 'history-radius': {type: 'string'},
      'post-radius': {type: 'string'}, 'stabilization-radius': {type:'string'}, 'timing-only': {type: 'boolean'},
      'context': {type: 'string'}, 'sample-budget': {type: 'string'}, region: {type: 'string'},
      'artifact-scan': {type: 'boolean'},
      'sample-floor': {type: 'string'}, 'save-geometry': {type: 'boolean'},
      'supplement-goal': {type: 'string'}, 'supplement-cap': {type: 'string'},
      'supplement-map': {type: 'string'}, 'supplement-mode': {type: 'string'},
      'supplement-dispatch': {type: 'string'}, 'supplement-radius': {type: 'string'},
      'supplement-region': {type: 'string'}, 'supplement-hold': {type: 'string'},
      'supplement-estimate': {type: 'string'}, 'supplement-feather': {type: 'string'},
    },
  });
  if (values.help) return {};
  let [command, file] = positionals;
  if (['doctor','guide','init'].includes(command)) {
    const allowed = command === 'doctor' ? 'json' : undefined;
    if (positionals.length > (command === 'doctor' ? 1 : 2) ||
        Object.keys(values).some(key => key !== allowed)) throw Error(help);
    return {command,file,values};
  }
  if (values.json) throw Error(help);
  if (command === 'demo') {
    if (file !== undefined || !/\.(png|mp4)$/i.test(values.output)) throw Error('Use demo -o demo.png or demo --preset draft -o demo.mp4.');
    file = demo;
    command = /\.mp4$/i.test(values.output) ? 'render' : 'still';
    if (command === 'render') values.preset ??= 'draft';
  } else if (positionals.length !== 2 || !['validate','still','preview','render','capture'].includes(command)) {
    throw Error(help);
  }
  if (values['cache-dir'] !== undefined && (!values['cache-dir'] || !['still','render','preview'].includes(command)
      || values['keep-frames'] !== undefined)) throw Error('Use --cache-dir DIR with still, render or preview without --keep-frames.');
  if (values['refresh-cache'] && !values['cache-dir']) throw Error('Use --refresh-cache with --cache-dir DIR.');
  if (command !== 'validate' && !values.output) throw new Error('Specify -o FILE.');
  return {command, file: resolve(file), values};
}

async function main() {
  const {command,file,values} = args();
  if (!command) return console.log(help);
  if (command === 'doctor') return doctor(values.json);
  if (command === 'guide') return guide(file);
  if (command === 'init') return init(file);
  if (values.remote !== undefined) return remoteRender(command,file,values,report);
  if (values.pod !== undefined || values['max-minutes'] !== undefined) throw Error('Use --remote runpod.');
  if (values.include || values.gpu !== undefined) throw Error('Use --gpu and --include with --remote.');
  const url = pathToFileURL(file);
  if (['still','preview','render'].includes(command)) report.start(command,file,resolve(values.output));
  // Keep authored diagnostics away from the CLI's JSON lines.
  console.log = console.error.bind(console);
  console.info = console.log;
  const model = /\.gl(?:b|tf)$/i.test(file);
  if (!model && (values.motion !== undefined || values.duration !== undefined)) {
    throw Error('Use --motion and --duration with a GLB or glTF model.');
  }
  if (model && ['render','validate'].includes(command)) values.preset ??= 'draft';
  const module = model ? modelShot(url,values) : await import(url.href);
  if (values['artifact-scan']) {
    process.env.MUTRACER_TEMPORAL_SCAN = resolve(values.output);
  }
  await runJob({command,file,url,values,module,report});
}

main().then(() => report.finish(), error => {
  console.error(error.message);
  process.exitCode = error instanceof NativeError ? error.code : 2;
  report.finish({code:process.exitCode, message:error.message});
});
