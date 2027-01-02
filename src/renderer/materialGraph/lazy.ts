import type {MaterialGraphState as CompilerState} from './state.js';
import {GraphStateBase, type GraphPlan} from './plan.js';
import type * as Runtime from './runtime.js';
import type OpenPBRMaterial from '../../scene/OpenPBRMaterial.js';

export type GraphState = Pick<CompilerState, keyof CompilerState> & {readonly preparing?: Promise<void>};
let runtime: typeof Runtime | undefined;
let pending: Promise<typeof Runtime> | undefined;
export function loadMaterialGraphRuntime() {
    return pending ??= import('./runtime.js').then(module => runtime = module).catch(cause => {
        pending = undefined;
        throw new Error('Failed to load Material Graph compiler/runtime.', {cause});
    });
}
export const canInlineGraphPlan = (plan: GraphPlan) => runtime?.canInlineGraphPlan(plan) ?? false;
export const materialGraphShader: typeof Runtime.materialGraphShader = (...args) => runtime?.materialGraphShader(...args) ?? {};
export const materialGraphConstants: typeof Runtime.materialGraphConstants = (...args) => runtime?.materialGraphConstants(...args) ?? {...args[0]};
export const materialSlotPlan: typeof Runtime.materialSlotPlan = (...args) => runtime?.materialSlotPlan(...args);

/** Graph-free behavior while the optional module loads. Existing pipeline code
 * keeps rendering material constants/maps, and its normal graph poll observes
 * compiling/failed until the real state installs the requested graph. */
class GraphFreeState extends GraphStateBase implements GraphState {
    private loading?: Promise<void>;
    constructor(private ready: (next: CompilerState) => void) { super(); }
    get preparing() { return this.status === 'compiling' ? this.loading : undefined; }

    private load() {
        this.loading ??= loadMaterialGraphRuntime().then(module => {
            const next = module.createGraphCompiler();
            next.capabilities = this.capabilities;
            next.emissionSampling = this.emissionSampling;
            next.interpreterAvailable = this.interpreterAvailable;
            next.calibration = this.calibration;
            // The compiler prepares the latest request without counting it as another edit.
            next.revision = this.revision - Number(this.hasGraphs);
            next.request(this.materials);
            this.ready(next);
        }).catch(error => this.fail(this.revision, error));
    }
    request(materials: OpenPBRMaterial[]) {
        if (this.updateSources(materials)) {
            this.revision++;
            if (this.compileFailed) {
                this.loading = undefined;
                this.compileFailed = false;
                this.diagnostics = [];
            }
        }
        if (this.compileFailed) return;
        this.status = this.hasGraphs ? 'compiling' : 'idle';
        if (this.hasGraphs) this.load();
        else this.installedRevision = this.revision;
    }
    editingPlan() { this.load(); return undefined; }
    candidate() {return this.active;}
    install() {return false;}
    installShader() {return false;}
    renderMaterials(materials: OpenPBRMaterial[]) {return materials;}
    slotCapabilities(): OpenPBRMaterial[] {return [];}
    textures() {return [];}
    emissionProposal() {return undefined;}
    evaluatedTerminals() {return undefined;}
    pack(buffer: Float32Array) {return buffer;}
}

/** Stable state identity for material tables retained across a module load.
 * The proxy forwards only to one live state; it never plans shader/frame work. */
export function createMaterialGraphState(onReady?: () => void): GraphState {
    if (runtime) return runtime.createGraphCompiler();
    let current: GraphState = new GraphFreeState(next => {
        current = next;
        onReady?.();
    });
    return new Proxy(current, {
        get(_target, property) {
            const value = Reflect.get(current, property, current);
            return typeof value === 'function' ? value.bind(current) : value;
        },
        set(_target, property, value) {return Reflect.set(current, property, value, current);}
    });
}
