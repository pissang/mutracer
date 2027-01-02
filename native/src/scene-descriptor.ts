// Shared native descriptor encoder for scene-module rendering and the viewer.
import { HEADER as H, GEOMETRY as G, MATERIAL as M, MESH, TEXTURE as T, LIGHT as L, GRAPH, VERSION } from './layout';
import {encodeNativeVolumes} from './scene-descriptor-volumes';
import properties from '../schemas/material-properties.json';
import { SceneChangeDetector, type SceneChanges } from '../../src/renderer/sceneChangeDetector';
import type { Scene } from '../../src/scene/Scene';
import Camera from '../../src/scene/Camera';
import Texture, { isTextureDataSource } from '../../src/scene/Texture';
import type OpenPBRMaterial from '../../src/scene/OpenPBRMaterial';
import type { EnvironmentSource, EnvironmentMapSource, ProceduralEnvironmentSource } from '../../src/renderer/envMapDistribution';
import { generateEnvMapFromSceneComponents, generateBackgroundMapFromSceneBackground } from '../../src/renderer/envMapCreation';
import { normalizeGraph } from '../../src/renderer/materialGraph/normalize';
import { flattenGraph } from '../../src/renderer/materialGraph/flatten';
import { textureWrapIndex } from '../../src/scene/TextureState';
import {hostGeometries,hostTextures} from './scene-descriptor-resources';
import { changedWordSpans, descriptorUpdate, fullPacketParts, type DescriptorReplica, type WordSpan } from './descriptor-transport';
const EMPTY_PIXELS = new Uint8Array();
const NONE = 0xffffffff;
const colorMaps = new Set(['map', 'emissiveMap', 'fuzzColorMap', 'specularColorMap']);
const aliases: Record<string, string> = { opacity: 'geometryOpacity', thinWalled: 'geometryThinWalled' };
interface MaterialRange { start: number; end: number; records: WordSpan[]; }
interface Payload {
    source: ArrayLike<number>;
    length: number;
    revision?: number;
    owner?: object;
    field?: number;
    itemSize?: number;
}
interface Encoding {
    length: number;
    records: Map<number, Uint32Array>;
    payloads: Map<number, Payload>;
    materials: OpenPBRMaterial[];
    textureOrder: Texture[];
    materialRanges: MaterialRange[];
    environment?: EnvironmentMapSource;
    background?: EnvironmentMapSource;
}
class LayoutChanged extends Error {}
class Words {
    chunks: {at: number; data: Uint32Array}[] = [];
    records: Map<number, Uint32Array>;
    payloads = new Map<number, Payload>();
    length = 0;
    materials: OpenPBRMaterial[] = [];
    textureOrder: Texture[] = [];
    materialRanges: MaterialRange[] = [];
    environment?: EnvironmentMapSource;
    background?: EnvironmentMapSource;
    constructor(readonly previous?: Encoding) { this.records = new Map(); }
    reserve(length: number) {
        const at = this.length, old = this.previous?.records.get(at);
        const data = old?.length === length ? old.slice() : new Uint32Array(length);
        if (length) {this.records.set(at, data); this.chunks.push({at, data});}
        this.length += length;
        return {at, u: data, f: new Float32Array(data.buffer)};
    }
    append(data: ArrayLike<number>, floats = false, payload = false, reuse = true) {
        const at = this.length;
        if (payload) {
            this.payloads.set(at, {source: data, length: data.length});
            const old = this.previous?.payloads.get(at);
            if (reuse && old?.source === data && old.length === data.length) {this.length += data.length; return at;}
        }
        let words: Uint32Array;
        if (floats && data instanceof Float32Array || !floats && data instanceof Uint32Array)
            words = new Uint32Array(data.buffer, data.byteOffset, data.length);
        else { words = new Uint32Array(data.length); (floats ? new Float32Array(words.buffer) : words).set(data); }
        if (!payload && ArrayBuffer.isView(data)) words = words.slice();
        this.chunks.push({at, data: words}); this.length += words.length;
        if (!payload) this.records.set(at, words);
        return at;
    }
    instancePayload(owner: object, data: Float32Array, revision: number) {
        const old = this.previous?.payloads.get(this.length);
        if (old?.owner === owner && old.revision === revision && old.source === data && old.length === data.length)
            return this.reusePayload(data.length);
        const at = this.append(data, true, true, false);
        this.payloads.set(at, {source:data, length:data.length, owner, revision});
        return at;
    }
    bytes(data: Uint8Array, payload = false) {
        const at = this.length, length = Math.ceil(data.byteLength / 4);
        if (payload) {
            this.payloads.set(at, {source: data, length});
            const old = this.previous?.payloads.get(at);
            if (old?.source === data && old.length === length) {this.length += length; return at;}
        }
        const aligned = data.byteOffset % 4 === 0 && data.byteLength % 4 === 0;
        const words = aligned ? new Uint32Array(data.buffer, data.byteOffset, length) : new Uint32Array(length);
        if (!aligned) new Uint8Array(words.buffer).set(data);
        this.chunks.push({at, data: words}); this.length += length;
        if (!payload) this.records.set(at, words);
        return at;
    }
    // The source and revision match. Retain the range without walking it.
    reusePayload(length: number) {
        const at = this.length, old = this.previous?.payloads.get(at);
        if (!old || old.length !== length) throw new LayoutChanged();
        this.payloads.set(at, old); this.length += length; return at;
    }
    reuseMaterial(range: MaterialRange) {
        for (const {at,data} of range.records) this.records.set(at,data);
        this.length = range.end;
        this.materialRanges.push(range);
    }
    recordMaterial(start: number, firstChunk: number) {
        this.materialRanges.push({start,end:this.length,records:this.chunks.slice(firstChunk)});
    }
    snapshot(): Encoding {
        return {length: this.length, records: this.records, payloads: this.payloads,
            materials: this.materials, textureOrder: this.textureOrder, materialRanges: this.materialRanges,
            environment: this.environment, background: this.background};
    }
    finish() {
        if (this.length > NONE) throw new Error('Scene exceeds the SDK descriptor word limit');
        const u = new Uint32Array(this.length);
        for (const {at, data} of this.chunks) u.set(data, at);
        return u;
    }
    fullParts(): Uint8Array[] {
        if (this.length > NONE) throw new Error('Scene exceeds the SDK descriptor word limit');
        return fullPacketParts(this.length, this.chunks.slice().sort((a,b)=>a.at-b.at).map(chunk=>chunk.data));
    }
    deltaSpans(replica?: DescriptorReplica): WordSpan[] {
        if (this.length !== this.previous?.length) throw new LayoutChanged();
        const spans: WordSpan[] = [];
        for (const {at, data} of this.chunks) {
            const old = this.previous?.records.get(at);
            if (!data.length) continue;
            if (replica && this.payloads.has(at)) {
                for (const span of replica.changedPayload(at, data)) spans.push(span);
            } else if (!old || old.length !== data.length) spans.push({at,data});
            else for (const span of changedWordSpans(old,data,at)) spans.push(span);
        }
        return spans.sort((a,b)=>a.at-b.at);
    }

}
export function cameraWords(camera: Camera) {
    const u = new Uint32Array(32), f = new Float32Array(u.buffer);
    u[0] = Number(camera.projection === 'orthographic');
    f.set([camera.fov, camera.near, camera.far, camera.left, camera.right, camera.bottom, camera.top, camera.zoom, camera.fStop, camera.focusDistance, camera.sensorHeight, camera.metersPerUnit], 1);
    f.set(camera.transform, 16);
    return u;
}
export type ImagePixels = (image: Texture['image']) => Uint8Array;
export type SkyResolver = (source: ProceduralEnvironmentSource) => Promise<EnvironmentMapSource>;
export class NativeSceneEncoder {
    private committed?: Encoding;
    private detector = new SceneChangeDetector();
    reset() {this.committed = undefined; this.detector.reset();}
    acceptClear() {this.committed = undefined; this.detector.commit();}
    detect(scene: Scene) { return this.detector.detect(scene); }
    async prepare(scene: Scene, camera: Camera, size: [number, number], changes = this.detect(scene)) {
        let w: Words, spans: WordSpan[] | undefined;
        // Replacing a geometry or attribute can invalidate the scene tracker
        // while preserving the descriptor layout. Check every payload boundary
        // before retaining offsets in that case.
        const checkLayout = changes.meshes === 'full' && !changes.membershipOnly && !changes.added.length &&
            this.committed?.records.get(0)?.[H.MESH_COUNT] === scene.meshes.length;
        if (this.committed && (changes.meshes !== 'full' || checkLayout)) {
            try {w = await this.build(scene, camera, size, this.committed, changes); spans = w.deltaSpans(this.replica);}
            catch (error) {if (!(error instanceof LayoutChanged)) throw error; w = await this.build(scene, camera, size);}
        } else {w = await this.build(scene, camera, size);}
        const snapshot = w.snapshot();
        const geometries=[...new Set(scene.meshes.map(mesh=>mesh.geometry))].flatMap((geometry,index)=>{const ref=hostGeometries.get(geometry);return ref?[{index,model:ref.model,id:ref.id}]:[];});
        const textures=snapshot.textureOrder.flatMap((texture,index)=>{const ref=hostTextures.get(texture);return ref?[{index,model:ref.model,id:ref.id}]:[];});
        const cameraOffset = w.records.get(0)![H.CAMERA_OFFSET];
        const cameraRecord = w.records.get(cameraOffset)!;
        return {
            ...descriptorUpdate(w.length, spans, () => w.fullParts(), {at: cameraOffset, data: cameraRecord}),
            refs:{geometries,textures},
            accept: () => {this.committed = snapshot; this.detector.commit();}
        };
    }
    async encode(scene: Scene, camera: Camera, size: [number, number]): Promise<Uint32Array> {
        return (await this.build(scene, camera, size)).finish();
    }
    private pixels = new WeakMap<object, {
        image: object;
        version: number;
        pixels: Uint8Array | Float32Array;
    }>();
    private graphs = new WeakMap<OpenPBRMaterial, {graph: NonNullable<OpenPBRMaterial['graph']>; revision: number; normalized: ReturnType<typeof normalizeGraph>; ir: ReturnType<typeof flattenGraph>}>();
    private canonicalPixels = new WeakMap<Texture, Map<string, {raw: Uint8Array | Float32Array; linear: boolean; data: Uint8Array | Float32Array}>>();
    private skyCache = new Map<string, Promise<EnvironmentMapSource>>();
    constructor(private sky: SkyResolver, private imagePixels?: ImagePixels, private ids: 'scene' | 'ordered' = 'scene', private replica?: DescriptorReplica) { }
    private readPixels(texture: Texture): Uint8Array | Float32Array {
        const cached = this.pixels.get(texture);
        if (cached?.image === texture.image && cached.version === texture.version)
            return cached.pixels;
        const image = texture.image;
        let pixels: Uint8Array | Float32Array;
        if (isTextureDataSource(image))
            pixels = image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray
                ? new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength)
                : image.data instanceof Float32Array ? new Float32Array(image.data.buffer, image.data.byteOffset, image.data.length) : Float32Array.from(image.data);
        else if (this.imagePixels)
            pixels = this.imagePixels(image);
        else
            throw new Error('Native scene textures require decoded image pixels');
        this.pixels.set(texture, { image, version: texture.version, pixels });
        return pixels;
    }
    private async build(scene: Scene, camera: Camera, size: [number, number], previous?: Encoding, changes?: SceneChanges): Promise<Words> {
        const w = new Words(previous), header = w.reserve(H.WORDS), h = header.u;
        h.fill(0);
        const geometries = [...new Set(scene.meshes.map(mesh => mesh.geometry))];
        const materials = [...new Set(scene.meshes.flatMap(mesh => mesh.materials))] as OpenPBRMaterial[];
        w.materials = materials;
        if (previous && (materials.length !== previous.materials.length || materials.some((m,i) => m !== previous.materials[i]))) throw new LayoutChanged();
        const geometryIds = new Map(geometries.map((g,i) => [g,i])), materialIds = new Map(materials.map((m,i) => [m,i]));
        const lights = scene.lights.filter(light => light.type !== 'AmbientLight' && light.type !== 'EnvironmentLight');
        const textures: {
            texture: Texture;
            pixels: Uint8Array | Float32Array;
        }[] = [];
        const textureIds = new Map<Texture, Map<string, number>>();
        const textureId = (texture: Texture | undefined, color = false) => {
            if (!texture)
                return NONE;
            const usage = color ? 'color' : 'data';
            let ids = textureIds.get(texture);
            if (!ids)
                textureIds.set(texture, ids = new Map());
            const old = ids.get(usage);
            if (old !== undefined)
                return old;
            const raw = hostTextures.has(texture) ? EMPTY_PIXELS : this.readPixels(texture);
            let pixels = raw;
            // The descriptor has implicit sRGB bytes / linear floats for color slots. Canonicalize
            // each use separately so a shared color+data image preserves both meanings.
            const linear = texture.colorSpace ? texture.colorSpace === 'linear' : pixels instanceof Float32Array;
            let cache = this.canonicalPixels.get(texture);
            if (!cache) this.canonicalPixels.set(texture, cache = new Map());
            const cached = cache.get(usage);
            if (cached?.raw === raw && cached.linear === linear) pixels = cached.data;
            else if (color && linear && !(pixels instanceof Float32Array))
                pixels = Float32Array.from(pixels, v => v / 255);
            else if (color && !linear && pixels instanceof Float32Array)
                pixels = pixels.map((v, i) => i % 4 === 3 ? v : v <= .04045 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4));
            cache.set(usage, {raw, linear, data:pixels});
            const id = textures.length;
            textures.push({ texture, pixels });
            ids.set(usage, id);
            return id;
        };
        const graphData = materials.map(material => {
            if (!material.graph)
                return;
            let cached = this.graphs.get(material);
            if (cached?.graph !== material.graph || cached.revision !== material.graph.revision) {
                const normalized = normalizeGraph(material.graph);
                cached = {graph:material.graph, revision:material.graph.revision, normalized, ir:flattenGraph(normalized)};
                this.graphs.set(material,cached);
            }
            const {normalized,ir} = cached;
            const slots = normalized.parameters.map(value => value instanceof Texture ? textureId(value, true) : NONE);
            for (let i = 0; i < slots.length; i++)
                if (slots[i] !== NONE)
                    ir.parameters[i * 4] = i;
            return { normalized, ir, slots };
        });
        for (const material of materials)
            for (const property of properties)
                if (property.type === 'texture')
                    textureId(material[property.key as keyof OpenPBRMaterial] as Texture | undefined, colorMaps.has(property.key));
        for (const light of lights)
            if (light.type === 'RectLight')
                textureId(light.texture as Texture | undefined);
        w.textureOrder = textures.map(entry => entry.texture);
        if (previous && (w.textureOrder.length !== previous.textureOrder.length || w.textureOrder.some((t,i) => t !== previous.textureOrder[i]))) throw new LayoutChanged();
        const resolve = async (source: EnvironmentSource) => {
            if (!('sky' in source))
                return source;
            const key = JSON.stringify(source);
            let pending = this.skyCache.get(key);
            if (!pending) {
                pending = this.sky(source);
                this.skyCache.set(key, pending);
                if (this.skyCache.size > 3)
                    this.skyCache.delete(this.skyCache.keys().next().value!);
                void pending.catch(() => this.skyCache.delete(key));
            }
            return pending;
        };
        const env = !changes?.lights && previous?.environment ? previous.environment : await resolve(generateEnvMapFromSceneComponents(scene.lights.filter(l => l.type === 'AmbientLight'), scene.lights.filter(l => l.type === 'EnvironmentLight')));
        const hasEnvironmentContribution = env.data.some((value, index) => index % 4 !== 3 && value !== 0);
        const environment = hasEnvironmentContribution ? env : undefined;
        w.environment = environment;
        const background = scene.background;
        const envId = environment ? textures.length : -1;
        if (environment)
            textures.push({ texture: new Texture(environment), pixels: environment.data instanceof Float32Array ? environment.data : Float32Array.from(environment.data) });
        let backgroundId = envId;
        if (background && !Array.isArray(background)) {
            const source = generateBackgroundMapFromSceneBackground(background);
            if (!source)
                throw new Error('Native background requires decoded RGBA pixels');
            const map = !changes?.background && previous?.background ? previous.background : await resolve(source);
            w.background = map;
            backgroundId = textures.length;
            textures.push({ texture: new Texture(map), pixels: map.data instanceof Float32Array ? map.data : Float32Array.from(map.data) });
        }
        h[H.VERSION] = VERSION.SCENE;
        h[H.WIDTH] = size[0];
        h[H.HEIGHT] = size[1];
        h[H.GEOMETRY_COUNT] = geometries.length;
        h[H.MESH_COUNT] = scene.meshes.length;
        h[H.MATERIAL_COUNT] = materials.length;
        h[H.LIGHT_COUNT] = lights.length;
        h[H.TEXTURE_COUNT] = textures.length;
        const gs = w.reserve(geometries.length * G.WORDS), ms = w.reserve(scene.meshes.length * MESH.WORDS), mats = w.reserve(materials.length * M.WORDS), ts = w.reserve(textures.length * T.WORDS), ls = w.reserve(lights.length * L.WORDS);
        h[H.GEOMETRY_OFFSET] = gs.at;
        h[H.MESH_OFFSET] = ms.at;
        h[H.MATERIAL_OFFSET] = mats.at;
        h[H.TEXTURE_OFFSET] = ts.at;
        h[H.LIGHT_OFFSET] = ls.at;
        h[H.CAMERA_OFFSET] = w.append(cameraWords(camera));
        geometries.forEach((g, i) => {
            const o = i * G.WORDS;
            gs.u.fill(0,o,o+G.WORDS);
            const retained=hostGeometries.get(g);
            if(retained){gs.u[o+G.VERTEX_COUNT]=retained.vertices;gs.u[o+G.INDEX_COUNT]=retained.indices;return;}
            gs.u[o + G.VERTEX_COUNT] = g.position.array.length / g.position.itemSize;
            gs.u[o + G.INDEX_COUNT] = g.indices.array.length;
            for (const [key, field] of [['position', G.POSITION], ['indices', G.INDICES], ['normal', G.NORMAL], ['uv', G.UV], ['uv1', G.UV1], ['color', G.COLOR], ['tangent', G.TANGENT], ['materialIndex', G.MATERIAL_INDEX]] as const) {
                const attr = g[key];
                if (!attr)
                    continue;
                const n = key === 'tangent' ? 4 : key === 'color' || key === 'position' || key === 'normal' ? 3 : key === 'uv' || key === 'uv1' ? 2 : 1;
                const count = attr.array.length / attr.itemSize;
                const topology = key === 'indices' || key === 'materialIndex';
                const revision = topology ? g.topologyVersion : g.version;
                const old = previous?.payloads.get(w.length);
                if (previous && changes?.meshes === 'full' && (old?.field !== field || old.length !== count * n)) throw new LayoutChanged();
                if (old && old.owner === g && old.field === field && old.itemSize === attr.itemSize &&
                    old.source === attr.array && old.revision === revision) {
                    gs.u[o + field] = w.reusePayload(count * n);
                    continue;
                }
                const values = attr.itemSize === n ? attr.array : Array.from({ length: count * n }, (_, j) => j % n < attr.itemSize ? attr.array[Math.floor(j / n) * attr.itemSize + j % n] : 1);
                gs.u[o + field] = w.append(values, !topology, true, false);
                w.payloads.set(gs.u[o + field], {source:attr.array, length:values.length, revision, owner:g, field, itemSize:attr.itemSize});
            }
        });
        scene.meshes.forEach((mesh, i) => { const o = i * MESH.WORDS; ms.u[o + MESH.GEOMETRY] = geometryIds.get(mesh.geometry)!; ms.u[o + MESH.MATERIAL] = materialIds.get(mesh.materials[0] as OpenPBRMaterial)!; ms.f.set(mesh.transform, o + MESH.TRANSFORM); ms.u[o + MESH.FLAGS] = Number(!mesh.visible); ms.u[o + MESH.MATERIAL_COUNT] = mesh.materials.length; ms.u[o + MESH.MATERIAL_TABLE] = w.append(mesh.materials.map(m => materialIds.get(m as OpenPBRMaterial)!)); });
        h[H.MESH_AOV_IDS] = w.append(scene.meshes.map((m,i) => this.ids === 'ordered' ? i + 1 : m.aovId));
        h[H.MATERIAL_AOV_IDS] = w.append(materials.map((m,i) => this.ids === 'ordered' ? i + 1 : m.aovId));
        if (scene.meshes.some(m => m.instanceData)) {
            const batches = w.reserve(scene.meshes.length * 4);
            h[H.BATCH_OFFSET] = batches.at;
            scene.meshes.forEach((mesh, i) => { const data = mesh.instanceData, o = i * 4; batches.u[o] = data?.count ?? NONE; if (data) {
                // Moving the parent also appears in changes.transforms, but
                // leaves the local instance matrices untouched.
                batches.u[o + 1] = w.instancePayload(mesh, data.transforms, data.transformsVersion);
                if (data.colors)
                    batches.u[o + 2] = w.instancePayload(mesh, data.colors, data.colorsVersion);
            } });
        }
        const appendGraph = (graph: NonNullable<typeof graphData[number]>) => {
            const record = w.reserve(GRAPH.WORDS), u = record.u, ir = graph.ir;
            u[GRAPH.VERSION] = ir.version;
            for (const [data, count, offset, stride, floats] of [[ir.nodes, GRAPH.NODE_COUNT, GRAPH.NODES, 5, false], [ir.inputs, GRAPH.INPUT_COUNT, GRAPH.INPUTS, 5, false], [ir.terminal, GRAPH.TERMINAL_COUNT, GRAPH.TERMINALS, 3, false], [ir.parameters, GRAPH.PARAMETER_COUNT, GRAPH.PARAMETERS, 4, true], [graph.slots, GRAPH.TEXTURE_COUNT, GRAPH.TEXTURES, 1, false]] as const) {
                u[count] = data.length / stride;
                u[offset] = data.length ? w.append(data, floats) : 0;
            }
            const ids = w.reserve(graph.normalized.nodes.length * 2);
            u[GRAPH.AUTHOR_IDS] = ids.at;
            graph.normalized.nodes.forEach((node, j) => { const text = new TextEncoder().encode(node.id); ids.u[j * 2] = w.bytes(text); ids.u[j * 2 + 1] = text.length; });
            return record.at;
        };
        materials.forEach((material, i) => {
            const start = w.length;
            const old = previous?.materialRanges[i];
            if (previous && !changes?.materials.includes(material)) {
                if (!old || old.start !== start) throw new LayoutChanged();
                w.reuseMaterial(old); return;
            }
            const firstChunk = w.chunks.length;
            const o = i * M.WORDS;
            mats.u.fill(0,o,o+M.WORDS);
            for (const [key, field] of [['baseColor', M.BASE_COLOR], ['specularRoughness', M.ROUGHNESS], ['baseMetalness', M.METALNESS], ['transmissionWeight', M.TRANSMISSION], ['specularIor', M.IOR], ['emissionColor', M.EMISSION_COLOR], ['emissionLuminance', M.EMISSION_LUMINANCE], ['coatWeight', M.COAT_WEIGHT], ['coatRoughness', M.COAT_ROUGHNESS], ['geometryOpacity', M.OPACITY]] as const) {
                const value = material[key];
                mats.f.set(typeof value === 'number' ? [value] : value, o + field);
            }
            mats.u[o + M.THIN_WALLED] = Number(material.geometryThinWalled);
            ['map', 'normalMap', 'metallicRoughnessMap', 'emissiveMap'].forEach((key, k) => mats.u[o + M.MAP + k] = textureId(material[key as keyof OpenPBRMaterial] as Texture | undefined, colorMaps.has(key)));
            const extensions = w.reserve(properties.length * 4);
            mats.u[o + M.EXTENSION_COUNT] = properties.length;
            mats.u[o + M.EXTENSION_OFFSET] = extensions.at;
            properties.forEach((p, j) => {
                const at = j * 4;
                extensions.u[at] = p.id;
                const value = material[(aliases[p.key] ?? p.key) as keyof OpenPBRMaterial];
                if (p.type === 'texture')
                    extensions.u[at + 1] = textureId(value as Texture | undefined, colorMaps.has(p.key));
                else if (p.type === 'bool')
                    extensions.u[at + 1] = Number(value);
                else if (p.type === 'enum')
                    extensions.u[at + 1] = ('values' in p ? p.values : [])!.indexOf(value as never);
                else
                    extensions.f.set(p.key === 'displacementStepSize' && value === 0 ? [Math.abs(material.displacementScale) > 1e-6 ? Math.abs(material.displacementScale) / 32 : .01] : typeof value === 'number' ? [value] : value as number[], at + 1);
            });
            const graph = graphData[i];
            if (graph) mats.u[o + M.GRAPH] = appendGraph(graph);
            w.recordMaterial(start,firstChunk);
        });
        const pixelOffsets = new Map<Uint8Array | Float32Array, number>();
        textures.forEach(({ texture, pixels }, i) => { const o = i * T.WORDS; ts.u[o + T.WIDTH] = texture.image.width; ts.u[o + T.HEIGHT] = texture.image.height; ts.u[o + T.STORAGE] = Number(pixels instanceof Float32Array); let offset = pixelOffsets.get(pixels); if (offset === undefined) {
            offset = pixels instanceof Float32Array ? w.append(pixels, true, true) : w.bytes(pixels, true);
            pixelOffsets.set(pixels, offset);
        } ts.u[o + T.PIXELS] = offset; ts.u[o + T.FLIP_Y] = Number(texture.flipY); ts.u[o + T.UV_CHANNEL] = texture.uvChannel; ts.f.set(texture.uvScale, o + T.UV_SCALE); ts.f.set(texture.uvOffset, o + T.UV_OFFSET); ts.u[o + T.WRAP_S] = textureWrapIndex(texture.wrapS); ts.u[o + T.WRAP_T] = textureWrapIndex(texture.wrapT); ts.u[o + T.UDIM] = Number(!!texture.udim); });
        lights.forEach((light, i) => {
            const o = i * L.WORDS;
            ls.u.fill(0,o,o+L.WORDS);
            ls.u[o + L.TYPE] = ['RectLight', 'SphereLight', 'DirectionalLight', 'SpotLight', 'DiskLight', 'CylinderLight'].indexOf(light.type);
            ls.f.set(light.color, o + L.COLOR);
            ls.f[o + L.INTENSITY] = light.intensity;
            ls.f.set(light.transform, o + L.TRANSFORM);
            if (light.type === 'RectLight') {
                ls.f.set(light.size, o + L.SIZE);
                ls.f[o + L.SPREAD_OR_OUTER] = light.spread;
                ls.u[o + L.TEXTURE] = light.texture ? textureId(light.texture as Texture) + 1 : 0;
            }
            if (light.type === 'DirectionalLight')
                ls.f[o + L.SIZE] = light.angularDiameter;
            if (light.type === 'SphereLight' || light.type === 'SpotLight')
                ls.f[o + L.SIZE] = light.radius;
            if (light.type === 'DiskLight' || light.type === 'CylinderLight') {
                ls.f[o + L.RADIUS] = light.radius;
                ls.u[o + L.NORMALIZE] = Number(light.normalize);
            }
            if (light.type === 'SpotLight') {
                ls.f[o + L.HEIGHT_OR_INNER] = light.innerAngle;
                ls.f[o + L.SPREAD_OR_OUTER] = light.outerAngle;
                const ies = light.iesProfile;
                if (ies) {
                    const text = new TextEncoder().encode(`IESNA:LM-63-2002\nTILT=NONE\n1 1 1 ${ies.verticalAngles.length} ${ies.horizontalAngles.length} 1 1 0 0 0\n1 1 0\n${ies.verticalAngles.join(' ')}\n${ies.horizontalAngles.join(' ')}\n${ies.candelaValues.join(' ')}\n`);
                    ls.u[o + L.IES_OFFSET] = w.bytes(text);
                    ls.u[o + L.IES_BYTES] = text.length;
                }
            }
            if (light.type === 'CylinderLight') {
                ls.f[o + L.LENGTH] = light.length;
                ls.u[o + L.TREAT_AS_LINE] = Number(light.treatAsLine);
            }
        });
        h[H.ENVIRONMENT_TEXTURE] = envId + 1;
        h[H.BACKGROUND_TEXTURE] = Array.isArray(background) ? 0 : backgroundId + 1;
        header.f.set(Array.isArray(background) ? background : [0, 0, 0, 1], H.BACKGROUND_COLOR);
        const envLight = scene.lights.find(light => light.type === 'EnvironmentLight');
        if (envLight?.type === 'EnvironmentLight') {
            if (envLight.cameraGraph && !envLight.radianceGraph) throw Error('cameraGraph requires radianceGraph');
            for (const [port, graph] of [[H.ENVIRONMENT_GRAPH, envLight.radianceGraph], [H.CAMERA_GRAPH, envLight.cameraGraph]] as const) {
                if (!graph) continue;
                const normalized = normalizeGraph(graph);
                h[port] = appendGraph({normalized, ir: flattenGraph(normalized), slots: []});
            }
            if (envLight.radianceGraph && background === undefined) {
                h[H.BACKGROUND_TEXTURE] = 0;
                h[H.QUALITY_FLAGS] |= 4;
            }
        }
        const transform = envLight?.type === 'EnvironmentLight' ? envLight.transform : undefined;
        const yaw = transform ? Math.atan2(transform[8], transform[10]) : 0;
        const described = background && !Array.isArray(background) && 'type' in background ? background : undefined;
        const bgYaw = described?.type === 'GroundedSkybox' ? described.rotation ?? 0 : described?.type === 'Equirect' && described.transform ? Math.atan2(described.transform[8], described.transform[10]) : background === undefined ? yaw : 0;
        h[H.ENVIRONMENT_SETTINGS] = w.append([1, yaw, background === undefined ? 1 : described?.intensity ?? 1, bgYaw], true);
        if (described?.type === 'GroundedSkybox')
            h[H.GROUNDED_BACKGROUND] = w.append([described.height, described.radius, described.groundHeight ?? 0, ...described.center ?? [0, 0], 0], true);
        const volumes = encodeNativeVolumes(scene.volumes);
        h[H.VOLUMES] = volumes ? w.append(volumes) : 0;
        h[H.LENGTH] = w.length;
        return w;
    }
}
