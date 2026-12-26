import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {Report} from './report.mjs';
import {NativeError} from './worker.mjs';
import {runJob} from './job.mjs';

const report = new Report(record => process.stdout.write(JSON.stringify(record) + '\n'));

report.warn = warning => console.error(`Warning ${warning.pointer}: ${warning.message} ${warning.hint}`.trim());
report.scan = (first,last) => { process.env.MUTRACER_TEMPORAL_SCAN_FRAMES = `${first}-${last}`; };

function args() {
  const {values, positionals} = parseArgs({
    allowPositionals: true,
    options: {
      preset: {type:'string'}, output: {type: 'string', short: 'o'}, help: {type: 'boolean', short: 'h'},
      size: {type: 'string'}, spp: {type: 'string'}, upscale: {type:'string'}, 'warmup-frames': {type:'string'}, fps: {type: 'string'}, frames: {type: 'string'},
      t: {type: 'string'}, set: {type: 'string', multiple: true}, seed: {type: 'string'}, denoise: {type: 'string'}, tracer: {type: 'string'},
      bounces: {type: 'string'}, format: {type: 'string'}, 'png-compression': {type:'string'}, 'sample-sequence': {type: 'string'},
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
  const [command, file] = positionals;
  if (positionals.length !== 2 || !['validate','still','preview','render','capture'].includes(command)) {
    throw new Error('Usage: mutracer-node validate|still|preview|render|capture SHOT.mjs [-o FILE]');
  }
  if (command !== 'validate' && !values.output) throw new Error('Specify -o FILE.');
  return {command, file: resolve(file), values};
}

async function main() {
  const {command,file,values} = args();
  if (!command) {
    console.log('Usage: mutracer-node validate|still|preview|render|capture SHOT.mjs [-o FILE] [--preset NAME] [--size WxH] [--spp N] [--frames N|A-B] [--set NAME=VALUE]\n' +
      'Use --preset draft|fast|balanced|high|final with validate or render.\n' +
      'Frame indices are zero-based. Ranges are inclusive. By default, use the whole shot.\n' +
      'render and preview accept --png-compression fast|balanced|high|none.\n' +
      'capture --region x,y,width,height selects a top-left rectangle within --size.');
    return;
  }
  const url = pathToFileURL(file);
  if (['still','preview','render'].includes(command)) report.start(command,file,resolve(values.output));
  // Keep authored diagnostics away from the CLI's JSON lines.
  console.log = console.error.bind(console);
  console.info = console.log;
  const module = await import(url.href);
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
