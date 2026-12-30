import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {isIPv4} from 'node:net';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {NativeError} from './worker.mjs';

const models = new Map([
  ['4090','NVIDIA GeForce RTX 4090'],['5090','NVIDIA GeForce RTX 5090'],
  ['A6000','NVIDIA RTX A6000'],['L4','NVIDIA L4'],
]);
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id);
const cache = '/workspace/.mutracer-assets-v1';

export function podOptions(values) {
  const id = values.pod;
  if (id !== undefined && !validId(id)) throw Error('Invalid --pod ID.');
  if (id && values['max-minutes'] !== undefined) throw Error('--max-minutes applies only to new Pods.');
  const minutes = Number(values['max-minutes'] ?? 120);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440) {
    throw Error('Choose --max-minutes 1 to 1440.');
  }
  const gpu = values.gpu?.toUpperCase() ?? (id ? '' : '4090');
  if ((gpu || values.gpu !== undefined) && !models.has(gpu)) {
    throw Error('Choose --gpu '+Array.from(models.keys()).join('|')+' for RunPod.');
  }
  return {id,minutes,gpu};
}

function client(request,key) {
  return async (method,id,body) => {
    const url = 'https://api.runpod.io/v2/pods'+(id ? '/'+id : '');
    const response = await request(url,{method,redirect:'error',signal:AbortSignal.timeout(60000),
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body)});
    if (response.status === 403) {
      const scope = method === 'GET' ? 'pods:read' : 'pods:write';
      throw new NativeError('RunPod HTTP 403. Check API key access for '+scope+'.',3);
    }
    if (!response.ok) {
      throw new NativeError('RunPod '+method+' returned HTTP '+response.status+'. Check access, balance and GPU availability.',3);
    }
    if (method === 'GET' && !id) {
      await response.body?.cancel();
      return;
    }
    if (method !== 'DELETE') return response.json();
  };
}

async function provision(api,name,options,dir,run,signal) {
  const key = join(dir,'identity');
  await run('ssh-keygen',['-q','-t','ed25519','-N','','-C',name,'-f',key],{signal});
  const publicKey = (await readFile(key+'.pub','utf8')).trim();
  const stopAt = new Date(Date.now()+options.minutes*60000).toISOString();
  console.error('Creating paid RunPod '+name+' with automatic stop at '+stopAt);
  signal.throwIfAborted();
  // Let the POST finish on interrupt so we can recover the ID and terminate the Pod.
  try {
    const pod = await api('POST',null,{
      name,image:'runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404',
      gpu:{id:models.get(options.gpu),count:1},disk:50,ports:['22/tcp'],stopAt,
      startSsh:true,env:{PUBLIC_KEY:publicKey,NVIDIA_DRIVER_CAPABILITIES:'all'},
    });
    if (!validId(pod.id)) throw Error('Missing RunPod ID.');
    console.error('RunPod '+pod.id+' allocated for '+name);
    return pod.id;
  } catch (error) {
    console.error('Check the RunPod console for '+name+' before retrying.');
    throw error;
  }
}

function connection({dir,run,signal},direct,owned) {
  const {host,port,username} = direct;
  if (!isIPv4(host) || !Number.isInteger(port) || port < 1 || port > 65535 || username !== 'root') {
    throw Error('Invalid RunPod direct SSH endpoint.');
  }
  const target = 'root@'+host;
  const common = ['-o','BatchMode=yes','-o','ConnectTimeout=10','-o','ServerAliveInterval=15',
    '-o','StrictHostKeyChecking=accept-new','-o','ForwardAgent=no'];
  if (owned) common.push('-i',join(dir,'identity'),'-o','IdentitiesOnly=yes',
    '-o','UserKnownHostsFile='+join(dir,'known_hosts'));
  const ssh = (command,abort = signal) => run('ssh',[...common,'-p',String(port),target,command],{signal:abort});
  const scp = (...paths) => run('scp',[...common,'-P',String(port),...paths],{signal});
  return {ssh,put:(paths,to) => scp(...paths,target+':'+to),get:(path,to) => scp(target+':'+path,to)};
}

async function connect(ctx,api,id,owned) {
  const {signal,job} = ctx;
  const until = Date.now()+10*60000;
  do {
    signal.throwIfAborted();
    const pod = await api('GET',id);
    if (pod.id !== id || !['PROVISIONING','RUNNING','STARTING'].includes(pod.status)) {
      throw Error('RunPod '+id+' is unavailable ('+pod.status+').');
    }
    if (pod.status === 'RUNNING' && pod.ssh?.direct) {
      if (!job.gpu) {
        if (!pod.gpu?.id) throw Error('Expected a GPU Pod.');
        job.gpu = pod.gpu.id.replace(/^NVIDIA /,'');
      }
      const link = connection(ctx,pod.ssh.direct,owned);
      try {
        await link.ssh('true');
        return link;
      } catch (error) {
        if (!owned || signal.aborted) throw error;
      }
    }
    if (!owned) throw Error('Existing Pod needs to be running with direct SSH on 22/tcp.');
    await delay(5000,undefined,{signal});
  } while (Date.now() < until);
  throw Error('Timed out waiting for RunPod SSH.');
}

async function transfer(ctx,link,work,archive,pack) {
  const {dir,runner,collect} = ctx;
  const shared = !archive;
  if (shared) {
    await link.ssh('mkdir -p '+cache+' && ls -1 '+cache+' > '+work+'/index');
    const index = join(dir,'index');
    await link.get(work+'/index',index);
    archive = await pack(new Set((await readFile(index,'utf8')).split('\n')));
  }
  const script = join(dir,'run.py');
  const store = shared ? 'Path("'+cache+'")' : 'None';
  await writeFile(script,runner+'\nrender(Path("mutracer-job.tgz"), Path.cwd(), cache='+store+')\n');
  await link.put([archive,script],work+'/');
  await link.ssh('cd '+work+' && python3 run.py');
  await collect((name,path) => link.get(work+'/'+name,path));
}

export async function runPod(ctx,options,pack,request) {
  const key = process.env.RUNPOD_API_KEY;
  if (!key) throw Error('Set RUNPOD_API_KEY locally to use RunPod.');
  const api = client(request,key);
  const name = 'mutracer-'+randomUUID();
  const owned = !options.id;
  // A write-only key could provision a billable Pod without ever seeing its SSH endpoint.
  if (owned) await api('GET');
  const archive = owned ? await pack() : undefined;
  const id = options.id ?? await provision(api,name,options,ctx.dir,ctx.run,ctx.signal);
  const work = '/tmp/'+name;
  try {
    const link = await connect(ctx,api,id,owned);
    await link.ssh('mkdir -m 700 '+work);
    try {
      await transfer(ctx,link,work,archive,pack);
    } finally {
      if (!owned) {
        try {
          await link.ssh("python3 -c 'import shutil; shutil.rmtree(\""+work+"\")'",AbortSignal.timeout(20000));
        } catch {
          console.error('Could not clean '+work+' on Pod '+id);
        }
      }
    }
  } finally {
    if (owned) {
      try {
        await api('DELETE',id);
        console.error('Terminated RunPod '+id);
      } catch (error) {
        console.error('Termination unconfirmed. Check RunPod '+id+' immediately to avoid charges.');
        throw error;
      }
    } else console.error('Existing RunPod '+id+' left running. Billing continues.');
  }
}
