import {registerResearchTransport, type ResearchPassState} from '../../renderer/researchTransport.js';
import {createMneeWgsl} from './mnee.wgsl.js';
import {prepareResearch} from './hostPreparation.js';
import {isCausticCaster} from '../../renderer/caustics.js';

export interface MneeOptions {
  mnee?: boolean;
  mneeDebugGroup?: number;
  mneeSeeds?: number;
  mneeDamping?: boolean;
  smsRoulette?: boolean;
  mneeMaxDepth?: number;
  mneeMethod?: 'newton' | 'sms';
  mneeHardwareIndices?: boolean;
}
declare module '../../renderer/wgpuShaderSource.js' { interface WGPUShaderFeatures extends MneeOptions {} }
declare module '../../renderer/wgsl/rayTrace.compute.js' { interface RayTraceShaderOptions extends MneeOptions {} }
declare module '../../renderer/causticUniform.js' { interface CausticLightUniformOptions {mnee?: boolean} }
type MneeDiagnostics = Omit<MneeOptions, 'mnee'> & {
  mnee?: boolean | {method?: 'newton' | 'sms'};
  captureRoots?: boolean;
  rootPass?: unknown;
};
// Vite probes may reach this module through both .js and .ts URLs. Keep the
// probe result shared across those module instances, as with photon diagnostics.
const diagnosticsKey = Symbol.for('mutracer.research.mneeDiagnostics');
const diagnosticsScope = globalThis as typeof globalThis & Record<symbol, MneeDiagnostics | undefined>;
export const mneeDiagnostics = diagnosticsScope[diagnosticsKey] ??= {mneeDebugGroup: -1};
// MNEE probe settings deliberately stay outside ordinary caustic diagnostics.
interface State extends ResearchPassState {seeds?: unknown}
const states = new WeakMap<object, State>();
function stateFor(pass: object): State {
  let state = states.get(pass);
  if (!state) {state = {enabled:false, key:'', workgroupSize:8, debugGroup:-1, features:{}, uniform:{}}; states.set(pass,state);}
  return state;
}
/** Register before creating renders. No published entry point imports this module. */
export function registerMnee(): void {
  registerResearchTransport({
    compute(options) {
      const o = options as MneeOptions & {debugGroup?:number};
      const enabled = !!o.mnee, debugGroup = o.mneeDebugGroup ?? o.debugGroup ?? -1, maxDepth = o.mneeMaxDepth ?? 20;
      return {enabled, debugGroup, maxDepth,
        declarations: enabled ? createMneeWgsl(debugGroup>=0,o.mneeMethod==='sms',o.mneeHardwareIndices,o.mneeSeeds??4,!!o.mneeDamping,maxDepth,!!o.smsRoulette) : '',
        contribution: enabled ? /* wgsl */ `  if (!mediumSampled) { let value=(*path).beta*mneeContribution(*si,prepared);causticEstimateRecord(value,0u);(*path).li+=value; }
` : '',
        debugOutput: debugGroup>=10 ? `vec4f(mneeTrace[${debugGroup-10}]+vec3f(10.0),1.0)` : `vec4f(f32(mneeCounters[${debugGroup*3}]),f32(mneeCounters[${debugGroup*3+1}]),f32(mneeCounters[${debugGroup*3+2}]),1.0)`};
    },
    constants(constants,features) {return (features as MneeOptions).mnee?{CAUSTIC_SEED_COUNT:0,CAUSTIC_SEED_OFFSET:0,...constants}:constants;},
    configure(object,_backend,disabled=false) {
      // The adapter owns all experimental fields; private renderer layouts stay unchanged.
      const pass=object as any, state=stateFor(pass), d=mneeDiagnostics;
      const enabled=!disabled&&!!d.mnee&&pass._meshes.some((mesh:any)=>mesh.materials.some(isCausticCaster));
      const method=typeof d.mnee==='object'?d.mnee.method??'newton':'newton';
      const depth=d.mneeMaxDepth??20, debug=d.mneeDebugGroup??-1;
      const key=enabled?`${method}/${debug}/${d.mneeSeeds??4}/${!!d.mneeDamping}/${!!d.smsRoulette}/${depth}`:'';
      state.enabled=enabled;state.key=key;state.debugGroup=debug;state.workgroupSize=enabled?1:8;
      state.features={mnee:enabled,mneeMethod:method,mneeDebugGroup:debug>=0?debug:undefined,mneeSeeds:d.mneeSeeds??4,mneeDamping:!!d.mneeDamping,smsRoulette:!!d.smsRoulette,mneeMaxDepth:depth};
      state.uniform={mnee:enabled};
      return {...state};
    },
    prepare(pass,backend,lighting) {prepareResearch(pass,stateFor(pass),backend,lighting);},
    capture(pass) {if(mneeDiagnostics.captureRoots)mneeDiagnostics.rootPass=pass;},
    dispose(pass) {states.delete(pass);},
    packUniform(data,options) {new Uint32Array(data)[22]=+!!(options as MneeOptions).mnee;}
  });
}
