import type Engine from '../Engine.js';
import {oidnPriority, type OIDNFilterOptions} from '../oidnOptions.js';
import type {OIDNPriority} from '../oidn.js';
import type {JNLMDenoiser} from './jnlm.js';
import type {OIDNDenoiser} from './oidnNetwork.js';

// Keep concrete OIDN types out of the public declaration graph: diagnostics
// depend on denoiser.ts, but only Engine/Render own network implementations.
export type OwnedDenoiser =
  | {kind: 'jnlm'; denoiser: JNLMDenoiser}
  | {kind: 'oidn'; denoiser: OIDNDenoiser; sceneLinear: boolean; priority?: OIDNPriority; aux?: boolean};

let oidnModule: Promise<typeof import('./oidnNetwork.js')> | undefined;

export function acquireOIDN(engine: Engine, key: string, options: OIDNFilterOptions) {
  return engine._acquireDenoiser(key, async () => {
    const {loadOIDNNetwork} = await (oidnModule ??= import('./oidnNetwork.js'));
    return {
      kind: 'oidn', denoiser: await loadOIDNNetwork(engine, options),
      sceneLinear: options.hdr !== false, aux: options.aux, priority: oidnPriority(options)
    };
  });
}
