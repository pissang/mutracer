import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NativeSceneEncoder, cameraWords } from '../../native/src/scene-descriptor';
import { DescriptorReplica, rawDescriptorUpdate, joinDescriptorParts } from '../../native/src/descriptor-transport';
import { Camera, Geometry, Mesh, InstancedMesh, OpenPBRMaterial, Texture, MaterialGraph, RectLight, EnvironmentLight, AmbientLight, SphereLight, SpotLight, DiskLight, CylinderLight } from '../../src/main';
import { HEADER as H, MATERIAL as M, GEOMETRY as G, TEXTURE as T, LIGHT as L } from '../../native/src/layout';
import { decodeMaterial, decodeGeometry, decodeTexture } from '../../native/src/scene-records';
import { Attribute } from '../../src/scene/Geometry';
import properties from '../../native/schemas/material-properties.json';
const encoder = () => new NativeSceneEncoder(async () => { throw Error('unexpected sky'); });
function fixture() {
    const geometry = new Geometry({ position: new Attribute(new Float32Array([-1, 0, 0, 1, 0, 0, 0, 1, 0]), 3), uv: new Attribute(new Float32Array([0, 0, 1, 0, .5, 1]), 2) });
    const material = new OpenPBRMaterial({ baseColor: [.2, .4, .8], specularRoughness: .23, shadowCatcher: true });
    const texture = new Texture({ width: 1, height: 1, data: new Uint8Array([64, 128, 255, 255]) });
    texture.colorSpace = 'linear';
    material.map = texture;
    material.roughnessMap = texture;
    const mesh = new Mesh(geometry, material);
    mesh.aovId = 42;
    material.aovId = 73;
    return { scene: { meshes: [mesh], lights: [new EnvironmentLight({ map: new Texture({ width: 1, height: 1, data: new Float32Array([1, 2, 3, 1]) }) }), new RectLight({ size: [2, 3] })] }, camera: new Camera({ projection: 'perspective' }), geometry, material };
}
function save(name: string, words: Uint32Array) { const dir = process.env.MUTRACER_WEBVIEW_DESCRIPTOR_FIXTURES; if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name + '.bin'), new Uint8Array(words.buffer));
} }
describe('native scene descriptor boundary', () => {
    it('omits absent and zero-contribution environments while preserving independent backgrounds', async () => {
        const camera = new Camera({ projection: 'perspective' });
        const noEnvironment = { meshes: [], lights: [] };
        const absent = await encoder().encode(noEnvironment, camera, [32, 32]);
        expect(absent[H.ENVIRONMENT_TEXTURE]).toBe(0);
        expect(absent[H.BACKGROUND_TEXTURE]).toBe(0);
        expect(absent[H.TEXTURE_COUNT]).toBe(0);

        noEnvironment.lights = [new AmbientLight({ color: [0, 0, 0] })];
        const zeroEnvironment = await encoder().encode(noEnvironment, camera, [32, 32]);
        expect(zeroEnvironment[H.ENVIRONMENT_TEXTURE]).toBe(0);
        expect(zeroEnvironment[H.TEXTURE_COUNT]).toBe(0);

        noEnvironment.background = [0.25, 0.5, 0.75, 1];
        const colorBackground = await encoder().encode(noEnvironment, camera, [32, 32]);
        expect(colorBackground[H.BACKGROUND_TEXTURE]).toBe(0);
        expect(Array.from(new Float32Array(colorBackground.buffer).slice(H.BACKGROUND_COLOR, H.BACKGROUND_COLOR + 4))).toEqual([0.25, 0.5, 0.75, 1]);

        const backgroundMap = new Texture({ width: 1, height: 1, data: new Uint8Array([20, 40, 60, 255]) });
        noEnvironment.background = backgroundMap;
        const textureBackground = await encoder().encode(noEnvironment, camera, [32, 32]);
        expect(textureBackground[H.ENVIRONMENT_TEXTURE]).toBe(0);
        expect(textureBackground[H.BACKGROUND_TEXTURE]).toBe(1);
        expect(textureBackground[H.TEXTURE_COUNT]).toBe(1);
    });
    it('keeps nonzero environment lighting in the descriptor', async () => {
        const scene = { meshes: [], lights: [new AmbientLight({ color: [0.2, 0.4, 0.6] })] };
        const words = await encoder().encode(scene, new Camera({ projection: 'perspective' }), [32, 32]);
        expect(words[H.ENVIRONMENT_TEXTURE]).toBe(1);
        expect(words[H.BACKGROUND_TEXTURE]).toBe(1);
        expect(words[H.TEXTURE_COUNT]).toBe(1);
    });
    it('sends a full descriptor when environment contribution crosses zero and keeps object IDs stable', async () => {
        const { scene, camera } = fixture();
        const ambient = new AmbientLight({ color: [0, 0, 0] });
        scene.lights = [ambient];
        const enc = encoder();
        const prepare = async () => enc.prepare(scene, camera, [32, 32]);
        const initial = await prepare();
        expect(new Uint32Array(initial.parts[0].buffer, initial.parts[0].byteOffset)[1]).toBe(1);
        initial.accept();
        const meshIds = [42];
        const materialIds = [73];

        ambient.color = [1, 1, 1];
        const enabled = await prepare();
        expect(new Uint32Array(enabled.parts[0].buffer, enabled.parts[0].byteOffset)[1]).toBe(1);
        const enabledWords = await enc.encode(scene, camera, [32, 32]);
        expect(enabledWords[H.ENVIRONMENT_TEXTURE]).toBeGreaterThan(0);
        expect(Array.from(enabledWords.subarray(enabledWords[H.MESH_AOV_IDS], enabledWords[H.MESH_AOV_IDS] + 1))).toEqual(meshIds);
        expect(Array.from(enabledWords.subarray(enabledWords[H.MATERIAL_AOV_IDS], enabledWords[H.MATERIAL_AOV_IDS] + 1))).toEqual(materialIds);
        enabled.accept();

        ambient.color = [0, 0, 0];
        const disabled = await prepare();
        expect(new Uint32Array(disabled.parts[0].buffer, disabled.parts[0].byteOffset)[1]).toBe(1);
        const disabledWords = await enc.encode(scene, camera, [32, 32]);
        expect(disabledWords[H.ENVIRONMENT_TEXTURE]).toBe(0);
        expect(Array.from(disabledWords.subarray(disabledWords[H.MESH_AOV_IDS], disabledWords[H.MESH_AOV_IDS] + 1))).toEqual(meshIds);
        expect(Array.from(disabledWords.subarray(disabledWords[H.MATERIAL_AOV_IDS], disabledWords[H.MATERIAL_AOV_IDS] + 1))).toEqual(materialIds);
    });
    it('round trips geometry, every material property, shared color/data images and IDs through native decoders', async () => {
        const { scene, camera, geometry, material } = fixture(), words = await encoder().encode(scene, camera, [320, 192]), floats = new Float32Array(words.buffer), bytes = new Uint8Array(words.buffer);
        const textures = Array.from({ length: words[H.TEXTURE_COUNT] }, (_, i) => decodeTexture(bytes, words, floats, words[H.TEXTURE_OFFSET] + i * T.WORDS));
        const decoded = decodeMaterial(words, floats, words[H.MATERIAL_OFFSET], textures);
        for (const p of properties) {
            if (p.type === 'texture')
                continue;
            const key = p.key === 'opacity' ? 'geometryOpacity' : p.key === 'thinWalled' ? 'geometryThinWalled' : p.key;
            const value = p.key === 'displacementStepSize' ? Math.abs(material.displacementScale) / 32 : material[key as keyof OpenPBRMaterial];
            expect(JSON.stringify(decoded[key as keyof typeof decoded]), p.key).toBe(JSON.stringify(typeof value === 'number' ? Math.fround(value) : Array.isArray(value) ? value.map(Math.fround) : value));
        }
        const g = decodeGeometry(words, floats, words[H.GEOMETRY_OFFSET], undefined);
        expect(g.position.array).toEqual(geometry.position.array);
        expect(g.indices.array).toEqual(Uint32Array.from(geometry.indices.array));
        expect(words[words[H.MESH_AOV_IDS]]).toBe(42);
        expect(words[words[H.MATERIAL_AOV_IDS]]).toBe(73);
        expect(textures[0].pixels.data).toBeInstanceOf(Float32Array);
        expect(textures[1].pixels.data).toBeInstanceOf(Uint8Array);
        expect(words[H.LENGTH]).toBe(words.length);
        expect(words[H.GEOMETRY_OFFSET] + G.WORDS).toBe(words[H.MESH_OFFSET]);
        save('basic', words);
    });
    it('round trips analytic light radii in their versioned fields', async () => {
        const { scene, camera } = fixture();
        const lights = [
            new SphereLight({radius: .25}), new SpotLight({radius: .125, innerAngle: 12, outerAngle: 24}),
            new DiskLight({radius: .5, normalize: true}), new CylinderLight({radius: .375, length: 3, treatAsLine: true})
        ];
        const words = await encoder().encode({...scene, lights}, camera, [32, 32]);
        const floats = new Float32Array(words.buffer);
        const start = words[H.LIGHT_OFFSET];
        expect(lights.map((_, i) => floats[start + i * L.WORDS + L.SIZE])).toEqual([.25, .125, 0, 0]);
        expect(lights.map((_, i) => floats[start + i * L.WORDS + L.RADIUS])).toEqual([0, 0, .5, .375]);
        expect(words[start + 2 * L.WORDS + L.NORMALIZE]).toBe(1);
        expect(words[start + 3 * L.WORDS + L.TREAT_AS_LINE]).toBe(1);
        expect(floats[start + 3 * L.WORDS + L.LENGTH]).toBe(3);
    });
    it('preserves graph IR, UTF-8 author IDs, instances and camera lens data', async () => {
        const { scene, camera, material, geometry } = fixture();
        material.graph = new MaterialGraph({ nodes: [{ id: '颜色 🌈', category: 'constant', type: 'color3', inputs: { value: { type: 'color3', value: [.1, .3, .5] } } }], terminal: { baseColor: { node: '颜色 🌈' } } });
        scene.meshes = [new InstancedMesh(geometry, material, { count: 2, transforms: new Float32Array([...camera.transform, ...camera.transform]) })];
        camera.fStop = 2.8;
        camera.metersPerUnit = .01;
        const words = await encoder().encode(scene, camera, [320, 192]), f = new Float32Array(words.buffer);
        const decoded = decodeMaterial(words, f, words[H.MATERIAL_OFFSET], []);
        expect((decoded as unknown as {
            graph: {
                authorIds: string[];
            };
        }).graph.authorIds).toEqual(['颜色 🌈']);
        expect(words[H.BATCH_OFFSET]).toBeGreaterThan(0);
        expect(new Float32Array(cameraWords(camera).buffer)[9]).toBeCloseTo(2.8);
        expect(words[words[words[H.MATERIAL_OFFSET] + M.GRAPH]]).toBe(1);
        save('graph-instances', words);
    });
    it('applies incremental edits exactly like a fresh descriptor without resending geometry', async () => {
        const {scene, camera, geometry, material} = fixture(), enc = encoder();
        const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest();
        const replica = new DescriptorReplica(sha256);
        const check = async (delta?: boolean) => {
            const update = await enc.prepare(scene, camera, [320,192]);
            if (delta !== undefined) expect(update.full).toBe(!delta);
            const next = replica.apply(update.parts);
            const fresh = await encoder().encode(scene,camera,[320,192]);
            expect(next).toEqual(fresh);
            const reference = new DescriptorReplica(sha256);
            reference.apply(rawDescriptorUpdate(undefined, fresh).parts);
            expect(replica.fingerprint()).toEqual(reference.fingerprint());
            update.accept();
            return update.parts.reduce((n,p)=>n+p.byteLength,0);
        };
        await check(false);
        material.specularRoughness = .7;
        expect(await check(true)).toBeLessThan(128);
        scene.meshes[0].position = [1,2,3]; await check(true);
        scene.meshes[0].visible = false; await check(true);
        scene.lights[1].intensity = 7; await check(true);
        const texture = material.map!;
        (texture.image as {data:Uint8Array}).data[0] = 29; texture.markUpdated(); await check(true);
        material.graph = new MaterialGraph({nodes:[{id:'color',category:'constant',type:'color3',inputs:{value:{type:'color3',value:[.3,.4,.5]}}}],terminal:{baseColor:{node:'color'}}}); await check(false);
        material.graph.setInput('color','value',{type:'color3',value:[.1,.2,.3]}); await check(true);
        geometry.position.array[0] = -2; geometry.markUpdated(); await check(true);
        const instances = new InstancedMesh(geometry, material, {count:2, colors:new Float32Array([1,1,1,1,1,1])});
        scene.meshes = [instances]; await check(false);
        instances.transforms[12] = 3; instances.markTransformsUpdated(); await check(true);
        instances.colors![1] = .25; instances.markColorsUpdated(); await check(true);
        material.map = new Texture({width:1,height:1,data:new Uint8Array([2,3,4,255])}); await check(false);
        material.baseColor = [.9,.8,.7]; await check(true);
        scene.lights = []; await check(false);
        material.baseMetalness = .33; await check(true);
    });
    it('keeps a material edit packet bounded for a large geometry and image', async () => {
        const {scene,camera,material} = fixture(), enc = encoder();
        scene.meshes[0].geometry = new Geometry({position:new Attribute(new Float32Array(3 * 300000),3)});
        material.map = new Texture({width:1024,height:1024,data:new Uint8Array(1024*1024*4)});
        material.map.colorSpace = 'linear';
        const initial = await enc.prepare(scene,camera,[32,32]);
        expect(initial.parts.some(part => part.buffer === scene.meshes[0].geometry.position.array.buffer)).toBe(true);
        initial.accept();
        material.baseMetalness = .9;
        const edited = await enc.prepare(scene,camera,[32,32]);
        expect(new Uint32Array(edited.parts[0].buffer)[1]).toBe(0);
        expect(edited.parts.reduce((n,p)=>n+p.byteLength,0)).toBeLessThan(128);
    });
    it('shares ordered IDs, camera overrides, and materialized snapshots between transports', async () => {
        const {scene,camera,material} = fixture();
        const enc = new NativeSceneEncoder(async()=>{throw Error('unexpected sky');},undefined,'ordered');
        const local = new DescriptorReplica(), remote = new DescriptorReplica();
        const first = await enc.prepare(scene,camera,[32,32]);
        const initial = local.apply(first.parts); remote.apply(first.parts); first.accept();
        expect(initial[initial[H.MESH_AOV_IDS]]).toBe(1);
        camera.position = [1,2,3];
        const moved = await enc.prepare(scene,camera,[32,32]);
        expect(moved.cameraOnly).toBe(true);
        const expected = local.apply(moved.parts);
        moved.accept();
        // The remote camera message changes the pose independently of the descriptor.
        material.specularRoughness=.7;
        const edited = await enc.prepare(scene,camera,[32,32]);
        expect(edited.cameraOnly).toBe(false);
        expect(remote.apply(edited.withCamera())).toEqual(local.apply(edited.parts));
        expect(expected[expected[H.MATERIAL_AOV_IDS]]).toBe(1);
        edited.accept();
        enc.reset();
        const fresh = await enc.prepare(scene,camera,[32,32]);
        expect(fresh.full).toBe(true);
        expect(local.apply(fresh.parts)).toEqual(remote.apply(fresh.parts));
    });
    it('streams full descriptors as views without duplicating the payload', () => {
        const next = new Uint32Array([3, 7, 11, 19]);
        const {parts} = rawDescriptorUpdate(undefined, next);
        expect(parts[2].buffer).toBe(next.buffer);
        expect(Array.from(parts[2])).toEqual(Array.from(new Uint8Array(next.buffer)));
        expect(parts.reduce((n, p) => n + p.length, 0)).toBe(next.byteLength + 24);
    });
    it('encodes changed ranges and full replacements without losing trailing bytes', () => {
        function apply(old: Uint32Array | undefined, p: Uint8Array) { const u = new Uint32Array(p.buffer), next = u[1] ? new Uint32Array(u[2]) : old!.slice(); let at = 4; for (let i = 0; i < u[3]; i++) {
            const dst = u[at++], n = u[at++];
            next.set(u.subarray(at, at + n), dst);
            at += n;
        } return next; }
        const a = new Uint32Array(2048), b = a.slice();
        b[0] = 3;
        b[2000] = 6;
        const full = joinDescriptorParts(rawDescriptorUpdate(undefined, a).parts), delta = joinDescriptorParts(rawDescriptorUpdate(a, b).parts);
        expect(delta.byteLength).toBeLessThan(80);
        expect(apply(apply(undefined, full), delta)).toEqual(b);
        const shorter = new Uint32Array([3, 4]);
        expect(apply(b, joinDescriptorParts(rawDescriptorUpdate(b, shorter).parts))).toEqual(shorter);
    });
});

it('round trips analytic and modulated media through the native descriptor', async () => {
    const {readVolumes, sceneTraceUniform} = await import('../../native/src/volumes');
    const {packVolumes} = await import('../../src/renderer/volumeData');
    const {RAY_UNIFORM, VOLUME, VOLUME_TABLE, VOLUME_SHAPE} = await import('../../native/src/layout');
    const volume: import('../../src/main').SceneVolume = {
        bounds: {min: [-2,0,-1], max: [2,3,1]}, density: .125, color: [1,.5,0], anisotropy: -.999
    };
    const volumes: import('../../src/main').SceneVolume[] = [
        volume,
        {...volume, shape: 'ellipsoid', transform: [0,1,0,0, -2,0,0,0, 0,0,1,0, 0,4,0,1],
            heightFalloff: .25, noise: {size: [2,3,4]}, edgeFade: .5},
        {...volume, heightFalloff: 2, baseHeight: 0, noise: {size: [3,1,2], octaves: 6,
            coverage: .25, softness: 0, offset: [5,-2,1], warp: .75}}
    ];
    const scene = {meshes: [], lights: [], volumes};
    const words = await encoder().encode(scene, new Camera({projection: 'perspective'}), [8,8]);
    expect(words[H.VERSION]).toBe(9);
    const first = words[H.VOLUMES] + VOLUME_TABLE.DATA;
    expect(words[first + VOLUME.SHAPE]).toBe(VOLUME_SHAPE.BOX);
    expect(words[first + VOLUME.WORDS + VOLUME.SHAPE]).toBe(VOLUME_SHAPE.ELLIPSOID);
    for (let i = 0; i < volumes.length; i++) {
        const at = first + i * VOLUME.WORDS;
        expect([...words.subarray(at + VOLUME.RESERVED, at + VOLUME.WORDS)]).toEqual([0, 0, 0, 0]);
    }
    const decoded = readVolumes(words, new Float32Array(words.buffer));
    const flags = {};
    const rt = sceneTraceUniform(decoded, flags);
    expect(flags).toEqual({HAS_VOLUMES: true, HAS_VOLUME_NOISE: true});
    expect(rt.buffer.byteLength).toBe(RAY_UNIFORM.TRACKING_BYTES);
    expect(new Float32Array(rt.buffer, RAY_UNIFORM.VOLUME_RECORDS)).toEqual(packVolumes(volumes).data);
    expect(decoded[0].anisotropy).toBe(Math.fround(-.999));
    expect(decoded[1].baseHeight).toBeUndefined();
    expect(decoded[2].baseHeight).toBe(0);
    volume.transform = new Array(16).fill(0);
    await expect(encoder().encode(scene, new Camera({projection: 'perspective'}), [8,8])).rejects.toThrow(/affine/);
});

it('switches from the single box path to tracking for edge fade alone', async () => {
    const {readVolumes, sceneTraceUniform} = await import('../../native/src/volumes');
    const {RAY_UNIFORM} = await import('../../native/src/layout');
    const volume: import('../../src/main').SceneVolume = {
        bounds: {min: [-1,-1,-1], max: [1,1,1]}, density: .25
    };
    const camera = new Camera({projection: 'perspective'});
    const encode = encoder();
    const flags = {};
    async function trace(edgeFade: number) {
        const scene = {meshes: [], lights: [], volumes: [{...volume, edgeFade}]};
        const words = await encode.encode(scene, camera, [8,8]);
        return sceneTraceUniform(readVolumes(words, new Float32Array(words.buffer)), flags);
    }
    const box = await trace(0);
    expect(box.singleBox).toBe(true);
    expect(box.buffer.byteLength).toBe(RAY_UNIFORM.VOLUME_BYTES);
    const faded = await trace(.125);
    expect(faded.singleBox).toBe(false);
    expect(faded.buffer.byteLength).toBe(RAY_UNIFORM.TRACKING_BYTES);
    expect(flags).toEqual({HAS_VOLUMES: true, HAS_VOLUME_NOISE: true});
    expect((await trace(0)).singleBox).toBe(true);
    expect(flags).toEqual({HAS_VOLUMES: true});
});
