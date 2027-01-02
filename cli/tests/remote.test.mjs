import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {remoteRender} from '../src/remote.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/main.mjs',import.meta.url));
const report = {start(){},emit(){},frames(){}};

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(),'mutracer-remote-test-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const file = join(dir,'shot with spaces.mjs');
  const output = join(dir,'render.png');
  await writeFile(file,'throw Error("must not execute at packing time")');
  await mkdir(join(dir,'exported'));
  await writeFile(join(dir,'exported','geo.bin'),'geometry');
  await writeFile(join(dir,'exported','.env'),'secret');
  await writeFile(join(dir,'other.blend'),'not selected');
  return {dir,file,output};
}

test('notebook preserves the selected scene, binary files, controls and GPU without importing local code', async t => {
  const {dir,file} = await project(t);
  const path = join(dir,'render.ipynb');
  await exec(process.execPath,[cli,'render',file,'--remote','notebook','--include','exported','--gpu','t4',
    '--set','lamp=true','--set','color=#ee0011','--preset','draft','-o',path]);
  const notebook = JSON.parse(await readFile(path,'utf8'));
  assert.equal(notebook.metadata.colab.gpuType,'T4');
  assert.equal(notebook.cells.filter(cell => cell.cell_type === 'code').length,1);
  const archive = join(dir,'job.tgz');
  const values = {remote:'colab',include:['exported'],gpu:'t4',output:join(dir,'out.mp4'),
    set:['lamp=true','color=#ee0011'],preset:'draft'};
  await assert.rejects(remoteRender('render',file,values,report,async (_, [op,,,path]) => {
    if (op === 'upload') {
      await writeFile(archive,await readFile(path));
      throw Error('captured');
    }
  }), /captured/);
  const {stdout:listing} = await exec('tar',['-tzf',archive]);
  assert.doesNotMatch(listing,/other\.blend|\.env/);
  assert.match(listing,/scene\/exported\/geo.bin/);
  const job = JSON.parse((await exec('tar',['-xOzf',archive,'./job.json'])).stdout);
  assert.equal(job.entry,'scene/shot with spaces.mjs');
  assert.deepEqual(job.args,['--set=lamp=true','--set=color=#ee0011','--preset=draft']);
  assert.equal(job.command,'render');
});

test('local-only options, links, parent escapes and existing outputs never provision a VM',async t => {
  const {dir,file,output} = await project(t);
  await symlink(join(dir,'exported'),join(dir,'link'),'dir');
  const calls = [];
  for (const extra of [{include:['..']},{include:['link/geo.bin']},{include:['link']},
    {gpu:'none'},{output:file+'.png','keep-frames':'frames'},{remote:'bad'}]) {
    await assert.rejects(remoteRender('still',file,{remote:'colab',output,...extra},report,(...a)=>calls.push(a)));
  }
  await writeFile(output,'original');
  await assert.rejects(remoteRender('still',file,{remote:'colab',output},report,(...a)=>calls.push(a)),/new output/);
  assert.deepEqual(calls,[]);
  assert.equal(await readFile(output,'utf8'),'original');
});

test('Colab transfers a fresh result, reports local paths and stops just its own session',async t => {
  const {file,output} = await project(t);
  const commands = [], events = [];
  let session,archive;
  const run = async (name,[op,flag,id,...args]) => {
    assert.equal(name,'colab');
    assert.equal(flag,'-s');
    session ??= id;
    assert.equal(id,session);
    commands.push(op);
    if (op === 'new') assert.deepEqual(args,['--gpu','L4']);
    if (op === 'upload') archive = args[0];
    if (op === 'download') await writeFile(args[1],args[0] === 'events.jsonl' ?
      [{event:'frame',path:'/content/result.png'},{event:'summary',command:'still',ok:true,frames:{total:1}}]
        .map(x => JSON.stringify(x)).join('\n') : 'rendered');
  };
  await remoteRender('still',file,{remote:'colab',output},{...report,emit:e=>events.push(e)},run);
  assert.deepEqual(commands,['new','upload','exec','download','download','stop']);
  assert.equal(events[0].path,output);
  assert.equal(await readFile(output,'utf8'),'rendered');
  await assert.rejects(readFile(archive),{code:'ENOENT'});
});

test('a failed transfer or render releases the assigned session and leaves no output',async t => {
  const {file,output} = await project(t);
  for (const fail of ['upload','exec','download']) {
    const commands = [];
    await assert.rejects(remoteRender('still',file,{remote:'colab',output},report,async (_, [op])=>{
      commands.push(op);
      if (op === fail) throw Error('simulated failure');
    }),/simulated failure/);
    assert.equal(commands.at(-1),'stop');
    await assert.rejects(readFile(output),{code:'ENOENT'});
  }
});

test('compressed Blender assets round-trip across block boundaries and preserve unaligned buffers', async t => {
  const {dir,file,output} = await project(t);
  const assets = join(dir,'exported');
  const input = Buffer.alloc(1024*1024 + 32);
  for (let i=0; i<input.length; i++) input[i] = (i*71 + (i>>8)) & 255;
  for (const name of ['world.f32rgba','mesh.bin']) await writeFile(join(assets,name),input);
  await writeFile(join(assets,'raw.bin'),input.subarray(1));
  const runner = fileURLToPath(new URL('../src/runner.py',import.meta.url));
  const unpacked = join(dir,'received');
  await mkdir(unpacked);
  const run = async (_, [op,,,archive]) => {
    if (op !== 'upload') return;
    await exec('tar',['-xzf',archive,'-C',unpacked]);
    const script = `import json,runpy,sys
from pathlib import Path
root=Path(sys.argv[2])
runpy.run_path(sys.argv[1])['restore'](root/'scene',json.loads((root/'job.json').read_text()))`;
    await exec('python3',['-c',script,runner,unpacked]);
    throw Error('unpacked');
  };
  await assert.rejects(remoteRender('still',file,{remote:'colab',output,include:['exported']},report,run),/unpacked/);
  for (const name of ['world.f32rgba','mesh.bin','raw.bin','geo.bin']) {
    assert.ok((await readFile(join(assets,name))).equals(await readFile(join(unpacked,'scene/exported',name))));
  }
});

function podMock(t, failure) {
  const before = process.env.RUNPOD_API_KEY;
  process.env.RUNPOD_API_KEY = 'test-credential';
  t.after(() => {
    if (before === undefined) delete process.env.RUNPOD_API_KEY;
    else process.env.RUNPOD_API_KEY = before;
  });
  const methods = [],uploads = [];
  const request = async (url,{method,headers,body}) => {
    assert.equal(headers.Authorization,'Bearer test-credential');
    if (method === 'GET' && url === 'https://api.runpod.io/v2/pods') {
      methods.push('preflight');
      return new Response(null,{status:failure === 'read' ? 403 : 200});
    }
    methods.push(method);
    assert.equal(url,'https://api.runpod.io/v2/pods'+(method === 'POST' ? '' : '/mypod'));
    if (method === 'POST') {
      const spec = JSON.parse(body);
      assert.deepEqual(spec.gpu,{id:'NVIDIA GeForce RTX 4090',count:1});
      assert.equal(spec.env.PUBLIC_KEY,'test-public-key');
      assert.ok(!body.includes('test-credential'));
      assert.ok(Date.parse(spec.stopAt) > Date.now());
      if (failure === 'create') return new Response(null,{status:403});
      return Response.json({id:'mypod'});
    }
    if (method === 'DELETE') return new Response(null,{status:failure === 'delete' ? 503 : 204});
    return Response.json({id:'mypod',status:'RUNNING',gpu:{id:'NVIDIA GeForce RTX 4090'},
      ssh:{direct:{username:'root',host:'192.0.2.1',port:12345}}});
  };
  const mock = {methods,request,uploads,index:''};
  mock.run = async (cmd,args) => {
    if (cmd === 'ssh-keygen') return writeFile(args.at(-1)+'.pub','test-public-key');
    assert.ok(args.includes('12345'));
    if (cmd === 'ssh') {
      if (failure === 'render' && args.at(-1).endsWith('python3 run.py')) throw Error('render failed');
      return;
    }
    assert.equal(cmd,'scp');
    const [from,to] = args.slice(-2);
    if (to.startsWith('root@')) {
      const path = args.at(-3);
      const listing = (await exec('tar',['-tzf',path])).stdout;
      const job = JSON.parse((await exec('tar',['-xOzf',path,'./job.json'])).stdout);
      assert.ok(!JSON.stringify(job).includes('test-credential'));
      uploads.push({listing,job});
      if (mock.receive) await mock.receive(path);
      if (failure === 'upload') throw Error('upload failed');
    } else if (from.endsWith('/index')) await writeFile(to,mock.index);
    else if (from.endsWith('/events.jsonl')) {
      await writeFile(to,JSON.stringify({event:'summary',command:'still',ok:true,frames:{total:1}}));
    } else await writeFile(to,'result');
  };
  return mock;
}

test('RunPod provisions one GPU and terminates only the Pod created by this job',async t => {
  for (const failure of [undefined,'read','create','upload','render','delete']) {
    await t.test(failure ?? 'success',async t => {
      const {file,output} = await project(t);
      const {methods,run,request} = podMock(t,failure);
      const result = remoteRender('still',file,{remote:'runpod',output},report,run,request);
      if (failure) await assert.rejects(result,/failed|HTTP/);
      else {
        await result;
        assert.equal(await readFile(output,'utf8'),'result');
      }
      assert.equal(methods.shift(),'preflight');
      if (failure === 'read') assert.deepEqual(methods,[]);
      else assert.deepEqual(methods,failure === 'create' ? ['POST'] : ['POST','GET','DELETE']);
    });
  }
});

test('RunPod reuses verified assets on an existing Pod across camera edits',async t => {
  const {dir,file,output} = await project(t);
  const mock = podMock(t);
  const runner = fileURLToPath(new URL('../src/runner.py',import.meta.url));
  const cache = join(dir,'cache');
  const received = join(dir,'received');
  mock.receive = async archive => {
    await mkdir(received);
    await exec('tar',['-xzf',archive,'-C',received]);
    await exec('python3',['-c',`import json,runpy,sys
from pathlib import Path
root=Path(sys.argv[2])
job=json.loads((root/'job.json').read_text())
runner=runpy.run_path(sys.argv[1])
runner['restore'](root/'scene',job)
runner['sync_assets'](root/'scene',job['assets'],Path(sys.argv[3]))`,runner,received,cache]);
    assert.equal(await readFile(join(received,'scene/exported/geo.bin'),'utf8'),'geometry');
    await rm(received,{recursive:true});
  };
  const values = {remote:'runpod',pod:'mypod',include:['exported'],output};
  const render = suffix => remoteRender('still',file,{...values,output:output+suffix+'.png'},report,mock.run,mock.request);
  await render('first');
  const first = mock.uploads[0];
  assert.match(first.listing,/geo.bin/);
  mock.index = Object.values(first.job.assets).join('\n');
  await writeFile(file,'// camera edited');
  await render('second');
  assert.doesNotMatch(mock.uploads[1].listing,/geo.bin/);
  assert.match(mock.uploads[1].listing,/shot with spaces.mjs/);
  assert.equal(mock.uploads[1].job.gpu,'GeForce RTX 4090');
  await writeFile(join(cache,first.job.assets['exported/geo.bin']),'corrupt');
  await assert.rejects(render('third'),/cache corrupted/);
  assert.deepEqual(mock.methods,['GET','GET','GET']);
});

test('RunPod rejects invalid billing and GPU options before calling the API',async t => {
  const {file,output} = await project(t);
  const mock = podMock(t);
  for (const extra of [{pod:'../bad'},{gpu:'bad'},{'max-minutes':'0'},{pod:'mypod','max-minutes':'10'},
    {remote:'colab',pod:'mypod'}]) {
    await assert.rejects(remoteRender('still',file,{remote:'runpod',output,...extra},report,mock.run,mock.request));
  }
  assert.deepEqual(mock.methods,[]);
});

test('bundled RunPod command requires credentials before provisioning',async t => {
  const {file,output} = await project(t);
  await assert.rejects(exec(process.execPath,[cli,'still',file,'--remote','runpod','--gpu','4090',
    '--max-minutes','20','-o',output],{env:{...process.env,RUNPOD_API_KEY:''}}),error => {
    assert.match(error.stderr,/RUNPOD_API_KEY/);
    return true;
  });
  await assert.rejects(readFile(output),{code:'ENOENT'});
});
