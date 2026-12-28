import { Box3, Matrix4, PerspectiveCamera, Vector3, Quaternion, Scene as ThreeScene } from 'three';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { Camera, Mesh, Geometry, OpenPBRMaterial } from '../../src/main';
import { fromTHREEScene } from '../../src/three';
import { Attribute } from '../../src/scene/Geometry';
import {hostMaterials,hostThreeGeometries} from '../src/engine/nativeResources';
import {HEADER as H} from '../../native/src/layout';
import { cameraWords,NativeSceneEncoder } from '../../native/src/scene-descriptor';
import { NativeRenderHost, NativeRender } from '../src/engine/NativeRenderHost';
import { createCameraTargetReader } from '../src/engine/modelCamera';
import { changeNativeDevice, nativeWindowAction, notifyNativeViewportLayout } from '../src/engine/nativeCapabilities';
const viewerState = vi.hoisted(() => ({ settings: {denoise: false, denoiseWhileConverging: false,
    output: 'final', fStop: 0, previewEnabled: false, temporalPreview: false, keepTemporalPreview: false, previewHandoffSamples: 4} }));
vi.mock('../src/store', () => ({ useViewer: { subscribe: () => () => { }, setState: () => { },
    getState: () => ({ ui: {debug: true}, nativeRayReconstruction: false, settings: viewerState.settings }) } }));
const hosts: NativeRenderHost[] = [];
afterEach(() => { viewerState.settings.denoise = false; viewerState.settings.keepTemporalPreview = false; hosts.splice(0).forEach(h => h.dispose()); vi.unstubAllGlobals(); });
function setup(responses:Record<string,unknown>={}) {
    const commands: {
        command: string;
        args: Record<string, unknown>;
    }[] = [];
    let failCommit = false;
    vi.stubGlobal('ResizeObserver', class {
        observe() { }
        disconnect() { }
    });
    vi.stubGlobal('devicePixelRatio', 1);
    vi.stubGlobal('document', { baseURI: 'http://mutracer.localhost/index.html', documentElement: { dataset: {} } });
    const gpu = vi.fn(() => { throw Error('Browser GPU must not be initialized'); });
    vi.stubGlobal('navigator', { gpu: { requestAdapter: gpu } });
    const window = { ipc: { postMessage: (message: string) => { if (message.startsWith('~'))
                return; const request = JSON.parse(message); commands.push(request); queueMicrotask(() => window.mutracerNativeReceive?.(request.command === 'commit' && failCommit ? { id: request.id, error: 'rejected descriptor' } : { id: request.id, result: request.command === 'ready' ? { adapterName: 'Test native GPU', maxImageDimension: 8192, layout: 'overlay', hwrt: true, dlssRR: false, gpuSelection: false, hdrWindow: false, adapters: [], backend: 'hardware' } : responses[request.command]??null })); } }, mutracerNativeReceive: undefined as ((value: unknown) => void) | undefined };
    vi.stubGlobal('window', window);
    const canvas = Object.assign(new EventTarget(), {
        width: 96,
        height: 64,
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 96, height: 64 }),
    }) as HTMLCanvasElement;
    const uploads: Uint8Array[] = [];
    const host = new NativeRenderHost(canvas);
    hosts.push(host);
    host.upload = async (bytes) => { const parts = bytes instanceof Uint8Array ? [bytes] : bytes; const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const part of parts) { joined.set(part, at); at += part.length; } uploads.push(joined); return String(uploads.length); };
    host.camera = new Camera({ projection: 'perspective' });
    host.scene = { meshes: [new Mesh(new Geometry({ position: new Attribute(new Float32Array([-1, 0, 0, 1, 0, 0, 0, 1, 0]), 3) }), new OpenPBRMaterial())], lights: [] };
    return { host, canvas, commands, uploads, gpu, setFailure: (fail: boolean) => { failCommit = fail; } };
}
describe('native Engine boundary', () => {
    it('keeps only the OIDN preview and reports settled samples independently of final', () => {
        const {host} = setup();
        const preview = new NativeRender(host);
        const final = new NativeRender(host);
        host.previewId = preview.id;
        viewerState.settings.denoise = true;
        expect(preview.configuration().keepTemporalPreview).toBe(false);
        viewerState.settings.keepTemporalPreview = true;
        expect(preview.configuration().keepTemporalPreview).toBe(true);
        expect(final.configuration().keepTemporalPreview).toBe(false);
        viewerState.settings.denoise = false;
        expect(preview.configuration().keepTemporalPreview).toBe(false);
        for (const count of [0, 4, null]) {
            window.mutracerNativeReceive?.({event: 'state', value: {
                phase: count === 4 ? 'finished' : 'previewing', targets: {}, stationarySamples: count
            }});
            expect(host.stationarySamples).toBe(count ?? undefined);
        }
    });
    it('uses the master denoiser switch for native temporal preview', () => {
        const {host} = setup();
        const preview = new NativeRender(host);
        host.previewId = preview.id;
        expect(preview.configuration().denoiser).toBeNull();
        viewerState.settings.denoise = true;
        expect(preview.configuration()).toMatchObject({denoiser: {type: 'temporal'}, handoffSamples: 4});
    });
    it('adapts native temporal reconstruction from matching presentations and ignores stale feedback', () => {
        const {host} = setup();
        viewerState.settings.denoise = true;
        const preview = new NativeRender(host, {adaptiveResolution: {targetFrameMs: 40, minScale: 1 / 3}});
        host.previewId = preview.id;
        const initial = preview.configuration();
        expect(initial.settings.adaptiveResolution).toBe(false);
        const revision = () => (preview.configuration().denoiser as {previewRevision: string}).previewRevision;
        const first = revision();
        const send = (previewRevision: string, intervalMs: number, count: number) => {
            for (let i = 0; i < count; i++) window.mutracerNativeReceive?.({
                event: 'frame', value: {source: 'temporal', intervalMs, previewRevision}
            });
        };
        send(first, 39, 30);
        send(first, 800, 1);
        send(first, 39, 30);
        expect(revision()).toBe(first);
        send(first, 120, 35);
        const lower = preview.configuration();
        expect(lower.settings.resolutionScale).toBeLessThan(Number(initial.settings.resolutionScale));
        expect(lower.denoiser).toMatchObject({type: 'temporal', upscale: expect.any(Number)});
        const second = revision();
        expect(second).not.toBe(first);
        send(first, 120, 40);
        expect(revision()).toBe(second);
        preview.adaptiveResolution = {targetFrameMs: 100, minScale: 1 / 3};
        const retargeted = revision();
        expect(retargeted).not.toBe(second);
        send(retargeted, 20, 40);
        expect(preview.configuration().settings.resolutionScale).toBeGreaterThan(Number(lower.settings.resolutionScale));
        viewerState.settings.denoise = false;
        expect(preview.configuration().settings.adaptiveResolution).toEqual(preview.adaptiveResolution);
    });
    it('sizes the first temporal frame from the matching final sample and ignores late estimates', () => {
        const {host} = setup();
        viewerState.settings.denoise = true;
        const preview = new NativeRender(host, {adaptiveResolution: {targetFrameMs: 100, minScale: 1 / 3}});
        const final = new NativeRender(host, {resolutionScale: .5});
        host.previewId = preview.id;
        host.finalId = final.id;
        const scale = () => Number(preview.configuration().settings.resolutionScale);
        const revision = () => (preview.configuration().denoiser as {previewRevision: string}).previewRevision;
        const state = (previewRevision: string, frameTimeMs: number) => window.mutracerNativeReceive?.({
            event: 'state', value: {phase: 'converging', previewRevision, targets: {
                [final.id]: {samples: 8, aovSamples: 0, width: 48, height: 32, status: 'converging', denoising: false, frameTimeMs}
            }}
        });
        const initial = scale(), first = revision();
        state('stale', 120);
        state(first, 0);
        expect(scale()).toBe(initial);
        state(first, 110);
        const reduced = scale();
        expect(reduced).toBeLessThan(initial);
        expect(revision()).not.toBe(first);
        state(revision(), 500);
        expect(scale()).toBe(reduced);
        host.temporalCut++;
        expect(scale()).toBe(initial);
        state(first, 110);
        expect(scale()).toBe(initial);
        state(revision(), 10);
        expect(scale()).toBe(initial);
    });
    it('reacts to sustained initial presentation misses before a full decision window', () => {
        const {host} = setup();
        viewerState.settings.denoise = true;
        const preview = new NativeRender(host, {adaptiveResolution: {targetFrameMs: 100, minScale: 1 / 3}});
        host.previewId = preview.id;
        const initial = preview.configuration();
        const {previewRevision} = initial.denoiser as {previewRevision: string};
        const send = (intervalMs: number) => window.mutracerNativeReceive?.({
            event: 'frame', value: {source: 'temporal', intervalMs, previewRevision}
        });
        for (const ms of [450, 270, 112, 110]) send(ms);
        expect(preview.configuration().settings.resolutionScale).toBe(initial.settings.resolutionScale);
        send(111);
        expect(preview.configuration().settings.resolutionScale).toBeLessThan(Number(initial.settings.resolutionScale));
    });
    it('keeps headroom to interrupt caustics without changing the requested SDK budget', () => {
        const {host} = setup();
        viewerState.settings.denoise = true;
        const preview = new NativeRender(host, {
            timeBudgetMs: 100, caustics: {photonMapping: true, lightTracing: true},
            adaptiveResolution: {targetFrameMs: 100, minScale: 1 / 3}
        });
        host.previewId = preview.id;
        const initial = preview.configuration();
        const {previewRevision} = initial.denoiser as {previewRevision: string};
        for (let i = 0; i < 6; i++) window.mutracerNativeReceive?.({
            event: 'frame', value: {source: 'temporal', intervalMs: 95, previewRevision}
        });
        const next = preview.configuration();
        expect(next.settings.resolutionScale).toBeLessThan(Number(initial.settings.resolutionScale));
        expect(next.settings).toMatchObject({
            timeBudgetMs: 100, caustics: {photonMapping: true, lightTracing: true}
        });
        expect(next.denoiser).toMatchObject({type: 'temporal'});
    });
    it('forwards the updated preview frame budget with adaptive resolution to the native render', async () => {
        const {host, commands} = setup();
        const preview = new NativeRender(host, {timeBudgetMs: 100, adaptiveResolution: {targetFrameMs: 100, minScale: 1 / 3}});
        const final = new NativeRender(host);
        host.previewId = preview.id;
        host.finalId = final.id;
        await host.flush();
        preview.timeBudgetMs = 140;
        preview.adaptiveResolution = {targetFrameMs: 140, minScale: 1 / 3};
        await host.flush();
        const commits = commands.filter(command => command.command === 'commit' && command.args.settings);
        expect(commits[0].args.settings).toMatchObject({targets: expect.arrayContaining([
            expect.objectContaining({id: preview.id, settings: expect.objectContaining({timeBudgetMs: 100, adaptiveResolution: {targetFrameMs: 100, minScale: 1 / 3}})})
        ])});
        expect(commits.at(-1)?.args.settings).toMatchObject({targets: expect.arrayContaining([
            expect.objectContaining({id: preview.id, settings: expect.objectContaining({timeBudgetMs: 140, adaptiveResolution: {targetFrameMs: 140, minScale: 1 / 3}})}),
            expect.objectContaining({id: final.id, settings: expect.objectContaining({timeBudgetMs: 21})})
        ])});
    });
    it('forwards split viewport coordinates and Alt selection to the shared viewer', () => {
        const { host } = setup();
        const click = vi.fn();
        host.onViewportClick = click;
        for (const alt of [false, true]) {
            window.mutracerNativeReceive?.({ event: 'viewportClick', value: { x: 0.25, y: 0.8, alt } });
            expect(click).toHaveBeenLastCalledWith(0.25, 0.8, alt);
        }
    });
    it('uploads volume edits without resending render settings', async () => {
        const { host, commands, uploads } = setup();
        const render = new NativeRender(host);
        host.finalId = render.id;
        host.scene!.volumes = [{ bounds: { min: [-1,-1,-1], max: [1,1,1] }, density: 0.1 }];
        await host.flush();
        expect(new Uint32Array(uploads[0].buffer).subarray(6)[H.VOLUMES]).toBeGreaterThan(0);
        host.scene!.volumes = [];
        await host.flush();
        const commits = commands.filter(c => c.command === 'commit');
        expect(commits[0].args.settings).toMatchObject({ targets: [{ settings: { maxSamples: 2048 } }] });
        expect(commits[1].args.settings).toBeUndefined();
    });
    it('reports native presentations separately from samples and keeps GPU stages', async () => {
        const {host, commands} = setup();
        await host.flush();
        expect(commands.find(c => c.command === 'commit')?.args.settings).toMatchObject({debug: true});
        const listener = vi.fn();
        host.frames.on('frame', listener);
        const timing = {source: 'temporal', gpu: {totalMs: 10, pathTraceMs: 6, temporalMs: 1, denoiseMs: 2, presentMs: 1}};
        window.mutracerNativeReceive?.({event: 'timing', value: timing});
        expect(host.frameTiming).toEqual(timing);
        expect(listener).not.toHaveBeenCalled();
        window.mutracerNativeReceive?.({event: 'frame', value: {source: 'temporal', intervalMs: 17}});
        expect(listener).toHaveBeenCalledWith({source: 'temporal', intervalMs: 17});
    });
    it('suppresses the WebView context menu on the live native canvas', () => {
        const { host, canvas } = setup();
        const menu = () => new Event('contextmenu', { cancelable: true });
        expect(canvas.dispatchEvent(menu())).toBe(false);
        host.dispose();
        expect(canvas.dispatchEvent(menu())).toBe(true);
    });
    it('keeps context failure, sample counters and restart available through the native bridge', async () => {
        const {host, commands} = setup();
        const render = new NativeRender(host, {maxSamples: 256});
        await host.init();
        const errors = vi.fn();
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        host.on('error', errors);
        const message = 'GPU execution failed: MTLCommandBufferErrorDomain code 2; flight repair failed: retry limit reached';
        window.mutracerNativeReceive?.({event:'state', value:{phase:'error', targets:{[render.id]:{samples:32,aovSamples:0,width:724,height:744,status:'error',denoising:false}},diagnostics:{backend:'webgpu',adapterName:'Test native GPU',width:724,height:744,lastError:message}}});
        window.mutracerNativeReceive?.({event:'error', value:message});
        expect(host.phase).toBe('error');
        expect(render.status).toBe('error');
        expect(render.samples).toBe(32);
        expect(host.getDiagnostics()?.lastError).toBe(message);
        expect(errors).toHaveBeenCalledWith(expect.objectContaining({message}));
        await changeNativeDevice({});
        expect(commands.at(-1)).toMatchObject({command:'device',args:{}});
        logged.mockRestore();
    });
    it('commits a full scene once and sends camera-only edits without geometry or browser GPU work', async () => {
        const { host, commands, uploads, gpu } = setup();
        const render = new NativeRender(host, { maxSamples: 16 });
        host.finalId = render.id;
        await host.flush();
        expect(uploads).toHaveLength(1);
        expect(new Uint32Array(uploads[0].buffer)[1]).toBe(1);
        await host.flush();
        expect(uploads).toHaveLength(1);
        expect(commands.filter(c => c.command === 'commit')).toHaveLength(1);
        host.camera!.position = [1, 2, 3];
        await host.flush();
        expect(uploads).toHaveLength(1);
        expect(commands.filter(c => c.command === 'commit')).toHaveLength(2);
        expect(gpu).not.toHaveBeenCalled();
    });
    it('sends the authored pivot before the first drag and updates it when only visible bounds change', async () => {
        const {host, commands} = setup();
        const source = new PerspectiveCamera();
        source.position.set(3, 2, 8);
        host.camera!.position = [3, 2, 8];
        const mesh = host.scene!.meshes[0];
        const bounds = vi.fn(() => new Box3().setFromCenterAndSize(
            new Vector3(0, 1, mesh.visible ? -2 : -5), new Vector3(2, 2, 2)));
        host.getCameraTarget = createCameraTargetReader(() => source, new Vector3(), bounds);
        const commits = () => commands.filter(c => c.command === 'commit');
        await host.flush();
        expect(commits()[0].args.cameraTarget).toEqual([3, 2, -2]);
        await host.flush();
        host.camera!.fov += 1;
        await host.flush();
        mesh.materials[0].specularRoughness = .8;
        await host.flush();
        expect(bounds).toHaveBeenCalledTimes(1);

        const camera = Array.from(cameraWords(host.camera!));
        mesh.visible = false;
        await host.flush();
        expect(bounds).toHaveBeenCalledTimes(2);
        expect(commits().at(-1)?.args).toMatchObject({camera, cameraTarget: [3, 2, -5]});
        const count = commits().length;
        await host.flush();
        expect(commits()).toHaveLength(count);
    });
    it('does not echo a native target but sends target-only edits at the same camera pose', async () => {
        const {host, commands} = setup();
        const target = new Vector3();
        host.getCameraTarget = () => target.toArray();
        await host.flush();
        const words = Array.from(cameraWords(host.camera!));
        target.set(0, 0, -4);
        window.mutracerNativeReceive?.({event:'camera', value:{
            matrix: host.camera!.transform, target: target.toArray(), zoom: 1, words, revision: 3
        }});
        await host.flush();
        const commits = () => commands.filter(c => c.command === 'commit');
        expect(commits()).toHaveLength(1);
        for (const z of [-6, -4]) {
            target.z = z;
            await host.flush();
            expect(commits().at(-1)?.args).toMatchObject({camera: words, cameraTarget: [0, 0, z], cameraRevision: 3});
        }
        expect(commits()).toHaveLength(3);
    });
    it('keeps the original camera revision when a native drag arrives during a scene upload', async () => {
        const {host, commands} = setup();
        const target = new Vector3(0, 0, -2);
        host.getCameraTarget = () => target.toArray();
        const before = Array.from(cameraWords(host.camera!));
        vi.spyOn(host, 'upload').mockImplementationOnce(async () => {
            host.camera!.position = [1, 0, 0];
            target.x = 1;
            window.mutracerNativeReceive?.({event:'camera', value:{
                matrix: host.camera!.transform, target: target.toArray(), zoom: 1,
                words: Array.from(cameraWords(host.camera!)), revision: 1
            }});
            return '1';
        });
        await host.flush();
        await host.flush();
        const commits = commands.filter(c => c.command === 'commit');
        expect(commits).toHaveLength(1);
        expect(commits[0].args).toMatchObject({camera: before, cameraTarget: [0, 0, -2], cameraRevision: 0});
    });
    it('waits for the imported model geometry before replacing the previous scene',async()=>{
        const replies:Record<string,unknown>={};
        const {host,commands}=setup(replies);
        const descriptor=await new NativeSceneEncoder(async()=>{throw Error('Unexpected sky');}).encode(host.scene!,host.camera!,[96,64]);
        descriptor[H.TEXTURE_COUNT]=0;
        const manifest={id:7,document:{nodes:[{mesh:0}],scenes:[{nodes:[0]}]},descriptor:'compact',groundOffset:[0,0,0],warnings:[],materialNames:['Paint'],textures:[],
            geometries:[{min:[-1,0,0],max:[1,1,0],vertices:3,indices:0,uv:false,uv1:false}],meshes:[{node:0,name:'Triangle',geometry:0,material:0,first:0,count:1}]};
        replies.importGltf={id:7,manifest:'manifest',descriptor:'compact'};
        host.download=async key=>key==='manifest'?new TextEncoder().encode(JSON.stringify(manifest)).buffer:descriptor.buffer;
        const model=await host.loadHostModel({mainPath:'scene.glb',hostPath:'/scene.glb',files:[],base:''},()=>{},new AbortController().signal);
        await host.flush();
        expect(commands.filter(c=>c.command==='commit')).toHaveLength(0);
        const root=new ThreeScene();root.add(model.root);
        host.scene=fromTHREEScene(root,{convertMaterial:source=>hostMaterials.get(source),onMeshConverted:(mesh,source)=>{mesh.geometry=hostThreeGeometries.get(source.geometry)!.geometry;}});
        await host.flush();
        const commits=commands.filter(c=>c.command==='commit');
        expect(commits).toHaveLength(1);
        expect(commits[0].args.refs).toMatchObject({geometries:[{model:7,id:0,index:0}]});
        model.revoke();
    });
    it('acknowledges native camera updates without echoing them and sends inspector edits with their revision', async () => {
        const { host, commands } = setup();
        await host.flush();
        host.camera!.position = [2,3,4];
        host.camera!.lookAt([0,0,0]);
        const words = Array.from(cameraWords(host.camera!));
        window.mutracerNativeReceive?.({event:'camera',value:{matrix:host.camera!.transform,target:[0,0,0],zoom:1,words,revision:2}});
        await host.flush();
        expect(commands.filter(c=>c.command==='commit')).toHaveLength(1);
        // This is the same matrix -> inspector values -> matrix round trip as WebEngine.
        const matrix=new Matrix4().fromArray(host.camera!.transform),position=new Vector3(),rotation=new Quaternion(),scale=new Vector3();
        matrix.decompose(position,rotation,scale);
        host.camera!.transform=Float32Array.from(matrix.compose(position,rotation,scale).elements) as NonNullable<typeof host.camera>['transform'];
        await host.flush();
        expect(commands.filter(c=>c.command==='commit')).toHaveLength(1);
        host.camera!.fov += 1;
        await host.flush();
        const edits = commands.filter(c=>c.command==='commit');
        expect(edits).toHaveLength(2);
        expect(edits[1].args.cameraRevision).toBe(2);
        host.camera!.position = [5,6,7];
        await host.flush();
        expect(commands.filter(c=>c.command==='commit')).toHaveLength(3);
    });
    it('sends retained material deltas and retries a rejected scene with a complete descriptor', async () => {
        const { host, uploads, setFailure } = setup();
        await host.flush();
        host.scene!.meshes[0].materials[0].specularRoughness = .8;
        await host.flush();
        expect(new Uint32Array(uploads[1].buffer)[1]).toBe(0);
        expect(uploads[1].byteLength).toBeLessThan(uploads[0].byteLength);
        setFailure(true);
        host.scene!.meshes[0].materials[0].baseMetalness = 1;
        await expect(host.flush()).rejects.toThrow('rejected descriptor');
        setFailure(false);
        await host.flush();
        expect(new Uint32Array(uploads[3].buffer)[1]).toBe(1);
    });
    it('bounds binary requests and discards an interrupted upload', async () => {
        const { host } = setup();
        const requests: RequestInit[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: URL, init: RequestInit) => {
            requests.push(init); return { ok: true };
        }));
        const data = new Uint8Array(17 * 1024 * 1024);
        data[0] = 7; data[data.length - 1] = 9;
        await NativeRenderHost.prototype.upload.call(host, [data.subarray(0, 4), data.subarray(4)]);
        const bodies = requests.map(r => r.body as Uint8Array);
        expect(bodies.every(b => b.byteLength <= 8 * 1024 * 1024)).toBe(true);
        expect(bodies.reduce((n, b) => n + b.byteLength, 0)).toBe(data.length);
        expect(bodies[0][0]).toBe(7);
        expect(bodies.at(-1)!.at(-1)).toBe(9);
        expect(requests).toHaveLength(3);
        expect((requests[1].headers as Record<string, string>)['X-Mutracer-Offset']).toBe(String(8 * 1024 * 1024));
        vi.stubGlobal('fetch', vi.fn(async (_url: URL, init: RequestInit) => {
            requests.push(init); return { ok: init.method === 'DELETE', status: 400 };
        }));
        await expect(NativeRenderHost.prototype.upload.call(host, data)).rejects.toThrow('400');
        expect(requests.at(-1)?.method).toBe('DELETE');
    });
    it('keeps independent targets and publishes host sample counts and sizes', () => {
        const { host } = setup();
        const preview = new NativeRender(host, { maxSamples: 1, resolutionScale: .5 }), final = new NativeRender(host, { fallback: preview, maxSamples: 16 });
        const listener = vi.fn();
        final.on('sample', listener);
        window.mutracerNativeReceive?.({ event: 'state', value: { phase: 'converging', targets: { [final.id]: { samples: 4, aovSamples: 2, width: 96, height: 64, status: 'converging', denoising: false, frameTimeMs: 3 } } } });
        window.mutracerNativeReceive?.({event:'sample',value:{target:final.id,samples:4,isFirstFrame:false,frameTimeMs:3}});
        expect(final.samples).toBe(4);
        expect(preview.samples).toBe(0);
        expect(listener).toHaveBeenCalledWith({ samples: 4, isFirstFrame: false, frameTimeMs: 3 });
        expect(final.width).toBe(96);
    });
    it('forwards frameless window controls and tracks maximized/fullscreen state', async () => {
        const { host, commands } = setup();
        await host.init();
        await nativeWindowAction({ type: 'drag' });
        await nativeWindowAction({ type: 'minimize' });
        await nativeWindowAction({ type: 'toggleMaximize' });
        await nativeWindowAction({ type: 'resize', direction: 'southEast' });
        await nativeWindowAction({ type: 'close' });
        expect(commands.slice(-5).map(c => ({ command: c.command, args: c.args }))).toEqual([
            { command: 'windowDrag', args: {} },
            { command: 'windowMinimize', args: {} },
            { command: 'windowToggleMaximize', args: {} },
            { command: 'windowResize', args: { direction: 'southEast' } },
            { command: 'windowClose', args: {} }
        ]);
        window.mutracerNativeReceive?.({ event: 'windowState', value: { maximized: true, fullscreen: false } });
        expect(document.documentElement.dataset.nativeMaximized).toBe('true');
        expect(document.documentElement.dataset.nativeFullscreen).toBeUndefined();
        window.mutracerNativeReceive?.({ event: 'windowState', value: { maximized: false, fullscreen: true } });
        expect(document.documentElement.dataset.nativeMaximized).toBeUndefined();
        expect(document.documentElement.dataset.nativeFullscreen).toBe('true');
    });
    it('saves PNG targets directly on the host without binary round-trips', async () => {
        const { host, commands, uploads } = setup({ saveTarget: true });
        const render = new NativeRender(host, { maxSamples: 8 });
        host.finalId = render.id;
        await host.flush();
        const uploadsBefore = uploads.length;
        const download = vi.spyOn(host, 'download');
        const saved = await host.saveTargetImage(render, 'mutracer-scene-8spp.png');
        expect(saved).toBe(true);
        expect(uploads.length).toBe(uploadsBefore);
        expect(download).not.toHaveBeenCalled();
        expect(commands.at(-1)).toMatchObject({ command: 'saveTarget', args: { target: render.id, name: 'mutracer-scene-8spp.png' } });
    });
    it('syncs viewport bounds on layout notifications and deduplicates unchanged rectangles', () => {
        const { host, canvas, commands } = setup();
        let rect = { x: 10, y: 44, width: 400, height: 300 };
        canvas.getBoundingClientRect = () => rect as DOMRect;
        notifyNativeViewportLayout();
        notifyNativeViewportLayout();
        expect(commands.filter(c => c.command === 'viewport')).toHaveLength(1);
        expect(commands.find(c => c.command === 'viewport')?.args).toEqual({ x: 10, y: 44, width: 400, height: 300, dpr: 1 });
        rect = { x: 260, y: 44, width: 400, height: 300 };
        notifyNativeViewportLayout();
        expect(commands.filter(c => c.command === 'viewport')).toHaveLength(2);
        expect(commands.filter(c => c.command === 'viewport').at(-1)?.args).toEqual({ x: 260, y: 44, width: 400, height: 300, dpr: 1 });
        host.dispose();
    });
    it('keeps the native bridge of a host after an older host is disposed', async () => {
        const older = setup().host;
        await older.init();
        const { host, commands } = setup();
        await host.init();
        older.dispose();
        await expect(changeNativeDevice({ backend: 'software' })).resolves.toBeNull();
        expect(commands.at(-1)?.command).toBe('device');
        await expect(nativeWindowAction({ type: 'minimize' })).resolves.toBeNull();
        expect(commands.at(-1)?.command).toBe('windowMinimize');
    });
    it('keeps layout notifications for a host after an older host is disposed', () => {
        const older = setup().host;
        const { canvas, commands } = setup();
        older.dispose();
        let rect = { x: 10, y: 44, width: 400, height: 300 };
        canvas.getBoundingClientRect = () => rect as DOMRect;
        notifyNativeViewportLayout();
        rect = { x: 260, y: 44, width: 400, height: 300 };
        notifyNativeViewportLayout();
        expect(commands.filter(c => c.command === 'viewport').at(-1)?.args).toEqual({ x: 260, y: 44, width: 400, height: 300, dpr: 1 });
    });
    it('reports canvas moves that no layout notification announces', () => {
        vi.useFakeTimers();
        try {
            const { canvas, commands } = setup();
            canvas.getBoundingClientRect = () => ({ x: 120, y: 44, width: 400, height: 300 }) as DOMRect;
            vi.advanceTimersByTime(500);
            expect(commands.filter(c => c.command === 'viewport').at(-1)?.args).toEqual({ x: 120, y: 44, width: 400, height: 300, dpr: 1 });
        } finally { vi.useRealTimers(); }
    });
});
