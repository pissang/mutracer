import {resolve} from 'node:path';
import {archiveName} from './platform.mjs';

// A fresh diagnostics directory should not force Cargo to rebuild dependencies.
// Keep each feature graph separate and respect explicit isolation for CI jobs.
export function ciTargets(root,env){
 const base=env.MUTRACER_NATIVE_OUTPUT??resolve(root,'.cache/native-ci');
 return {
  archive:resolve(env.MUTRACER_AOT_ARCHIVE??resolve(base,archiveName('render-core'))),
  hostTarget:resolve(env.CARGO_TARGET_DIR??resolve(base,'host-target')),
  viewerTarget:resolve(base,'viewer-target'),
  viewerReleaseTarget:resolve(base,'viewer-release-target')
 };
}

export const steps=new Set(['compiler-version','windows-msvc-runtime','aot-build','native-build','windows-dll-exit',
 'adapter-info','gpu-availability','host-tests','postprocess-shaders','jnlm-shaders','scene-picking',
 'viewer-tests','build-lib','modules-build','modules-verify','storage-verify','viewer-build','viewer-gpu-scenes',
 'raw-gpu-fixtures','viewer-gpu-surface','c-window','ray-query-contracts','c-hosts','scene-api-c-host',
 'viewer-gpu-package','scene-static','metal-gpu-host']);

export function ciOptions(args){
function option(name){
 const index=args.indexOf(name);
 if(index<0)return undefined;
 if(!args[index+1]||args[index+1].startsWith('--'))throw Error(`${name} requires a value`);
 return args[index+1];
}
function stepSet(name){
 const value=option(name);if(value===undefined)return undefined;
 const selected=new Set(value.split(',').map(v=>v.trim()).filter(Boolean));
 if(!selected.size||[...selected].some(v=>!steps.has(v)))throw Error(`Unknown ${name} steps: ${value}`);
 return selected;
}
const only=stepSet('--only'),skip=stepSet('--skip');
const filter=option('--gpu-tests'),gpuFilter=filter===undefined?undefined:new RegExp(filter);
const batch=args.includes('--batch-gpu-tests');
const subset=!!(only||skip||gpuFilter||batch);
const enabled=name=>(!only||only.has(name))&&!skip?.has(name);
return {only,skip,filter,gpuFilter,batch,subset,enabled};
}
