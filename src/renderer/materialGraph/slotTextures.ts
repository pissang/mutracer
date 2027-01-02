import {isCausticSpecular} from '../caustics.js';
import Texture, {isTextureDataSource} from '../../scene/Texture.js';
import type OpenPBRMaterial from '../../scene/OpenPBRMaterial.js';
import {isProceduralSkyImage} from '../../scene/skyParameters.js';
import {createCanvas} from '../../util/canvas.js';
import {normalizeGraph, type NormalizedGraph} from './normalize.js';
import {planDirectMaterial, type DirectMap} from './lower.js';

import {slotSources} from './slotSources.js';
export {slotTextureSource, slotTextureSources} from './slotSources.js';

/** A batch reads each opaque source once in the atlas's canvas color space. */
class ChannelCopy {
    private sources = new Map<Texture['image'], ImageData>();
    copy(source: Texture['image'], channels: number[]) {
        let input = this.sources.get(source);
        if (!input) {
            const canvas = createCanvas(source.width, source.height, true) as OffscreenCanvas;
            const context = canvas.getContext('2d', {willReadFrequently: true});
            if (!context) throw new Error('Texture channel copies require a 2D canvas.');
            context.drawImage(source as CanvasImageSource, 0, 0);
            input = context.getImageData(0, 0, source.width, source.height);
            this.sources.set(source, input);
        }
        const output = createCanvas(source.width, source.height, true) as OffscreenCanvas;
        const context = output.getContext('2d');
        if (!context) throw new Error('Texture channel copies require a 2D canvas.');
        const image = context.createImageData(source.width, source.height);
        for (let i = 0; i < input.data.length; i += 4) {
            // Resizing premultiplied images is not channel-linear. Keep alpha
            // images in the graph to avoid changing how they are filtered.
            if (input.data[i + 3] !== 255) throw new Error('Alpha image channel copies retain the graph');
            for (let c = 0; c < 4; c++) {
                const channel = channels[c];
                image.data[i + c] = channel === -2 ? 255 : channel === -1 ? 0 : input.data[i + channel];
            }
        }
        context.putImageData(image, 0, 0);
        return output;
    }
}

/** Cached image variants are independent of gains and sampler edits. The authored
 * Texture is never modified; its version/image invalidates all derived pixels. */
export class SlotTextures {
    private cache = new WeakMap<Texture, {image: Texture['image']; version: number; pixels: Map<string, Texture['image']>; samplers: Map<string, Texture>; rejected: Set<string>}>();
    private copier?: ChannelCopy;
    private capabilities = new WeakMap<OpenPBRMaterial, OpenPBRMaterial>();
    private overrides = new WeakMap<OpenPBRMaterial, Partial<OpenPBRMaterial>>();
    apply(material: OpenPBRMaterial, snapshot: OpenPBRMaterial) {
        const overrides = this.overrides.get(snapshot);
        if (!overrides) return snapshot;
        if (material.aovId === snapshot.aovId && (Object.keys(material) as (keyof OpenPBRMaterial)[]).every(key => key in overrides || Object.is(material[key], snapshot[key]))) return snapshot;
        const result = Object.assign(Object.create(Object.getPrototypeOf(material)), material, overrides) as OpenPBRMaterial;
        result.aovId = material.aovId;
        return result;
    }
    getCapabilities(material: OpenPBRMaterial) { return this.capabilities.get(material) ?? material; }
    finish() { this.copier = undefined; }
    private texture(source: Texture, map: DirectMap) {
        let cached = this.cache.get(source);
        if (!cached || cached.image !== source.image || cached.version !== source.version) {
            cached = {image: source.image, version: source.version, pixels: new Map(), samplers: new Map(), rejected: new Set()};
            this.cache.set(source, cached);
        }
        // Unused output components retain source bytes. Base color explicitly
        // ignores alpha, so no forced opaque channel/quantization is needed.
        const targets = ['map','normalMap','specularColorMap','fuzzColorMap'].includes(map.slot) ? [0,1,2] : map.slot === 'roughnessMap' ? [1] : map.slot === 'metalnessMap' ? [2] : ['specularWeightMap','fuzzRoughnessMap'].includes(map.slot) ? [3] : [0];
        const channels = map.channels.map((c, i) => targets.includes(i) ? c : i);
        if (!targets.includes(3)) channels[3] = -2;
        const channelKey = channels.join(',');
        if (cached.rejected.has(channelKey)) throw new Error('Unavailable channel copy');
        let image = cached.pixels.get(channelKey);
        if (!image) {
            if (channels.every((c, i) => c === i || i===3&&!targets.includes(3))) image = source.image;
            else if (isTextureDataSource(source.image)) {
                const input = source.image.data;
                const data = input.slice();
                for (let i = 0; i < data.length; i++) { const c = channels[i % 4]; data[i] = c === -2 ? (input instanceof Uint8Array || input instanceof Uint8ClampedArray ? 255 : 1) : c === -1 ? 0 : input[i - i % 4 + c]; }
                image = {...source.image, data};
            } else {
                try { image = (this.copier ??= new ChannelCopy()).copy(source.image, channels); }
                catch (error) { cached.rejected.add(channelKey); throw error; }
            }
            cached.pixels.set(channelKey, image);
        }
        const scale = map.transform.uvScale.map((v,i) => v * source.uvScale[i]) as [number,number];
        const offset = map.transform.uvOffset.map((v,i) => v * source.uvScale[i] + source.uvOffset[i]) as [number,number];
        const key = JSON.stringify([channelKey, scale, offset, map.transform.uvChannel, source.flipY, source.wrapS, source.wrapT, map.transform.colorSpace, map.slot === 'normalMap']);
        let texture = cached.samplers.get(key);
        if (!texture) {
            texture = new Texture(image);
            texture.version = source.version;
            Object.assign(texture, map.transform, {uvScale: scale, uvOffset: offset, flipY: source.flipY, wrapS: source.wrapS, wrapT: source.wrapT});
            if (map.slot === 'normalMap') texture.normalMapFrame = 'materialx';
            slotSources.add(texture);
            cached.samplers.set(key, texture);
        }
        return texture;
    }
    lower(material: OpenPBRMaterial, compiledSurface = false, graph?: NormalizedGraph): OpenPBRMaterial | undefined {
        const result = materialSlotPlan(material, compiledSurface, graph);
        if (!result) return;
        const {plan, sources, lowered} = result;
        lowered.aovId = material.aovId;
        const overrides: Partial<OpenPBRMaterial> = {...plan.values};
        try {
            for (const map of plan.maps) overrides[map.slot] = lowered[map.slot] = this.texture(sources.get(map.node)!, map);
        } catch { return; } // Preserve the graph on unavailable/failed image conversion.
        this.overrides.set(lowered, overrides);
        const weights = {coatWeightMap: 'coatWeight', transmissionMap: 'transmissionWeight', metalnessMap: 'baseMetalness'} as const;
        const fields = plan.maps.flatMap(map => map.slot in weights ? [weights[map.slot as keyof typeof weights]] : []);
        if (fields.length) {
            const capability = Object.assign(Object.create(Object.getPrototypeOf(lowered)), lowered) as OpenPBRMaterial;
            capability.aovId = lowered.aovId;
            for (const field of fields) capability[field] = 1;
            this.capabilities.set(lowered, capability);
        }
        return lowered;
    }
}

/** Pure classification shared by parameter updates and resource preparation. */
export function materialSlotPlan(material: OpenPBRMaterial, compiledSurface = false, graph?: NormalizedGraph) {
    if (!material.graph || material.uvProjection !== 'none') return;
    const normalized = graph ?? normalizeGraph(material.graph), images = new Map<string, {srgb: boolean; bounded: boolean}>(), sources = new Map<string, Texture>();
    for (const node of normalized.nodes) {
        if (node.category !== 'image' && node.category !== 'tiledimage') continue;
        const input = node.inputs.file;
        const source = input?.slot === undefined ? undefined : normalized.parameters[input.slot];
        if (!(source instanceof Texture) || source.udim || isProceduralSkyImage(source.image) || source.image.width <= 0 || source.image.height <= 0) continue;
        const data = isTextureDataSource(source.image) ? source.image.data : undefined;
        images.set(node.id, {bounded: !data || data instanceof Uint8Array || data instanceof Uint8ClampedArray, srgb: source.colorSpace ? source.colorSpace === 'srgb' : !data || data instanceof Uint8Array || data instanceof Uint8ClampedArray});
        sources.set(node.id, source);
    }
    const plan = planDirectMaterial(normalized, images, material);
    if (!plan) return;
    // A combined map would multiply the replacement scalar a second time.
    if (material.metallicRoughnessMap && ('specularRoughness' in plan.values || 'baseMetalness' in plan.values)) return;
    if ('baseColor' in plan.values && material.map && material.mapAlphaUsage !== 'opaque') return;
    if ('transmissionWeight' in plan.values &&
        (!material.thinWalled && material.transmissionDepth > 0 || material.map && material.mapAlphaUsage === 'transmission')) return;
    // Graph roughness overrides the earlier glTF conversion; an ordinary slot
    // feeds that conversion instead, so these contexts cannot share a slot.
    if ('specularRoughness' in plan.values && material.specularAnisotropy > 0 &&
        (material.specularAnisotropyModel === 'gltf' || material.anisotropyMap)) return;
    const lowered = Object.assign(Object.create(Object.getPrototypeOf(material)), material, plan.values) as OpenPBRMaterial;
    // Smooth casters use ordinary slots because caustic integrators cannot
    // query a compiled graph at arbitrary light vertices. Classify edits
    // with the same resolved values before choosing a texture-table update.
    if (compiledSurface && !isCausticSpecular(lowered)) return;
    return {plan, sources, lowered};
}
