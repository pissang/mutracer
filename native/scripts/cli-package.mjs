// Build, test and package the video CLI, then check the extracted archive outside the checkout.
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {basename,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {archiveName,executable,nativeTar,nativeToolchainEnv,windows} from './platform.mjs';
import {bundleWindowsRuntime} from './windows-redist.mjs';
import {sdkVersion} from './sdk-cmake.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const out=resolve(process.env.MUTRACER_NATIVE_OUTPUT??resolve(root,'.native-build/scene-core'));
const dist=resolve(process.env.MUTRACER_NATIVE_DIST??resolve(out,'dist'));
const archive=resolve(process.env.MUTRACER_AOT_ARCHIVE??resolve(out,archiveName('render-core')));
const workspace=process.argv.includes('--workspace');
const target=workspace?resolve(process.env.CARGO_TARGET_DIR):resolve(process.env.MUTRACER_CLI_TARGET??resolve(out,'cli-target'));
const python=process.env.PYTHON??(windows?'python':'python3');

function run(command,args,options={}) {
  const result=spawnSync(command,args,{stdio:'inherit',cwd:root,...options});
  if(result.error||result.status!==0)throw result.error??new Error(`${command} ${args.join(' ')} failed: ${result.status}`);
  return result;
}
const read=path=>readFileSync(resolve(root,path),'utf8');

const nodeOnly=process.argv.includes('--node-only');
const version=JSON.parse(read('cli/package.json')).version;
if(!nodeOnly){
  const versions={
    'native/host/Cargo.toml':sdkVersion(read('native/host/Cargo.toml')),
    'native/cli/Cargo.toml':sdkVersion(read('native/cli/Cargo.toml')),
    'native/python/pyproject.toml':/^version\s*=\s*"([^"]+)"/m.exec(read('native/python/pyproject.toml'))?.[1]
  };
  const stale=Object.entries(versions).filter(([,value])=>value!==version);
  if(stale.length)throw Error(`CLI versions must match ${version}: ${stale.map(([file,value])=>`${file} has ${value}`).join(', ')}`);
}

const env=nativeToolchainEnv({...process.env,MUTRACER_AOT_ARCHIVE:archive,CARGO_TARGET_DIR:target});
if(nodeOnly)env.MUTRACER_CLI_VERSION=version;
else delete env.MUTRACER_CLI_VERSION;
// Select both packages in both commands so Cargo unifies the host's dependencies
// identically. The viewer test suite already runs in native:ci.
const selection=workspace?['--manifest-path','native/Cargo.toml','--workspace']:['--manifest-path','native/cli/Cargo.toml'];
const release=['--release','--locked',...selection];
run('cargo',['test',...release,...(workspace?['--bin','mutracer','--test','*']:[])],{env});
run('cargo',['build',...release,'--bins'],{env});
run('npm',['--prefix','cli','run','build'],{shell:windows});
const binary=resolve(target,'release',executable('mutracer'));
const staging=mkdtempSync(resolve(out,'cli-package-'));
const packArgs=['native/cli/pack.py',binary,'-o',staging];
if(nodeOnly)packArgs.push('--node-only');
if(windows) {
  const runtime=resolve(staging,'runtime');
  mkdirSync(resolve(runtime,'bin'),{recursive:true});
  bundleWindowsRuntime(resolve(runtime,'bin'),resolve(runtime,'licenses'),env);
  packArgs.push('--windows-runtime',runtime);
}
run(python,packArgs);

// Keep unpublished candidates out of the release directory.
const candidates=resolve(out,'npm-candidates');
mkdirSync(candidates,{recursive:true});
for(const name of readdirSync(staging).filter(name=>name.endsWith('.tgz'))) {
  copyFileSync(resolve(staging,name),resolve(candidates,name));
}
if(nodeOnly)process.exit(0);
const files=readdirSync(staging).filter(name=>name.startsWith(`mutracer-cli-${version}-`)||name.endsWith('.whl'));
if(files.length!==2)throw Error(`Expected one CLI archive and one wheel in ${staging}, found ${files.join(', ')}`);
mkdirSync(dist,{recursive:true});
for(const name of files) {
  const file=resolve(dist,name);
  copyFileSync(resolve(staging,name),file);
  writeFileSync(file+'.sha256',`${createHash('sha256').update(readFileSync(file)).digest('hex')}  ${name}\n`);
}

const standalone=files.find(name=>!name.endsWith('.whl'));
const relocated=mkdtempSync(resolve(out,'cli-relocated-'));
run(nativeTar,[standalone.endsWith('.zip')?'-xf':'-xzf',resolve(dist,standalone),'-C',relocated]);
const extracted=resolve(relocated,basename(standalone).replace(/\.(zip|tar\.gz)$/,''),executable('mutracer'));
const reported=run(extracted,['--version'],{cwd:relocated,encoding:'utf8',stdio:'pipe'}).stdout.trim();
if(reported!==`mutracer ${version}`)throw Error(`Extracted CLI reports "${reported}", expected mutracer ${version}`);
run(extracted,['guide'],{cwd:relocated,stdio:'ignore'});
console.log(`CLI packages: ${files.map(name=>resolve(dist,name)).join(', ')}`);
