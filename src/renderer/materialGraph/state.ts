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
import {ALL_FAMILIES, type GraphBinding, packGraphBuffer} from './programs.js';
import {emptyGraphPlan, graphShaderKey, GraphSources, type GraphPlan, type GraphShape, type PlanBase} from './plan.js';
import type OpenPBRMaterial from '../../scene/OpenPBRMaterial.js';
import Texture from '../../scene/Texture.js';
import type MaterialGraph from '../../scene/MaterialGraph.js';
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
    private restoreSlots = false;
    active = emptyGraphPlan();
    requested = emptyGraphPlan();
    revision = 0;
    installedRevision = 0;
    generation = 0;
    compilation?: MaterialGraphCompilationState['compilation'];
    status: MaterialGraphCompilationState['status'] = 'idle';
    diagnostics: MaterialGraphDiagnostic[] = [];
    private readyAt = 0;
    private compileFailed = false;
    private constantFallback = new Set<OpenPBRMaterial>();
    private readonly sources = new GraphSources();
    private materials: OpenPBRMaterial[] = [];
    /** WebGPU can run fixed programs and the reusable editing interpreter. */
    interpreterAvailable = false;
    /** Compile speed of this device; shared by the passes of one device. Default: a
     * calibration with this platform's prior. */
    calibration = new GraphCompileCalibration(graphCompilerBackend());
    protected variants = new GraphVariants();

    protected scenePlan(base: PlanBase) {
        return this.variants.scene(base, this.interpreterAvailable);
    }

    private contextIssues(material: OpenPBRMaterial, graph: NormalizedGraph): MaterialGraphDiagnostic[] {
        const issues = graphContextDiagnostics(flattenGraphUnchecked(graph), material.unlit, material.emissionLuminance > 0,
            material.alphaMode === 'opaque', material.uvProjection !== 'none', true);
        return issues.map(d => {
            if (d.code === 'unsupported-emission-graph' || d.code === 'unsupported-opacity-projection') this.constantFallback.add(material);
            return {code: d.code, message: d.message, node: graph.nodes[d.node]?.id, port: graphTerminals[d.port]};
        });
    }

    request(materials: OpenPBRMaterial[]) {
        this.materials = materials;
        this.compileFailed = false;
        this.constantFallback.clear();
        const diagnostics: MaterialGraphDiagnostic[] = [];
        const slots = new Map<OpenPBRMaterial, OpenPBRMaterial>();
        const normalized = new Map<MaterialGraph, NormalizedGraph>();
        const graphs = materials.map(material => {
            if (!material.graph) return;
            let graph = normalized.get(material.graph);
            if (!graph) {
                graph = normalizeGraph(material.graph, this.capabilities);
                normalized.set(material.graph, graph);
            }
            const issues = [...graph.diagnostics, ...this.contextIssues(material, graph)];
            if (!issues.length) {
                const lowered = this.slotTextures.lower(material, this.interpreterAvailable, graph);
                if (!lowered) return graph;
                slots.set(material, lowered);
                return;
            }
            const previous = this.planGraph(this.active, material);
            if (!this.constantFallback.has(material)) {
                const retained = this.active.slots?.get(material);
                if (retained) slots.set(material, retained);
                // The installed graph must also be valid in the new material context.
                if (previous) {
                    const invalid = this.contextIssues(material, previous);
                    if (invalid.length) this.constantFallback.add(material);
                    for (const d of invalid) if (!issues.some(i => i.code === d.code && i.node === d.node && i.port === d.port)) issues.push(d);
                }
            }
            diagnostics.push(...issues.map(d => ({...d, materialId: material.aovId})));
            return this.constantFallback.has(material) ? undefined : previous;
        });
        this.slotTextures.finish();
        const unique = new Map<string, NormalizedGraph>();
        for (const graph of graphs) if (graph && Object.keys(graph.terminal).length) unique.set(graph.key, graph);
        const structures = [...unique.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        const key = structures.map(g => g.key).join('\n');
        // A pending shader switch can leave the old slot overrides in the input buffer.
        this.restoreSlots = slots.size > 0 || (key !== this.active.key && !!this.active.slots?.size);
        const base: PlanBase = { key, materials: materials.slice(), graphs, structures, slots };
        const previous = this.requested;
        if (this.sources.update(materials) || key !== previous.key ||
            graphs.some((graph, i) => graph?.key !== previous.graphs[i]?.key)) {
            this.revision++;
            this.readyAt = performance.now() + 32;
        }
        this.requested = key === previous.key && previous.shape
            ? {...base, shape: previous.shape, programs: previous.programs} : this.scenePlan(base);
        this.diagnostics = diagnostics;
        if (key === this.active.key) {
            // Parameter edits keep the installed shader.
            this.install(this.editingInstalled ? {...this.requested, shape: this.active.shape} : this.requested, this.revision);
        } else this.status = 'compiling';
    }
    private universal?: GraphShape;
    protected get editingBudget() { return EDITING_COMPILE_BUDGET_MS; }
    private canInterpret() { return this.requested.structures.length === (this.requested.programs?.size ?? 0); }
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
    editingPlan(ready?: (plan: GraphPlan) => boolean): GraphPlan | undefined {
        if (!this.interpreterAvailable || !this.canInterpret()) return undefined;
        const shape = this.universalShape();
        const {interpreterBytes} = shape;
        const ms = this.calibration.predictMs({totalBytes: this.calibration.graphFreeBytes + interpreterBytes, interpreterBytes});
        const ceiling = this.editingBudget * (this.calibration.backend === 'd3d12' ? 3 : 1);
        if (ms > ceiling && !ready) return undefined;
        const plan = {...this.requested, shape};
        return ms > ceiling && !ready?.(plan) ? undefined : plan;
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
        return this.activeNatural ?? this.active;
    }
    /** The plan the installed structures would have without the universal interpreter, while it serves them. */
    private activeNatural?: GraphPlan;
    private activate(plan: GraphPlan) {
        this.activeNatural = plan.shape?.universal ? this.requested : undefined;
        this.active = plan;
    }
    /** Installs the requested plan, or the current structures on the universal editing
     * interpreter, whose shader key matches a ready variant. False when nothing changes. */
    installShader(shaderKey: string): boolean {
        let plan = this.requested;
        if (graphShaderKey(plan) !== shaderKey) {
            const universal = this.universal;
            if (universal?.shaderKey !== shaderKey || !this.canInterpret()) return false;
            plan = {...this.requested, shape: universal};
        }
        if (plan.key === this.active.key && graphShaderKey(this.active) === shaderKey) return false;
        // Without graphs only the installed shape changes; there is no graph data to stage.
        if (!plan.key && !this.active.key) {
            this.activate(plan);
            return false;
        }
        return this.install(plan, this.revision);
    }
    /** The universal editing interpreter serves the installed structures. */
    get editingInstalled() { return !!this.active.shape?.universal; }
    install(plan: GraphPlan, revision: number) {
        if (revision !== this.revision || plan.key !== this.requested.key)
            return false;
        // Switching between the fixed and editing shaders preserves accumulation.
        const changed = plan.key !== this.active.key || plan.graphs.some((g, i) => g?.key !== this.active.graphs[i]?.key);
        this.activate(plan);
        if (!this.diagnostics.length) this.installedRevision = revision;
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
        if (this.restoreSlots) {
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
        if (!plan.key || !plan.materials) return;
        let graphs = this.planGraphs.get(plan);
        if (!graphs) {
            graphs = new Map();
            plan.graphs.forEach((graph, i) => {if (graph) graphs!.set(plan.materials![i], graph);});
            this.planGraphs.set(plan, graphs);
        }
        return graphs.get(material);
    }
    emissionProposal(material: OpenPBRMaterial, graph = this.planGraph(this.active, material)): number[] | undefined {
        if(!this.emissionSampling || this.constantFallback.has(material))return;
        if(!graph || !graphAffectsEmission(material, graph))return;
        return graphEmissionProposal(material);
    }
    pack(buffer: Float32Array | undefined, textures: readonly Texture[]) {
        if (!buffer || this.restoreSlots) {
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
        const specialized = this.active.shape?.specialized ?? this.active.structures;
        const ordinals = new Map(specialized.map((g, i) => [g.key, i + 1]));
        for (let i = 0; i < this.materials.length; i++) {
            const material = this.materials[i];
            if (this.constantFallback.has(material)) continue;
            const graph = this.planGraph(this.active, material);
            if (!graph)
                continue;
            const proposal = this.emissionProposal(material, graph);
            if(proposal)buffer.set(proposal,i*MATERIAL_FLOAT_COUNT+emissionOffset);
            if (('opacity' in graph.terminal || 'shadowOpacity' in graph.terminal) && material.alphaMode === 'auto' && material.alphaCutoff <= 0) buffer[i * MATERIAL_FLOAT_COUNT + alphaModeOffset] = 2;
            const params: unknown[] = [material.emissionColor, material.emissionLuminance, ...graph.parameters];
            if (this.active.programs?.has(graph.key)) interpreted.push([i, graph.key, chunks.length]);
            else buffer[i * MATERIAL_FLOAT_COUNT + padding] = ordinals.get(graph.key) ?? 0;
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
