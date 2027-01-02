import {spawn} from 'node:child_process';
import {archiveJob} from './archive.mjs';
import {notebook,runColab} from './colab.mjs';
import {runPod,podOptions} from './runpod.mjs';
import {constants} from 'node:fs';
import {copyFile, lstat, mkdir, mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, extname, isAbsolute, join, resolve} from 'node:path';
import {NativeError} from './worker.mjs';

const outputs = {still:'png',render:'mp4'};
const gpuNames = ['L4','T4','A100','H100'];
const transport = new Set(['output','remote','gpu','include','pod','max-minutes']);
const unsupported = ['keep-frames','contact-sheet','cache-dir','refresh-cache','timing-only','format',
  'artifact-scan','save-geometry','supplement-map'];

function plan(command,file,values) {
  const {remote,include = [],output} = values;
  const pod = remote === 'runpod' ? podOptions(values) : undefined;
  if (!pod && (values.pod !== undefined || values['max-minutes'] !== undefined)) {
    throw Error('Use --pod and --max-minutes only with RunPod.');
  }
  const gpu = pod?.gpu ?? (values.gpu ?? 'L4').toUpperCase();
  if (!['colab','notebook','runpod'].includes(remote) || !Object.hasOwn(outputs,command)) {
    throw Error('Use --remote colab, notebook or runpod with still or render.');
  }
  if (!pod && !gpuNames.includes(gpu)) throw Error('Choose --gpu ' + gpuNames.join('|') + '.');
  const suffix = remote === 'notebook' ? 'ipynb' : outputs[command];
  if (extname(output).toLowerCase() !== '.'+suffix) throw Error('Output must end in .'+suffix);
  const args = [];
  for (const [key,value] of Object.entries(values)) {
    if (transport.has(key)) continue;
    if (unsupported.includes(key)) throw Error('--'+key+' is unavailable for remote jobs.');
    for (const item of [].concat(value)) args.push(item === true ? '--'+key : '--'+key+'='+item);
  }
  const entry = basename(file);
  const paths = new Set([entry,...include]);
  for (const path of paths) {
    if (isAbsolute(path) || path.includes('\\') || path.split('/').some(
      part => !part || part.startsWith('.') || part === 'node_modules')) {
      throw Error('Specify visible paths inside the scene directory: '+path);
    }
  }
  return {job:{command,entry:'scene/'+entry,args,gpu},paths,pod};
}

function execute(program,args,options = {}) {
  return new Promise((accept,reject) => {
    const env = {...(options.env ?? process.env)};
    delete env.RUNPOD_API_KEY;
    const child = spawn(program,args,{stdio:['inherit',2,2],...options,env});
    child.once('error',error => reject(new NativeError(
      program === 'colab' && error.code === 'ENOENT' ? 'Install google-colab-cli and put colab on PATH.' : error.message,3)));
    child.once('close',(code,signal) => code === 0 ? accept()
      : reject(new NativeError(program+' '+args[0]+' failed ('+(signal ?? code)+').',3)));
  });
}

async function collect(dir,job,output,call,report) {
  const log = join(dir,'events.jsonl');
  await call('events.jsonl',log);
  const events = (await readFile(log,'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const summary = events.pop();
  if (summary?.event !== 'summary' || !summary.ok || summary.command !== job.command) {
    throw new NativeError('Remote runtime did not return a successful render summary.');
  }
  const name = 'result.'+outputs[job.command];
  const result = join(dir,name);
  await call(name,result);
  if (!(await stat(result)).size) throw new NativeError('Empty remote output.',3);
  await copyFile(result,output,constants.COPYFILE_EXCL);
  report.frames(summary.frames.total);
  for (const event of events) {
    if (event.event === 'start' || event.event === 'progress') continue;
    if (event.event === 'frame') {
      if (job.command === 'still') event.path = output;
      else delete event.path;
    }
    report.emit(event);
  }
}

export async function remoteRender(command,file,values,report,run = execute,request = fetch) {
  const {job,paths,pod} = plan(command,file,values);
  const output = resolve(values.output);
  try {
    await lstat(output);
    throw Error('Choose a new output path: '+output);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!(await lstat(file)).isFile()) throw Error('Expected a scene file.');
  await mkdir(dirname(output),{recursive:true});

  const dir = await mkdtemp(join(tmpdir(),'mutracer-remote-'));
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT',cancel);
  process.on('SIGTERM',cancel);
  try {
    const {signal} = controller;
    const runner = await readFile(new URL('../src/runner.py',import.meta.url),'utf8');
    const pack = cached => archiveJob(dir,file,job,paths,(cmd,args,opts) =>
      execute(cmd,args,{...opts,signal}),cached);
    const context = {dir,job,runner,run,signal,collect:download => collect(dir,job,output,download,report)};
    if (values.remote === 'notebook') return await notebook(await pack(),job,output,values,runner,outputs[command]);
    report.start(command,file,output);
    if (pod) return await runPod(context,pod,pack,request);
    await runColab({...context,archive:await pack()});
  } finally {
    process.off('SIGINT',cancel);
    process.off('SIGTERM',cancel);
    await rm(dir,{recursive:true,force:true});
  }
}
