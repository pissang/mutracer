import {execFile} from 'node:child_process';
import {mkdtemp, rm, statfs} from 'node:fs/promises';
import {tmpdir, totalmem} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {createRequire} from 'node:module';
import {binary, nativeCommand} from './worker.mjs';
import {runJob} from './job.mjs';
import * as sample from '../examples/assembly.mjs';

const exec = promisify(execFile);
const pkg = createRequire(import.meta.url)('../package.json');
const gib = bytes => (bytes / 2 ** 30).toFixed(1) + ' GiB';

async function memory(adapter) {
  if (adapter.api === 'Metal' && process.arch === 'arm64') {
    return {status:'unknown', unifiedBytes:totalmem(), detail:`${gib(totalmem())} unified system memory. GPU budget unavailable.`};
  }
  if (adapter.vendor === '0x10de') {
    const {stdout} = await exec('nvidia-smi', ['--query-gpu=name,memory.total,memory.free','--format=csv,noheader,nounits'], {timeout:5000});
    const rows = stdout.trim().split(/\r?\n/).filter(line => line.startsWith(adapter.name + ','));
    if (rows.length === 1) {
      const [total,free] = rows[0].slice(adapter.name.length + 1).split(',').map(n => Number(n) * 2 ** 20);
      if (total > 0 && free >= 0) return {status:'ok', totalBytes:total, freeBytes:free,
        detail:gib(free) + ' free of ' + gib(total)};
    }
  }
  return {status:'unknown',detail:'No unique GPU memory reading.'};
}

export async function doctor(json) {
  const checks = {};
  let exitCode = 0;
  function fail(key, code, error, hint) {
    exitCode ||= code;
    checks[key] = {status:'error',detail:error.message,hint};
  }
  const target = process.platform + '-' + process.arch;
  if (Number(process.versions.node.split('.')[0]) < 22) fail('node',2,Error(process.version),'Install Node 22 or newer.');
  else checks.node = {status:'ok', version:process.version, target, detail:process.version + ' ' + target};
  try {
    const path = binary();
    const {stdout} = await exec(path,['--version'],{timeout:5000});
    if (stdout.trim() !== 'mutracer ' + pkg.version) throw Error(`Expected mutracer ${pkg.version}, got ${stdout.trim()}`);
    checks.native = {status:'ok',path,version:pkg.version,detail:`${stdout.trim()} (${process.env.MUTRACER_BIN ? 'MUTRACER_BIN override' : target}) ${path}`};
  } catch (error) {
    fail('native',3,error,'Install matching optional dependencies or correct MUTRACER_BIN.');
  }
  try {
    const fs = await statfs('.');
    const bytes = fs.bavail * fs.bsize;
    if (!bytes) throw Error('No available disk space.');
    checks.disk = {status:'ok',detail:gib(bytes) + ' available in ' + process.cwd(),bytes};
  } catch (error) {
    fail('disk',3,error,'Use a writable directory with space for PNG frames.');
  }
  for (const key of ['weights','gpu','hardwareRayQuery','vram','video']) {
    checks[key] = {status:'unknown',detail:'Requires a working native executable.'};
  }
  if (checks.native.status === 'ok') await probe(checks,fail);
  const result = {exitCode,checks};
  if (json) console.log(JSON.stringify(result));
  else {
    for (const [key,check] of Object.entries(checks)) {
      console.log(`[${check.status}] ${key}: ${check.detail}` + (check.hint ? ' ' + check.hint : ''));
    }
    console.log('Exit code ' + exitCode);
  }
  process.exitCode = exitCode;
}

async function probe(checks,fail) {
  const records = new Map();
  const run = (command,values) => runJob({command,values:{size:'128x72',...values},
    module:sample, url:import.meta.url, quiet:true, signal:AbortSignal.timeout(60000),
    report:{emit:record => records.set(record.event,record)}});
  const repair = 'Reinstall the platform package or set MUTRACER_OIDN_WEIGHTS to a directory with rt_hdr_calb_cnrm_large.tza, rt_alb_large.tza and rt_nrm_large.tza.';
  try {
    await run('validate',{preset:'balanced'});
    const weights = records.get('validated').denoiserWeights;
    checks.weights = weights?.length === 3 ? {status:'ok',detail:'Three cleanAuxLarge weights readable.'}
      : {status:'warning',detail:'Balanced uses standard weights.',hint:repair};
  } catch (error) {
    fail('weights',3,error,repair);
  }
  let directory;
  try {
    directory = await mkdtemp(join(tmpdir(),'mutracer-doctor-'));
  } catch (error) {
    fail('temporaryStorage',3,error,'Choose a writable system temporary directory.');
    for (const key of ['gpu','hardwareRayQuery','vram','video']) checks[key].detail = 'Temporary storage unavailable.';
    return;
  }
  try {
    await run('still',{spp:'1',output:join(directory,'frame_000000.png')});
    const device = records.get('device');
    const adapter = device?.adapter;
    const traversal = records.get('traversal')?.traversal;
    checks.gpu = {status:'ok',adapter,detail:adapter ? adapter.name + ' (' + adapter.api + ')' : 'Rendered PNG. Adapter unknown.'};
    checks.hardwareRayQuery = {status:device?.hardwareRayQuery === undefined ? 'unknown' :
      device.hardwareRayQuery && traversal === 'hardware' ? 'ok' : 'warning',
      available:device?.hardwareRayQuery, traversal,
      detail:`Available: ${device?.hardwareRayQuery ?? 'unknown'}, traversal: ${traversal ?? 'unknown'}`};
    if (checks.hardwareRayQuery.status !== 'ok') {
      checks.hardwareRayQuery.hint = 'Check the GPU driver and the traversal event. Try --tracer software for stills.';
    }
    checks.vram = await memory(adapter ?? {}).catch(error => ({status:'unknown',detail:error.message}));
    if (checks.vram.status === 'unknown') checks.vram.hint = 'Check OS GPU monitoring. Reduce --size if memory is limited.';
    await nativeCommand(['encode',directory,'--fps','24','-o',join(directory,'test.mp4')],
      {quiet:true,expectedFrames:1,signal:AbortSignal.timeout(30000)});
    checks.video = {status:'ok',detail:'Encoded one MP4 frame.'};
  } catch (error) {
    if (checks.gpu.status === 'ok') {
      fail('video',3,error,process.platform === 'linux' ? 'Install ffmpeg on PATH.' : 'Check the system H.264 encoder.');
    } else {
      fail('gpu',5,error,'Check GPU drivers and temporary storage. Try demo --tracer software -o test.png.');
      for (const key of ['hardwareRayQuery','vram','video']) checks[key].detail = 'PNG probe failed.';
    }
  } finally {
    try { await rm(directory,{recursive:true,force:true}); }
    catch (error) { fail('temporaryStorage',3,error,`Check permissions and remove ${directory}.`); }
  }
}
