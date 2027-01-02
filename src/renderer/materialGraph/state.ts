import {GraphVariants} from './variants.js';
import {graphEmissionProposal} from '../materialEmission.js';
import {createMaterialBufferData} from '../materialParams.js';
import {packMaterialBuffer} from '../materialLayout.js';
import {MATERIAL_TEXTURE_SLOTS} from '../materialTextureSlots.js';
import {SlotTextures} from './slotTextures.js';
import {flattenGraph, flattenGraphUnchecked} from './flatten.js';
import {graphContextDiagnostics} from './context.js';
import {graphTerminals} from './ir.js';
import {terminalTypes} from './nodes.js';
import {GraphCompileCalibration, graphCompilerBackend} from '../shaderCompilePolicy.js';
import {graphAffectsEmission} from './features.js';
import {ALL_FAMILIES, type GraphBinding, type InterpreterConfig, packGraphBuffer} from './programs.js';
import type {GraphOp, GraphProgram} from './interpreter.js';
import type OpenPBRMaterial from '../../scene/OpenPBRMaterial.js';
import Texture from '../../scene/Texture.js';
import type { MaterialGraphDiagnostic } from '../../scene/MaterialGraph.js';
import { normalizeGraph, type NormalizedGraph } from './normalize.js';
import {foldGraphNodes} from './fold.js';
import { MATERIAL_FLOAT_COUNT, materialLayoutFields } from '../materialLayoutSchema.js';
const alphaModeOffset = materialLayoutFields().find(field => field.name === 'alphaMode')!.offset / 4;
const emissionOffset = materialLayoutFields().find(field => field.name === 'emission')!.offset / 4;
const padding = materialLayoutFields().find(field => field.name === '_padding1')!.offset / 4;
const EDITING_COMPILE_BUDGET_MS = 10000;

// The scaling benchmark can force a compiler for a comparison run.
type CompilerFactory = () => MaterialGraphState;
let compiler: CompilerFactory | undefined;
export function setGraphCompiler(factory?: CompilerFactory) { compiler = factory; }
export const createGraphCompiler = () => compiler?.() ?? new MaterialGraphState();

export const graphShaderKey = (plan: GraphPlan) => plan.shaderKey ?? plan.key;
/** Code and parameter layout shared by all materials using this shader. */
export interface GraphShape {
    shaderKey: string;
    specialized: NormalizedGraph[];
    /** Emission and opacity programs run in their own loops (light sampling, shadow rays), present only when some interpreted structure has one. */
    interpreter?: InterpreterConfig;
    fixed?: Map<string, GraphProgram>;
    interpreterBytes: number;
    universal?: boolean;
}
export interface GraphPlan {
    key: string;
    /** Shader identity: specialized structure keys plus the interpreter's terminal set. */
    shaderKey?: string;
    materials?: readonly OpenPBRMaterial[];
    graphs: (NormalizedGraph | undefined)[];
    structures: NormalizedGraph[];
    /** Structures compiled to `mx_eval_N`, in ID order. */
    specialized?: NormalizedGraph[];
    /** Interpreted structures by key. */
    programs?: ReadonlyMap<string, GraphProgram>;
    /** Whether the variant contains the interpreter (also with no program to run). Default: programs present. */
    interpreter?: boolean;
    /** Terminals written by interpreted structures. */
    interpreterTerminals?: string[];
    interpreterSalt?: number;
    /** Opcode families used by the interpreted programs; the interpreter compiles only these. */
    interpreterFamilies?: ReadonlySet<GraphOp>;
    /** Opcode families of the interpreted emission and opacity programs; absent when none has one. */
    interpreterEmission?: ReadonlySet<GraphOp>;
    interpreterOpacity?: ReadonlySet<GraphOp>;
    shape?: GraphShape;
    slots?: ReadonlyMap<OpenPBRMaterial, OpenPBRMaterial>;
}
const empty = (): GraphPlan => ({ key: '', shaderKey: '', graphs: [], structures: [], specialized: [], programs: new Map(), interpreterTerminals: [] });
export type PlanBase = Pick<GraphPlan, 'key' | 'materials' | 'graphs' | 'structures' | 'slots'>;
export interface MaterialGraphCompilationState {
    /** Engine-wide graph request counter, initially zero; independent of MaterialGraph.revision. */ revision: number;
    /** Latest fully valid engine-wide installed request, initially zero. Failed requests may install valid materials without advancing it. */ installedRevision: number;
    /** Idle when no graph program is needed; compiling includes debounce; ready or failed otherwise. Default idle. */ status: 'idle' | 'compiling' | 'ready' | 'failed';
    /** Located graph or driver failures. Default empty. */ diagnostics: MaterialGraphDiagnostic[];
    /** Last installed graph program measurements; browser driver stages are combined. Default undefined. */
    compilation?: {
        /** Generated source size in bytes. */
        sourceBytes: number;
        /** Source generation duration in milliseconds. */
        sourceGenerationTimeMs: number;
        /** Driver module creation duration in milliseconds. */
        moduleCreationTimeMs: number;
        /** Total compilation duration in milliseconds. Default undefined until measured. */
        totalTimeMs?: number;
    };
    /** Distinct structures requiring graph evaluation; texture-slot plans are excluded. Default zero. */ topologyCount: number;
}
/** Graph data is staged independently of uniforms used by the installed pipeline.
 * The existing backend pipeline caches own compilation/scheduling; this class only
 * snapshots graph parameters and guards installation by revision. */
export class MaterialGraphState {
    capabilities = 'atlas';
    /** Browser transport opts out until graph emission is available at emission points. */
    emissionSampling = true;
    private readonly slotTextures = new SlotTextures();
    private hasSlotHistory = false;
    active = empty();
    requested = empty();
    revision = 0;
    installedRevision = 0;
    generation = 0;
    compilation?: MaterialGraphCompilationState['compilation'];
    status: MaterialGraphCompilationState['status'] = 'idle';
    diagnostics: MaterialGraphDiagnostic[] = [];
    private readyAt = 0;
    private compileFailed = false;
    private constantFallback = new Set<OpenPBRMaterial>();
    private sourceRevisions: {
        graph: OpenPBRMaterial['graph'];
        revision: number | undefined;
    }[] = [];
    private materials: OpenPBRMaterial[] = [];
    /** WebGPU can run fixed programs and the reusable editing interpreter. */
    interpreterAvailable = false;
    /** Compile speed of this device; shared by the passes of one device. Default: a
     * calibration with this platform's prior. */
    calibration = new GraphCompileCalibration(graphCompilerBackend());
    private base: PlanBase = {key: '', graphs: [], structures: []};
    protected variants = new GraphVariants();

    protected selectShape(base: PlanBase) {
        return this.variants.scene(base, this.interpreterAvailable);
    }

    request(materials: OpenPBRMaterial[]) {
        this.materials = materials;
        this.compileFailed = false;
        this.constantFallback.clear();
        const diagnostics: MaterialGraphDiagnostic[] = [];
        const slots = new Map<OpenPBRMaterial, OpenPBRMaterial>();
        const previousGraphs = new Map((this.active.materials ?? []).map((m,i) => [m,this.active.graphs[i]]));
        const graphs = materials.map((material, index) => {
            if (!material.graph)
                return undefined;
            const graph = normalizeGraph(material.graph, this.capabilities);
            const validateContext=(graph:NormalizedGraph,retained=false)=>{
                const before=graph.diagnostics.length;
                const context=graphContextDiagnostics(flattenGraphUnchecked(graph),material.unlit,material.emissionLuminance>0,material.alphaMode==='opaque',material.uvProjection!=='none',true);
                for(const d of context) {
                    const port=graphTerminals[d.port];
                    graph.diagnostics.push({code:d.code,message:d.message,node:graph.nodes[d.node]?.id,port});
                    if(d.code==='unsupported-emission-graph'||d.code==='unsupported-opacity-projection')this.constantFallback.add(material);
                }
                if(retained&&graph.diagnostics.length>before)this.constantFallback.add(material);
            };
            validateContext(graph);
            // Preserve image nodes in the fixed set, including direct texture-to-terminal graphs.
            const lowered = graph.diagnostics.length ? undefined : this.slotTextures.lower(material, this.interpreterAvailable);
            if (lowered) { this.hasSlotHistory = true; slots.set(material, lowered); return undefined; }
            if (graph.diagnostics.length && !this.constantFallback.has(material)) {
                const retainedSlots = this.active.slots?.get(material);
                if (retainedSlots) slots.set(material, retainedSlots);
            }
            const previous=this.active.materials?previousGraphs.get(material):this.active.graphs[index];
            if(graph.diagnostics.length&&previous&&!this.constantFallback.has(material)){
                // A failed replacement may retain a graph authored for an older
                // material context. Validate it without mutating the installed snapshot.
                const retained={...previous,diagnostics:[] as MaterialGraphDiagnostic[]};
                validateContext(retained,true);
                diagnostics.push(...retained.diagnostics.filter(d=>!graph.diagnostics.some(current=>current.code===d.code&&current.node===d.node&&current.port===d.port)).map(d=>({...d,materialId:material.aovId})));
            }
            diagnostics.push(...graph.diagnostics.map(d => ({...d,materialId:material.aovId})));
            // Preserve the successful graph for this slot after validation failure.
            return this.constantFallback.has(material) ? undefined : graph.diagnostics.length ? previous : graph;
        });
        this.slotTextures.finish();
        const structures = Array.from(new Map(graphs.filter((g): g is NormalizedGraph => !!g && !!Object.keys(g.terminal).length).map(g => [g.key, g])).values()).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        const key = structures.map(g => g.key).join('\n');
        const base: PlanBase = { key, materials: materials.slice(), graphs, structures, slots };
        this.base = base;
        const shape = key === this.requested.key && this.requested.shape ? this.requested.shape : this.selectShape(base);
        const assignmentKey = (items: GraphPlan['graphs']) => items.map(g => g?.key ?? '').join('\n');
        const authoredChanged = (materials.some(m => !!m.graph) || this.sourceRevisions.some(item => !!item.graph)) && (materials.length !== this.sourceRevisions.length || materials.some((m, i) => m.graph !== this.sourceRevisions[i]?.graph || m.graph?.revision !== this.sourceRevisions[i]?.revision));
        this.sourceRevisions = materials.map(m => ({ graph: m.graph, revision: m.graph?.revision }));
        if (authoredChanged || key !== this.requested.key || assignmentKey(graphs) !== assignmentKey(this.requested.graphs)) {
            this.revision++;
            this.readyAt = performance.now() + 32;
        }
        this.requested = this.variants.plan(base, shape);
        this.diagnostics = diagnostics;
        if (key === this.active.key) {
            // Parameter edits keep the installed shader.
            const installed = this.active.shape?.shaderKey === this.requested.shaderKey ? this.requested : this.active.shape ? this.variants.plan(base, this.active.shape) : this.requested;
            if (installed.shape?.universal) this.activeNatural = this.requested;
            this.install(installed, this.revision);
            this.status = diagnostics.length ? 'failed' : key ? 'ready' : 'idle';
        }
        else
            this.status = 'compiling';
    }
    private universal?: GraphShape;
    protected get editingBudget() { return EDITING_COMPILE_BUDGET_MS; }
    private canInterpret() { return this.base.structures.every(g => this.variants.program(g)); }
    private universalShape() {
        if (!this.universal) {
            const shape = this.variants.shape([], {terminals: Object.keys(terminalTypes), families: ALL_FAMILIES, emission: ALL_FAMILIES, opacity: ALL_FAMILIES});
            // The universal decoder always uses extended destinations. A natural
            // shape with the same terminal and family union can use narrow ones.
            const shaderKey = `${shape.shaderKey}:universal:${graphCompilerBackend()}`;
            this.universal = {...shape, shaderKey, universal: true};
        }
        return this.universal;
    }
    /** D3D12 can warm a lobe fallback first, so it allows three times the
     * editing budget. Already compiled kernels remain usable at any cost. */
    editingPlan(ready?: (plan: GraphPlan) => boolean, warmFixed = false): GraphPlan | undefined {
        if (!this.interpreterAvailable) return undefined;
        // Only the editing scheduler may request a new open evaluator for a fixed scene.
        const reuseOnly = this.requested.shape?.fixed && !warmFixed;
        if (reuseOnly && (!ready || !this.universal)) return undefined;
        if (!this.canInterpret()) return undefined;
        const shape = this.universalShape();
        const {interpreterBytes} = shape;
        const ms = this.calibration.predictMs({totalBytes: this.calibration.graphFreeBytes + interpreterBytes, interpreterBytes});
        const ceiling = this.editingBudget * (this.calibration.backend === 'd3d12' ? 3 : 1);
        if (ms > ceiling && !ready) return undefined;
        const plan = this.variants.plan(this.base, shape);
        return (reuseOnly || ms > ceiling) && !ready?.(plan) ? undefined : plan;
    }
    /** Compile sample of the ray-tracing kernel for `plan` (calibration input). */
    observeCompile(plan: GraphPlan, totalBytes: number, ms: number, overlapMs: number) {
        // Closed graph costs depend on the selected layout. Record their duration
        // without feeding it back as a graph-free or open interpreter compile.
        const {interpreterBytes = 0, fixed} = plan.shape ?? {};
        return this.calibration.observe({totalBytes, interpreterBytes, ms, overlapMs}, !fixed);
    }
    /** Candidate installation; returning active during debounce keeps the existing backend fast path.
     * `immediate` skips the debounce, for a backend whose ready editing variant renders any
     * structure set without compiling. */
    candidate(hasPipeline: boolean, immediate: () => boolean = () => false, offline = false): GraphPlan {
        // An offline render blocks until the requested surface is ready.
        // Keep coalescing rapid preview edits while the old graph can render.
        const blocking = offline && this.requested.shape?.fixed;
        if (hasPipeline ? !this.compileFailed && (blocking || performance.now() >= this.readyAt || immediate()) : offline && this.status === 'compiling') return this.requested;
        // Variants other than the editing variant compile the installed structures' own plan.
        return this.active.shape?.universal && this.activeNatural ? this.activeNatural : this.active;
    }
    /** The plan the installed structures would have without the universal interpreter, while it serves them. */
    private activeNatural?: GraphPlan;
    /** Installs the requested plan, or the current structures on the universal editing
     * interpreter, whose shader key matches a ready variant. False when nothing changes. */
    installShader(shaderKey: string): boolean {
        let plan = this.requested;
        if (graphShaderKey(plan) !== shaderKey) {
            const universal = this.universal;
            if (universal?.shaderKey !== shaderKey || !this.canInterpret()) return false;
            plan = this.variants.plan(this.base, universal);
            this.activeNatural = this.requested;
        }
        if (plan.key === this.active.key && graphShaderKey(this.active) === shaderKey) return false;
        // Without graphs only the installed shape changes; there is no graph data to stage.
        if (!plan.key && !this.active.key) { this.active = plan; return false; }
        return this.install(plan, this.revision);
    }
    /** The universal editing interpreter serves the installed structures. */
    get editingInstalled() { return !!this.active.shape?.universal; }
    install(plan: GraphPlan, revision: number) {
        if (revision !== this.revision || plan.key !== this.requested.key)
            return false;
        // Switching between the fixed and editing shaders preserves accumulation.
        const changed = plan.key !== this.active.key || plan.graphs.some((g, i) => g?.key !== this.active.graphs[i]?.key);
        this.active = plan;
        if(!this.diagnostics.length)this.installedRevision = revision;
        if (changed)
            this.generation++;
        this.status = this.diagnostics.length ? 'failed' : plan.key ? 'ready' : 'idle';
        return true;
    }
    fail(revision: number, error: unknown) {
        if (revision !== this.revision)
            return;
        this.status = 'failed';
        this.compileFailed = true;
        this.diagnostics = [{ code: 'shader-compilation', message: error instanceof Error ? error.message : String(error) }];
    }
    get diagnosticsState(): MaterialGraphCompilationState { return { revision: this.revision, installedRevision: this.installedRevision, status: this.status, compilation: this.compilation && {...this.compilation}, diagnostics: this.diagnostics.map(d => ({...d})), topologyCount: this.requested.structures.length }; }
    renderMaterials(materials: OpenPBRMaterial[]): OpenPBRMaterial[] {
        return materials.map(material => {
            const snapshot = this.requested.slots?.get(material) ?? (material.graph ? this.active.slots?.get(material) : undefined);
            return this.constantFallback.has(material) || !snapshot ? material : this.slotTextures.apply(material, snapshot);
        });
    }
    slotCapabilities(): OpenPBRMaterial[] {
        return [...new Set([...(this.active.slots?.values() ?? []), ...(this.requested.slots?.values() ?? [])])].map(material => this.slotTextures.getCapabilities(material));
    }
    capabilityMaterials(retained: readonly OpenPBRMaterial[] = []): OpenPBRMaterial[] {
        return [...this.materials, ...retained, ...this.slotCapabilities()];
    }
    textures(): Texture[] {
        const textures = new Set<Texture>();
        for (const plan of [this.active, this.requested])
            for (const graph of plan.graphs)
                for (const value of graph?.parameters ?? [])
                    if (value instanceof Texture)
                        textures.add(value);
        if (this.hasSlotHistory) {
            for (const material of [...this.materials, ...(this.active.slots?.values() ?? []), ...(this.requested.slots?.values() ?? [])])
                for (const slot of MATERIAL_TEXTURE_SLOTS) {
                    const texture = material[slot.property];
                    if (texture) textures.add(texture);
                }
        }
        return [...textures];
    }
    /** Terminals of the graph code this material runs in the requested or still
     * installed plan, matching what `pack` writes. Texture-slot plans and constant
     * fallbacks run none. */
    evaluatedTerminals(material: OpenPBRMaterial): string[] | undefined {
        if (this.constantFallback.has(material)) return;
        let ports: Set<string> | undefined;
        for (const plan of [this.requested, this.active]) {
            if (!plan.key) continue;
            const graph = this.planGraph(plan, material);
            if (graph) for (const port of Object.keys(graph.terminal)) (ports ??= new Set()).add(port);
        }
        return ports && [...ports];
    }
    private planGraphs = new WeakMap<GraphPlan, Map<OpenPBRMaterial, NormalizedGraph>>();
    private planGraph(plan: GraphPlan, material: OpenPBRMaterial) {
        if (!plan.materials) return plan.graphs[this.materials.indexOf(material)];
        let graphs = this.planGraphs.get(plan);
        if (!graphs) {
            graphs = new Map();
            plan.graphs.forEach((graph, i) => {if (graph) graphs!.set(plan.materials![i], graph);});
            this.planGraphs.set(plan, graphs);
        }
        return graphs.get(material);
    }
    emissionProposal(material: OpenPBRMaterial): number[] | undefined {
        if(!this.emissionSampling || this.constantFallback.has(material))return;
        const i=this.active.materials?.indexOf(material) ?? this.materials.indexOf(material);
        const graph=this.active.graphs[i];
        if(!graph || !graphAffectsEmission(material, graph))return;
        return graphEmissionProposal(material);
    }
    pack(buffer: Float32Array, textures: readonly Texture[]) {
        if (this.hasSlotHistory) {
            // Pipeline installation can remove a terminal that the previous slot
            // plan overrode. Restore authored rows before applying graph outputs;
            // the resource table stages both authored and retained slot images.
            const materials = this.materials.map(material => {
                const snapshot = this.active.slots?.get(material);
                return this.constantFallback.has(material) || !snapshot ? material : this.slotTextures.apply(material, snapshot);
            });
            const data = createMaterialBufferData(materials);
            for (const slot of MATERIAL_TEXTURE_SLOTS) data[slot.index] = materials.map(material => {
                const texture = material[slot.property];
                const index = texture ? textures.indexOf(texture) : -1;
                return slot.property === 'normalMap' && index >= 0 && texture?.normalMapFrame === 'materialx' ? index + .5 : index;
            });
            buffer = packMaterialBuffer(data);
        }
        if (!this.active.key)
            return buffer;
        const chunks: (number[] | Float32Array)[] = [];
        const interpreted: GraphBinding[] = [];
        const activeGraphs = new Map((this.active.materials ?? []).map((m,i) => [m,this.active.graphs[i]]));
        for (let i = 0; i < this.materials.length; i++) {
            if(this.constantFallback.has(this.materials[i]))continue;
            const graph = this.active.materials ? activeGraphs.get(this.materials[i]) : this.active.graphs[i];
            if (!graph)
                continue;
            const proposal=this.emissionProposal(this.materials[i]);
            if(proposal)buffer.set(proposal,i*MATERIAL_FLOAT_COUNT+emissionOffset);
            if (('opacity' in graph.terminal || 'shadowOpacity' in graph.terminal) && this.materials[i].alphaMode === 'auto' && this.materials[i].alphaCutoff <= 0) buffer[i * MATERIAL_FLOAT_COUNT + alphaModeOffset] = 2;
            const params: unknown[] = [this.materials[i].emissionColor, this.materials[i].emissionLuminance, ...graph.parameters];
            if (this.active.programs?.has(graph.key)) interpreted.push([i, graph.key, chunks.length]);
            else buffer[i * MATERIAL_FLOAT_COUNT + padding] = (this.active.specialized ?? this.active.structures).findIndex(g => g.key === graph.key) + 1;
            buffer[i * MATERIAL_FLOAT_COUNT + padding + 1] = buffer.length / MATERIAL_FLOAT_COUNT + chunks.length;
            for (const param of params) {
                const values = param instanceof Texture ? [textures.indexOf(param)] : Array.isArray(param) ? param : [param === undefined ? -1 : param === 'world' ? 1 : param === '' ? -1 : typeof param === 'string' ? 0 : Number(param)];
                chunks.push(values as number[]);
            }
            for (const value of foldGraphNodes(flattenGraph(graph))) if (value.length) chunks.push(value);
        }
        return packGraphBuffer(buffer, chunks, this.active.programs ?? new Map(), interpreted, padding,
            {extendedRegisters: this.editingInstalled, geometryRegisters: this.editingInstalled && graphCompilerBackend() === 'd3d12'});
    }
}
