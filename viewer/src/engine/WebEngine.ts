import { describeModel } from './describeModel';
import { disposeScene } from './disposeScene';
import { applyLens, createMaterialXBinding } from '../../../src/util/shot';
import { loadSketchModule, advanceTimeline, type SketchRuntime } from './sketchModule';
import { SketchLook, VIEWER_OWNED } from './sketchLook';
import { LightEditor, type LightValues } from './lightEditor';
import {createRenderEngine,createRender,createRenderLoop} from './renderRuntime';
import {createViewerHostAdapter, type ViewerHostAdapter} from './viewerHostAdapter';
import {ViewerBvhCache} from './bvhCache';
import {causticOptions} from '../caustics';
import { leavingDisplaySettings, presetSettings,presetStageSettings} from '../presetSettings';
import * as THREE from 'three';
import { ViewerOrbitControls } from './orbitControls';
import { FirstPersonNavigation, type NavigationInput, type NavigationMode } from './firstPersonNavigation';
import { bindViewportNavigationInput } from './viewportNavigationInput';
import { WalkSurface } from './walkSurface';
import {
  Engine, Render, RenderLoop, Sync, ProceduralSky, OpenPBRMaterial,
  type DisplaySettings, type MaterialGraph, type ConvergeOptions,
} from '@meimu/mutracer';
import { THREESync, fromTHREECamera } from '@meimu/mutracer/three';
import { VIEWER_AOVS, DEFAULT_SETTINGS, OIDN3_PREVIEW_AVAILABLE, autoGroundedSkybox, renderResolutionScale, resetSettings, setSettings, setUi, useViewer, showToast, writeHash, type LoadingState, type SketchAssets, type RenderPhase, type Settings, type TreeNode } from '../store';
import { Environment, loadHDR, parseHDR, type EquirectData } from './environment';
import { ENVIRONMENT_PRESETS, MODEL_PRESETS, environmentUrl } from './presets';
import {
  createProceduralModel, isHDRFile, loadModelFromFiles, loadModelFromURL, loadModelFromSource,
  isModelFile, type LoadedModel, type PathedFile
} from './loadModel';
import { MATERIAL_BASE, TEXTURE_KEYS, readMaterial, type MaterialValues, type TextureKey } from './materialParams';
import { isMaterialXDrop, materialDropTarget, type MaterialDropTarget } from './materialDrop';
import { MATERIALX_SAMPLES, materialXSampleFiles } from './materialxSamples';
// Keep the importer in the initial module graph: a tab can stay open across
// deployments that remove the previous build's lazily loaded chunks.
import { parseMaterialXGraph } from './materialxGraph';
import { findMaterialXHeights } from './materialxHeights';
import { loadGraphImages, loadMapImage, readMaterialXPackage, loadMaterialXDisplacement } from './materialxFiles';
import { parseMaterialX } from './materialx';


import { displacementHeightRange } from './displacementHeightRange';
import { downloadPolyHavenMap, polyHavenMaps, type TextureResolution } from './polyHaven';
import type { TextureSampling } from './modelCache';
import { clearMaterialEdits, clearModelCache, readModelCache, saveModelCache, type CachedModel } from './modelCache';
import { MaterialEditor, readPendingEdits, type PendingEdits } from './materialEditor';
import { disconnectGraphInput } from './materialGraphSummary';
import { cameraSettings, readCameraState, writeCameraState } from './cameraState';
import { readURLSettings, URL_SETTINGS_FIELDS } from '../urlSettings';
import { createCameraTargetReader, modelCameraPivot, readModelCamera } from './modelCamera';
import { pushHistory, recordGroup } from '../history';
import {hostMaterials,hostThreeGeometries} from './nativeResources';
import { groundModel } from './modelGrounding';
import type { SelectionOutline } from './selectionOutline';
import { DENOISER_FIELDS, getDenoiserOptions, temporalDenoiseEnabled } from './denoiserSettings';
import { buildStudioRig, createStudioAmbient, findStudioPreset } from './studio';
import { FOCUS_AREA_SIZE, focusPull, guessMetersPerUnit, pickFocusDepth } from './areaFocus';
import { formatForAgent, generateCode } from './codeSnippet';
import { EXR_MIME, exportExr } from './exrExport';
import { TemporalPreview, type TemporalPreviewConfig } from './temporalPreview';
import { temporalFrames, temporalUnavailable } from './temporalExport';
import { checkedFrames, orbitMatrix, renderSequence, type Motion, type VideoFormat, type VideoResult } from './animationExport';
import { FrameTiming } from './frameTiming';
import { TemporalHandoff } from './temporalHandoff';
import { PREVIEW_MIN_SCALE, StationaryPreview, TemporalPreviewResolution, temporalMotion,
  type TemporalChange } from './temporalPreviewPolicy';

import { DEFAULT_F_STOP, MATERIALX_IMPORT, type ExportFormat, type ExportOptions, type ViewerEngine, type ViewerEngineEvents, type PixelKind } from './ViewerEngine';

// The weights live at the server root: development serves the repository's
// copy there, `build:viewer` emits them at the root of dist-viewer/, and the
// site build (viewer under /viewer/) shares one copy with the examples.
const OIDN_WEIGHTS = new URL('/oidn/weights/', document.baseURI).href;
const get = useViewer.getState;
const set = useViewer.setState;
// Neither a background bake nor image decoding may overwrite a later choice.
const materialXImports = new WeakMap<object, Map<string, AbortController>>();

function cancelMaterialXImport(viewer: object, materialId: string) {
  const imports = materialXImports.get(viewer);
  imports?.get(materialId)?.abort();
  imports?.delete(materialId);
}


type ViewCamera = THREE.PerspectiveCamera | THREE.OrthographicCamera;
const isOrthographic = (camera: THREE.Object3D): camera is THREE.OrthographicCamera =>
  (camera as THREE.OrthographicCamera).isOrthographicCamera === true;


/** Autofocus waits this long after the view or the focus area last changed. */
const AUTOFOCUS_SETTLE_MS = 160;
/** Interval of continuous autofocus while the scene or the view keeps moving. */
const AUTOFOCUS_TRACK_MS = 280;


/**
 * Owns the MuTracer renderer, the Three.js source scene and the render loop.
 * Reads settings from the store and publishes stats, tree and selection to it;
 * it does not depend on React.
 */
export class WebEngine implements ViewerEngine {
  readonly engine: Engine;
  private hostAdapter?: ViewerHostAdapter;
  private get host(): ViewerHostAdapter {
    return (this.hostAdapter ??= createViewerHostAdapter(this.engine));
  }
  readonly preview: Render;
  readonly final: Render;
  readonly loop: RenderLoop;
  private readonly viewSync: Sync;
  private displayed?: Render;
  private frameTiming?: FrameTiming;
  private readonly canvas: HTMLCanvasElement;
  /** Web only: native meshes keep their geometry in the host. */
  private readonly outline: SelectionOutline | null;
  /** Final samples at the previous frame, to detect restarted accumulation. */
  private outlineSamples = 0;
  private readonly scene = new THREE.Scene();
  private readonly perspectiveCamera = new THREE.PerspectiveCamera(35, 1, 0.01, 1000);
  private readonly orthographicCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 1000);
  private controls: ViewerOrbitControls;
  private readonly navigation = new FirstPersonNavigation();
  private readonly navigationInput: ReturnType<typeof bindViewportNavigationInput>;
  private walkScene = false;
  private walkSurface?: WalkSurface;
  private navigationMoving = false;
  private readonly ground: THREE.Mesh;
  private readonly modelGroup = new THREE.Group();
  private readonly sky = new ProceduralSky({ time: get().settings.skyTime });
  private readonly environment = new Environment({ data: new Float32Array([0, 0, 0, 1]), width: 1, height: 1 });
  private modelEnvironment: Environment | null = null;
  /** The sketch's own environment and background while the viewer's lighting replaces them. */
  private sketchLook: SketchLook | null = null;
  private readonly studioAmbient = new Environment(createStudioAmbient());
  private readonly studioRig = new THREE.Group();
  private readonly nativeKey = new THREE.DirectionalLight();
  /** Lights the viewer adds; they move into a sketch's own scene while it is loaded. */
  private get viewerLights(): THREE.Object3D[] { return this.host.isNative ? [this.studioRig, this.nativeKey] : [this.studioRig]; }
  private sync: THREESync;
  private model: LoadedModel | null = null;
  private modelController?: AbortController;
  private modelCameras: ViewCamera[] = [];
  /** Objects hidden in the loaded file, restored by {@link resetAll}. */
  private hiddenAtLoad = new Set<string>();
  private polyHavenPicks = 0;
  private readonly lights = new LightEditor((id, restored) => {
    if (get().light?.id === id) set({ light: this.lights.describe(id) });
    // A sketch sets the lights it drives again.
    const sketch = this.model?.sketch;
    if (restored && sketch) { sketch.invalidate(); this.evaluateSketch(sketch, get().animation?.time ?? 0); }
  });
  private readonly materials = new MaterialEditor((materialId) => {
    // Show the material an undo or redo changed.
    if (get().selection.materialId === materialId) return;
    const meshId = this.materials.firstMesh(materialId);
    if (meshId) this.select(meshId, materialId);
  });
  private mixer: THREE.AnimationMixer | null = null;
  private action: THREE.AnimationAction | null = null;
  private settings: Settings;
  private raf = 0;
  private lastTime = 0;
  private lastPublish = 0;
  private sampleStart = 0;
  private lastSamples = 0;
  private lastSampleTime = 0;
  private needsResize = true;
  private loadToken = 0;
  private modelId: string | null = null;
  // Capture the incoming link before writeHash normalizes it or model loading
  // applies defaults. Consume once; later model selections retain their resets.
  private initialURLSettings: Partial<Settings> | undefined = readURLSettings();
  /** A link naming only an example asks for its own look, even when that example is cached. */
  private bareLink = false;
  /** The example shown before this page load, whose look the stored settings may still carry. */
  private cachedPresetId: string | null = null;
  private cameraSaveTimer: ReturnType<typeof setTimeout> | undefined;
  private envToken = 0;
  private envAbort?: AbortController;
  private dragging = false;
  private awaitingFirstSample = false;
  private sketchDirty = false;
  private temporal?: TemporalPreview;
  /** Set when temporal preview drives interaction; the loop then neither syncs nor previews. */
  private temporalActive = false;
  private readonly stationary = new StationaryPreview();
  private temporalChange?: TemporalChange;
  private readonly temporalResolution = new TemporalPreviewResolution();
  private temporalContinuation?: ReturnType<typeof setTimeout>;
  private readonly handoff: TemporalHandoff<Render, HTMLCanvasElement>;
  private materialXDefaults: Record<string, string> | null = null;
  private exporting = false;
  private exportAbort: AbortController | null = null;
  private denoiserUpdateTimer?: ReturnType<typeof setTimeout>;
  private denoiserUpdateToken = 0;
  private pickRequest = 0;
  /** Last viewport click, so quick repeated clicks climb to enclosing groups. */
  private lastClick: { mesh: string; selected: string; time: number } | null = null;
  private pickObjects = new Map<number, string>();
  private pickMaterials = new Map<number, string>();
  private pointerDown: { x: number; y: number } | null = null;
  /** Focus pull in progress; the settings hold its target only once it ends. */
  private pull: { from: number; to: number; start: number } | null = null;
  /** The current focus pull writes its target to the settings. */
  private writingFocus = false;
  private autofocusPending = true;
  private lastViewChange = 0;
  private lastAutofocus = 0;
  private focusQueryInFlight = false;
  private focusQueryVersion = 0;
  private manualFocus: { x: number; y: number } | null = null;
  private disposed = false;
  private readonly benchmark: boolean;
  private readonly unsubscribe: () => void;
  private readonly resizeObserver: ResizeObserver;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const benchmark=(window as Window&{mutracerBenchmark?:{target?:number}}).mutracerBenchmark;
    this.benchmark = !!benchmark;
    if(benchmark)setSettings({maxSamples:benchmark.target??16,previewEnabled:false,denoise:false,autoRotate:false,fStop:0,autoFocus:false,bounces:6,clamping:0},{record:false});
    else if((window as Window & {mutracerEvidence?:boolean}).mutracerEvidence)setSettings({maxSamples:16},{record:false});
    set({ navigationMode: 'orbit', navigationCaptured: false });
    this.settings = get().settings;
    this.engine = createRenderEngine(canvas);
    this.hostAdapter = createViewerHostAdapter(this.engine);
    this.engine._bvhCache = new ViewerBvhCache();
    this.outline = this.host.createSelectionOutline(canvas, this.modelGroup);
    this.preview = createRender(this.engine, {resolutionScale: .5, timeBudgetMs: this.settings.previewFrameBudgetMs,
      adaptiveResolution: {targetFrameMs: this.settings.previewFrameBudgetMs, minScale: PREVIEW_MIN_SCALE}, maxSamples: 1,
      bounces: 2, bevel: false, dispersionWavelengths: 1, directLightCandidates: 2});
    this.final = createRender(this.engine, {fallback: this.preview, batchSamples: true});
    if(benchmark)Object.assign(this.final,{directLightCandidates:2,bevel:false,dispersionWavelengths:1});
    this.engine.on('error', error => showToast(`Rendering failed: ${error.message}`, 'error'));

    this.scene.add(this.modelGroup);
    this.studioRig.name = 'Studio lights';
    this.studioRig.userData[VIEWER_OWNED] = true;
    this.scene.add(this.studioRig);
    this.nativeKey.userData[VIEWER_OWNED] = true;
    if (this.host.isNative) { this.nativeKey.name = 'Key light'; this.scene.add(this.nativeKey); }
    this.scene.environment = this.environment.texture;
    const groundMaterial = new THREE.MeshStandardMaterial({ color: 0x808080, roughness: 1 });
    groundMaterial.userData.mutracerShadowCatcher = true;
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), groundMaterial);
    this.ground.name = 'Ground';
    this.scene.add(this.ground);

    this.controls = this.createOrbitControls();
    this.navigationInput = bindViewportNavigationInput(canvas, {
      mode: () => get().navigationMode,
      accepts: code => !this.exporting && this.navigation.accepts(get().navigationMode, code),
      input: this.onNavigationInput,
      canCapture: () => get().navigationMode !== 'orbit' && !get().pickingFocus && !this.exporting,
      usesNativeCapture: () => this.host.usesNativePointerCapture(),
      captureNative: capture => this.host.capturePointer(capture),
      onCaptureChange: navigationCaptured => set({ navigationCaptured }),
      onCaptureError: () => showToast('Mouse capture unavailable. Drag to look.', 'warning')
    });
    this.bindHostViewport();
    this.camera.position.set(3, 2, 5);

    this.sync = this.createSync();
    const owner = this;
    this.viewSync = new class extends Sync {
      update() {
        if (this.engine.camera) this.engine.camera.copy(owner.lensCamera(owner.activeCamera(), owner.advanceFocus(performance.now())));
      }
      get active() { return !!get().animation?.playing || !!owner.model?.sketch?.behavior.active || owner.pull !== null || owner.navigationMoving; }
    }(this.engine);
    this.loop = createRenderLoop(this.engine, {preview: this.preview, final: this.final, sync: [this.sync, this.viewSync]});
    this.handoff = this.createHandoff();
    this.loop.select = ({changing}) => !this.handoff.waiting && this.interactivePreviewEnabled && changing
      ? 'preview' : 'final';
    this.applySettings(this.settings, null);
    void this.engine.init().then(info => {
      if (this.disposed) return;
      set({ backend: { name: this.host.backendName(info), adapter: shortAdapterName(info.adapterName) } });
      return this.updateDenoiser();
    }).catch(() => {});
    this.unsubscribe = useViewer.subscribe((state, prev) => {
      if (state.settings !== prev.settings) {
        const before = this.settings;
        this.settings = state.settings;
        this.applySettings(state.settings, before);
        this.scheduleCameraSave();
      }
      if (state.focusArea.x !== prev.focusArea.x || state.focusArea.y !== prev.focusArea.y) this.requestAutofocus();
    });

    this.resizeObserver = new ResizeObserver(() => { this.needsResize = true; });
    this.resizeObserver.observe(canvas.parentElement ?? canvas);
    canvas.addEventListener('pointerdown', this.onPointerDown, true);
    canvas.addEventListener('pointermove', this.onOrbitMove, true);
    canvas.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pagehide', this.saveCamera);
    window.addEventListener('pagehide', this.flushMaterials);

    this.raf = requestAnimationFrame(this.frame);
  }

  get previewResolution() {
    if (!this.interactivePreviewEnabled) return undefined;
    const {width, height} = this.temporalActive && this.temporal ? this.temporal.size : this.preview;
    const viewport = this.viewportSize;
    if (!width || !height || !viewport.width || !viewport.height) return undefined;
    // Measure the longer edge to minimize rounding error at small preview sizes.
    const scale = viewport.width >= viewport.height ? width / viewport.width : height / viewport.height;
    return {width, height, scale, output: this.temporalActive ? this.temporal?.outputSize : undefined};
  }
  get viewportSize() { const {width, height} = this.engine.display.canvas; return {width, height}; }
  get maxImageDimension() { return this.engine.info?.limits.maxTextureDimension2D ?? 8192; }
  getDiagnostics() { return this.engine.getDiagnostics(); }
  getFrameTiming() { return this.host.frameTiming?.() ?? this.frameTiming?.timing; }
  waitForMaterialGraphs(options?: import('@meimu/mutracer').WaitForMaterialGraphsOptions) {
    return this.engine.waitForMaterialGraphs(options);
  }
  readPixels(kind: PixelKind = 'hdr') { return (this.displayed ?? this.final).readPixels(kind); }
  on<K extends keyof ViewerEngineEvents>(event: K, listener: (value: ViewerEngineEvents[K]) => void): () => void {
    if (event === 'frame') {
      const push = listener as (value: ViewerEngineEvents['frame']) => void;
      const nativeFrame = this.host.subscribeFrame(push);
      if (nativeFrame) return nativeFrame;
      const timing = this.frameTiming ??= new FrameTiming(this.engine.display, this.preview, this.final);
      timing.listeners.add(push);
      return () => {
        timing.listeners.delete(push);
        if (!timing.listeners.size && this.frameTiming === timing && !this.temporalAvailable) {
          timing.dispose();
          this.frameTiming = undefined;
        }
      };
    }
    if (event === 'sample') {
      const push = listener as (value: ViewerEngineEvents['sample']) => void;
      const off = [this.preview.on('sample', push), this.final.on('sample', push)];
      return () => off.forEach(fn => fn());
    }
    if (event === 'error') return this.engine.on('error', listener as (error: Error) => void);
    return useViewer.subscribe((state, previous) => {
      if (event === 'stats' && state.stats !== previous.stats) (listener as (value: ViewerEngineEvents['stats']) => void)(state.stats);
      if (event === 'progress' && state.loading !== previous.loading) (listener as (value: ViewerEngineEvents['progress']) => void)(state.loading);
    });
  }

  dispose() {
    this.cancelExport();
    this.modelController?.abort();
    this.disposed = true;
    this.frameTiming?.dispose();
    this.frameTiming = undefined;
    ++this.denoiserUpdateToken;
    set({ oidnLoading: false });
    ++this.focusQueryVersion;
    clearTimeout(this.denoiserUpdateTimer);
    this.saveCamera();
    ++this.loadToken;
    this.cancelEnvironmentDownload();
    window.removeEventListener('pagehide', this.saveCamera);
    window.removeEventListener('pagehide', this.flushMaterials);
    this.materials.flush();
    cancelAnimationFrame(this.raf);
    clearTimeout(this.temporalContinuation);
    this.handoff.cancel();
    this.temporal?.dispose();
    this.unsubscribe();
    this.resizeObserver.disconnect();
    this.navigationInput.dispose();
    this.canvas.removeEventListener('pointerdown', this.onPointerDown, true);
    this.canvas.removeEventListener('pointermove', this.onOrbitMove, true);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.controls.dispose();
    this.clearModel();
    this.loop.dispose(); this.sync.dispose(); this.viewSync.dispose();
    this.outline?.dispose();
    this.environment.dispose();
    this.studioAmbient.dispose();
    this.engine.dispose();
  }

  // ---------------------------------------------------------------- loading

  openFiles() {
    this.host.openFiles({
      onHostModel: async (path) => { await this.loadHostPath(path); },
      onFiles: async (files) => { await this.loadFiles(files); },
      onError: (error) => showToast(`Could not open files: ${String(error)}`, 'error')
    });
  }

  private loadHostPath(path: string) {
    if (!this.host.isNative) return Promise.resolve(false);
    return this.load(
      path.split(/[\\/]/).pop()!,
      (progress, signal) => this.host.loadHostPath(path, progress, signal)!,
      { presetId: null, credit: null, sourceUrl: null }
    );
  }

  /** Explicit links win; otherwise reopen the sole cached model. */
  async loadInitialModel(presetId: string | null) {
    const initial = await this.host.takeInitialModel();
    if (initial?.kind === 'recovered') {
      const loaded = await this.loadPreset('spheres');
      showToast('The interface restarted after its content process stopped. The interrupted import was not reopened.', 'error');
      return loaded;
    }
    if (initial?.kind === 'model') {
      return this.load(
        initial.source.mainPath.split('/').pop()!,
        (progress, signal) => this.loadSource(initial.source, progress, signal),
        { presetId: null, credit: null, sourceUrl: null }
      );
    }
    const token = ++this.loadToken;
    // A sketch link only needs the previous preset to reset its display settings.
    const sketchLink = MODEL_PRESETS.some(p => p.id === presetId && p.format === 'sketch');
    const cached = await readModelCache(this.host.cachePathResolver(), sketchLink);
    if (token !== this.loadToken) return;
    this.bareLink = !!presetId && !Object.keys(this.initialURLSettings ?? {}).length;
    this.cachedPresetId = cached?.meta.presetId ?? null;
    if (sketchLink) return this.loadPreset(presetId!, true);
    // A scene built in code has no cached source; skip one whose example was removed.
    if (cached && (!presetId || cached.meta.presetId === presetId) && (cached.source || MODEL_PRESETS.some(p => p.id === cached.meta.presetId))) {
      const { meta } = cached;
      if (MODEL_PRESETS.some(p => p.id === meta.presetId && p.format === 'sketch')) return this.loadPreset(meta.presetId!, true);
      const loaded = await this.load(meta.name, (progress, signal) => cached.source
        ? this.loadSource(cached.source, progress, signal)
        : Promise.resolve(createProceduralModel(meta.presetId)), meta, cached, false);
      if (loaded || token + 1 !== this.loadToken) return;
      await clearModelCache();
      if (token + 1 !== this.loadToken) return;
      if (!meta.presetId && meta.sourceUrl) {
        return this.load(meta.name, (progress, signal) => loadModelFromURL(meta.sourceUrl!, progress, signal, this.modelBackend), meta, cached);
      }
    }
    return this.loadPreset(presetId ?? 'spheres', true);
  }

  /** A link edited in an open viewer: its settings apply and win over the defaults of the scene it names. */
  async openURL(presetId: string | null) {
    const url = readURLSettings();
    if (Object.keys(url).length) setSettings(url, { record: false });
    if (!presetId || presetId === get().model?.presetId) return;
    this.initialURLSettings = url;
    return this.loadPreset(presetId);
  }

  async loadPreset(id: string, restoreCamera = false) {
    const preset = MODEL_PRESETS.find((p) => p.id === id) ?? MODEL_PRESETS[0];
    const meta = { presetId: preset.id, credit: null, sourceUrl: preset.sourceUrl };
    const restored = restoreCamera ? { id: `preset:${preset.id}`, meta: { name: preset.name, ...meta } } : undefined;
    return this.load(preset.name, async (progress, signal, assets) => {
      if (preset.format === 'sketch') return loadSketchModule(preset.url!, progress, signal, assets);
      const model = preset.url ? await loadModelFromURL(preset.url, progress, signal, this.modelBackend) : createProceduralModel(preset.id);
      if (preset.category === 'research' && model.lighting) model.lighting.useByDefault = true;
      if (preset.camera) model.root.userData.mutracerCamera = preset.camera;
      return model;
    }, meta, restored);
  }

  /** Shows a model built in code (used by the thumbnail generator). */
  loadModel(model: LoadedModel) {
    return this.load(model.name, async () => model, { presetId: null, credit: null, sourceUrl: null });
  }

  loadUrl(url: string) {
    if (isHDRFile(url.split('?')[0])) return this.loadEnvironmentFromURL(url);
    return this.load(url.split('/').pop() || url, (progress, signal) => loadModelFromURL(url, progress, signal, this.modelBackend),
      { presetId: null, credit: null, sourceUrl: url });
  }

  async loadFiles(files: PathedFile[], drop?: { clientX: number; clientY: number }) {
    if (MATERIALX_IMPORT && isMaterialXDrop(files)) {
      const token = this.loadToken;
      const material = get().material;
      const selected = material ? { materialId: material.id, objectId: get().selection.objectId, name: material.name } : null;
      const hit = drop ? await this.pickMaterialTarget(drop.clientX, drop.clientY) : null;
      if (token !== this.loadToken) return;
      const target = materialDropTarget('viewport', hit, selected);
      if (!target) return showToast('Drop on an object or select a material first', 'error');
      if (hit) this.select(hit.objectId, hit.materialId);
      return this.importMaterialX(target.materialId, files);
    }
    const pbrt = files.some(f => /\.pbrt(?:\.gz)?$/i.test(f.path));
    if (pbrt) return this.load(files.find(f => /\.pbrt(?:\.gz)?$/i.test(f.path))!.file.name, (progress, signal) => loadModelFromFiles(files, progress, signal, this.modelBackend), { presetId: null, credit: null, sourceUrl: null });
    const hdr = files.find((f) => isHDRFile(f.path));
    if (hdr) {
      try {
        this.setEnvironmentData(parseHDR(await hdr.file.arrayBuffer()), 'custom');
      } catch (error) {
        showToast(`Could not read ${hdr.file.name}: ${(error as Error).message}`, 'error');
      }
    }
    if (!files.some((f) => isModelFile(f.path))) {
      if (!hdr) showToast(MATERIALX_IMPORT ? 'Drop a .glb, a .gltf with its files, an .hdr environment, or a MaterialX .mtlx or .zip'
        : 'Drop a .glb, a .gltf with its files, or an .hdr environment', 'error');
      return;
    }
    const main = files.find((f) => isModelFile(f.path))!;
    // Referenced HDRs also belong to the model's lighting and cached source.
    return this.load(main.file.name, (progress, signal) => loadModelFromFiles(files, progress, signal, this.modelBackend),
      { presetId: null, credit: null, sourceUrl: null });
  }

  private loadSource(source: import('./loadModel').ModelSource, progress: import('./loadModel').LoadProgress, signal: AbortSignal) {
    return this.host.loadHostModel(source, progress, signal)
      ?? loadModelFromSource(source, progress, signal, this.modelBackend);
  }

  private modelBackend = async () => this.engine.backend ?? (await this.engine.init()).backend;

  private async load(
    name: string,
    loader: (progress: (stage: LoadingState['stage'], loaded?: number, total?: number, label?: string) => void,
      signal: AbortSignal, assets: (value: SketchAssets | null) => void) => Promise<LoadedModel>,
    meta: { presetId: string | null; credit: string | null; sourceUrl: string | null },
    restored?: CachedModel,
    persist = true
  ) {
    this.modelController?.abort();
    const controller = new AbortController(); this.modelController = controller;
    const token = ++this.loadToken;
    this.awaitingFirstSample = false;
    this.resetNavigationInput();
    const preset = MODEL_PRESETS.find((preset) => preset.id === meta.presetId);
    const sketch = preset?.format === 'sketch';
    set({ loading: { name, sketch, stage: sketch ? 'module' : 'download', loaded: 0, total: 0 }, sketchAssets: null, toast: null });
    // Restore independent edits while the script and its dependencies are in flight.
    const sketchEdits = sketch && restored ? readPendingEdits(restored.id).catch(() => null) : undefined;
    let model: LoadedModel;
    try {
      model = await loader((stage, loaded = 0, total = 0, label) => {
        if (token === this.loadToken) set({ loading: { name, sketch, stage, loaded, total, label } });
      }, controller.signal, sketchAssets => {
        if (token === this.loadToken) set({ sketchAssets });
      });
      if (model.pbrt) name = model.name;
    } catch (error) {
      if (token !== this.loadToken) return;
      set({ loading: null });
      showToast(`Could not load ${name}: ${(error as Error).message}`, 'error');
      return false;
    }
    const id = restored?.id ?? (meta.presetId ? `preset:${meta.presetId}` : crypto.randomUUID());
    // Material edits survive reloads of the cached model; any other load replaces them.
    const edits = restored && token === this.loadToken ? await (sketchEdits ?? readPendingEdits(id)) : null;
    if (token !== this.loadToken) {
      model.revoke();
      if (model.sketch) disposeScene(model.root);
      return false;
    }
    model.name = name;
    this.saveCamera();
    this.materials.flush();
    this.modelId = null; // Fit must not overwrite the saved view before restoration.
    const previousLook = this.model?.sketch?.settings;
    this.setNavigationMode('orbit');
    this.walkScene = !!preset?.walk;
    this.setModel(model, edits);
    // Restored edits already hold the materials the user left.
    this.materialXDefaults = edits ? null : model.materialX ?? null;
    const cameraRestored = restored && !model.sketch ? this.restoreCamera(id) : false;
    // Use current credits when reopening a cached example.
    const modelMeta = preset ? {
      ...meta,
      credit: preset.license === 'CC0' ? null : preset.name === preset.credit ? preset.name : `${preset.name} · ${preset.credit}`,
      sourceUrl: preset.originalSceneUrl ?? preset.sourceUrl
    } : meta;
    // The catalog can supply viewer-only settings alongside the sketch's render defaults.
    const sceneSettings = { ...preset?.renderSettings, ...model.sketch?.settings };
    const researchScene = preset?.category === 'research';
    // A saved view marks a reopened scene, unless a bare link asks for the example itself.
    const reopened = cameraRestored && !this.bareLink;
    if (!reopened) {
      const previousId = get().model?.presetId ?? this.cachedPresetId;
      const previous = MODEL_PRESETS.find((preset) => preset.id === previousId);
      setSettings(leavingDisplaySettings({ ...previous?.renderSettings, ...previousLook }, sceneSettings, DEFAULT_SETTINGS), { record: false });
    }
    const presetPatch = presetSettings(meta.presetId, researchScene, reopened, DEFAULT_SETTINGS, this.initialURLSettings, sceneSettings);
    if (presetPatch) setSettings(presetPatch, { record: false });
    // Imports do not inherit a stage that belongs to the example they replace.
    const stage = preset?.stage;
    const leavingStage = !meta.presetId && !restored && MODEL_PRESETS.some((preset) => preset.id === get().model?.presetId && preset.stage);
    if (meta.presetId && !reopened || leavingStage) {
      setSettings(presetStageSettings(stage, DEFAULT_SETTINGS, this.initialURLSettings), { record: false });
    }
    if (!model.pbrt && !reopened) setSettings({ outputAspect: null }, { record: false });
    if (model.pbrt && !reopened) {
      const { bounces, samples, exposure, fStop, focusDistance } = model.pbrt.settings;
      setSettings({ bounces, maxSamples: samples, outputAspect: model.pbrt.settings.width / model.pbrt.settings.height, exposure, fStop, focusDistance, metersPerUnit: 1, autoFocus: false, groundShadow: false }, { record: false });
    }
    const authoredLighting = model.lighting?.available && model.lighting.useByDefault !== false;
    if (authoredLighting && !reopened) {
      set({ settings: { ...get().settings, lighting: 'environment', envId: 'model', envIntensity: 1, envRotation: 0,
        ...Object.fromEntries(Object.entries(this.initialURLSettings ?? {})
          .filter(([key]) => ['lighting', 'envId', 'envIntensity', 'envRotation'].includes(key))) } });
      // A pending custom HDRI can exist even when the selection was already 'model'.
      if (get().settings.envId === 'model') this.cancelEnvironmentDownload();
    } else if ((!model.lighting?.available || !reopened && !authoredLighting) && get().settings.envId === 'model') {
      set({ settings: { ...get().settings, envId: 'sky', envIntensity: 1, envRotation: 0 } });
    }
    if (this.walkScene) this.setNavigationMode('walk');
    this.initialURLSettings = undefined;
    this.bareLink = false;
    this.cachedPresetId = null;
    this.modelId = id;
    this.materials.modelId = id;
    if (!edits) void clearMaterialEdits();
    set({
      model: { name, ...modelMeta },
      loading: { name, sketch: !!model.sketch, stage: model.sketch ? 'firstFrame' : 'bvh', loaded: 0, total: 0 }
    });
    this.awaitingFirstSample = true;
    if (model.lighting?.warnings.length) showToast(model.lighting.warnings.join(' '), 'warning', [{ label: 'Details', onClick: () => setUi({ right: true, tab: 'environment' }) }]);
    if (model.pbrt?.warnings.length) showToast(`${model.pbrt.warnings.length} PBRT import warnings`, 'warning', [{ label: 'Details', onClick: () => setUi({ right: true, tab: 'environment' }) }]);
    writeHash(this.settings, meta.presetId);
    this.saveCamera();
    if (persist) {
      if (model.source || meta.presetId) await saveModelCache({ id, meta: { name, ...modelMeta }, source: model.source });
      else await clearModelCache();
    }
    return true;
  }

  private setModel(model: LoadedModel, edits: PendingEdits | null = null) {
    this.handoff.cancel();
    this.cutTemporalPreview();
    this.clearModel();
    this.model = model;
    if (this.outline) this.outline.root = this.modelRoot;
    if (model.lighting?.available) this.modelEnvironment = new Environment(model.lighting.environment ?? {
      width: 1, height: 1, data: new Float32Array([0, 0, 0, 1])
    });
    const root = model.root;
    this.materials.setModel(root, edits);
    this.lights.setModel(root);
    // Stand the model on the ground at the origin; keep its units.
    if (!model.sketch) {
      if (model.groundOffset) root.position.sub(new THREE.Vector3(...model.groundOffset));
      else groundModel(root);
      this.modelGroup.add(root);
    }
    root.updateMatrixWorld(true);
    this.hiddenAtLoad.clear();
    root.traverse((object) => { if (!object.visible) this.hiddenAtLoad.add(object.uuid); });

    const bounds = this.modelBounds();
    const radius = Math.max(bounds.getBoundingSphere(new THREE.Sphere()).radius, 1e-3);
    this.ground.scale.setScalar(radius * 12);
    const extent = bounds.getSize(new THREE.Vector3());
    set({ modelRadius: radius, lens: { ...get().lens, guessedMetersPerUnit: model.sketch ? 1 : guessMetersPerUnit(Math.max(extent.x, extent.y, extent.z)),
      sketchLens: 'sketch' } });
    this.pull = null;
    // Studio lights join a sketch's own scene, which the renderer reads.
    if (model.sketch) model.sketch.scene.add(...this.viewerLights);
    else this.requestAutofocus();
    this.applyStudioRig();
    this.applyBackground();

    const sketch = model.sketch;
    // Three.js caches the spherical basis at construction. Rebind before
    // creating the scene sync so gestures and damping use the same controls.
    const up = sketch?.camera.up.clone().normalize() ?? new THREE.Vector3(0, 1, 0);
    if (!this.controls.orbitUp.equals(up)) {
      this.controls.dispose();
      this.dragging = false;
      this.perspectiveCamera.up.copy(up);
      this.orthographicCamera.up.copy(up);
      this.controls = this.createOrbitControls();
      this.bindHostViewport();
    }
    this.modelCameras = sketch ? sketch.controls.cameras.map(() => sketch.camera) : [];
    if (!model.sketch) root.traverse((object) => {
      if ((object as THREE.PerspectiveCamera).isPerspectiveCamera || isOrthographic(object)) this.modelCameras.push(object as ViewCamera);
    });

    if (model.sketch) {
      setAspect(model.sketch.camera, this.viewAspect());
      const controls = model.sketch.controls;
      controls.notify = cameraIndex => {
        if (cameraIndex !== undefined) setSettings({ cameraIndex, autoRotate: false }, { record: false });
        set({ paused: false });
      };
      set({ animation: { kind: 'sketch', controls, ui: model.sketch.ui, clips: [model.name], clip: 0, playing: false, time: 0,
        duration: model.sketch.duration, speed: 1, loop: true }, pickingFocus: false });
    } else if (model.animations.length) {
      this.mixer = new THREE.AnimationMixer(root);
      this.selectClip(0);
    } else {
      set({ animation: null });
    }

    this.loop.removeSync(this.sync); this.sync.dispose();
    this.sync = this.createSync();
    if (!this.temporalActive) { this.loop.addSync(this.sync); this.loop.removeSync(this.viewSync); this.loop.addSync(this.viewSync); }
    this.resetView();
    set({
      ...describeModel(model),
      cameras: model.sketch?.controls.cameras ?? this.modelCameras.map((c, i) => c.name || `Camera ${i + 1}`),
      modelLighting: model.lighting ? { available: model.lighting.available, warnings: model.lighting.warnings } : null,
      selection: { objectId: null, materialId: null },
      material: null,
      light: null,
      selectionRect: null
    });
    sketch?.updates?.(error => {
      if (this.model !== model) return;
      if (error) return showToast(`Incomplete sketch: ${error.message}`, 'error');
      this.sketchDirty = true;
    });
  }

  private refreshSketch(model: LoadedModel) {
    // The next render tick runs THREESync and prepares changed static geometry.
    // Keep the current sync, accumulation, camera and edits for unchanged objects.
    const root = model.root;
    root.updateMatrixWorld(true);
    this.materials.register(root);
    set(describeModel(model));
    const { objectId, materialId } = get().selection;
    if (!objectId) return;
    const selected = root.getObjectByProperty('uuid', objectId) as THREE.Mesh | undefined;
    if (!selected) this.select(null);
    else if (materialId && selected.isMesh && !toArray(selected.material).some(m => m.uuid === materialId))
      this.select(objectId, null);
  }

  /** Uses the curated view, the first authored camera, or an automatic frame. */
  private resetView() {
    if (this.model?.sketch) return setSettings({ cameraIndex: this.model.sketch.controls.view, autoRotate: false }, { record: false });
    this.fit();
    const defaultCamera = this.model && readModelCamera(this.model.root.userData.mutracerCamera);
    if (defaultCamera) {
      useViewer.setState((s) => ({ settings: { ...s.settings, projection: 'perspective', fov: defaultCamera.fov, cameraIndex: -1 } }));
      this.perspectiveCamera.fov = defaultCamera.fov;
      this.perspectiveCamera.updateProjectionMatrix();
      this.lookAt(new THREE.Vector3(...defaultCamera.position), new THREE.Vector3(...defaultCamera.target));
    } else if (this.modelCameras.length) {
      setSettings({ cameraIndex: 0 }, { record: false });
    }
  }

  /**
   * Restores default lighting, render and camera settings, the loaded
   * materials and object visibility, and the initial view. Everything but
   * the camera is one undo step.
   */
  resetAll() {
    materialXImports.get(this)?.forEach(request => request.abort());
    materialXImports.get(this)?.clear();
    if (this.model?.sketch) {
      setSettings(DEFAULT_SETTINGS, { record: false });
      void this.loadPreset(get().model!.presetId!);
      return;
    }
    recordGroup('Reset all', () => {
      resetSettings();
      const preset = MODEL_PRESETS.find((preset) => preset.id === get().model?.presetId);
      if (preset?.stage) setSettings(preset.stage);
      const patch = presetSettings(preset?.id ?? null, preset?.category === 'research', false, DEFAULT_SETTINGS, {}, preset?.renderSettings);
      if (patch) setSettings(patch);
      this.materials.resetAll();
      this.lights.resetAll();
      this.resetVisibility();
    });
    this.resetView();
  }

  private resetVisibility() {
    const changed: { id: string; visible: boolean }[] = [];
    this.model?.root.traverse((object) => {
      const visible = !this.hiddenAtLoad.has(object.uuid);
      if (object.visible !== visible) changed.push({ id: object.uuid, visible });
    });
    if (!changed.length) return;
    const apply = (show: boolean) => { for (const { id, visible } of changed) this.setVisible(id, show ? visible : !visible); };
    apply(true);
    pushHistory({ label: 'Visibility', scope: 'material', undo: () => apply(false), redo: () => apply(true) });
  }

  private clearModel() {
    this.pickRequest++;
    this.pickObjects.clear(); this.pickMaterials.clear();
    this.modelEnvironment?.dispose();
    this.modelEnvironment = null;
    if (!this.model) return;
    this.mixer?.stopAllAction();
    this.mixer = null;
    this.action = null;
    this.modelGroup.remove(this.model.root);
    if (this.model.sketch) this.scene.add(...this.viewerLights);
    this.sketchDirty = false;
    this.sketchLook = null;
    disposeScene(this.model.root);
    this.model.revoke();
    this.model = null;
    this.materials.setModel(null, null);
    this.lights.setModel(null);
  }

  private createSync() {
    this.pickRequest++;
    this.pickObjects.clear(); this.pickMaterials.clear();
    this.materials.clearConversions();
    const owner = this;
    const sketch = this.model?.sketch;
    const bind = sketch && createMaterialXBinding();
    const sync = new THREESync(this.engine, {
      scene: sketch?.scene ?? this.scene, get camera() {return owner.activeCamera();}, controls: this.controls,
      get environment() { return owner.settings.lighting !== 'studio' && owner.settings.envId === 'sky' ? owner.sky : undefined; },
      get updateControls() {return !owner.exporting && owner.controls.enabled && owner.settings.cameraIndex < 0;},
      convertMaterial: source => hostMaterials.get(source),
      onMeshConverted: (mesh, source, group) => {
        const retained=hostThreeGeometries.get(source.geometry);
        if(retained)mesh.geometry=retained.geometry;
        if (source === this.ground) return;
        const material = toArray(source.material)[group.materialIndex ?? 0];
        if (material) bind?.(mesh, material);
        this.pickObjects.set(mesh.aovId, source.uuid);
        if (material) this.pickMaterials.set(mesh.materials[0].aovId, material.uuid);
        if (material) this.materials.onConverted(material, mesh.materials[0], source.uuid, !!mesh.geometry.uv);
      }
    });
    sync._shareStaticGeometry = true;
    return sync;
  }

  // ------------------------------------------------------------ environment

  private async applyEnvironmentPreset(id: string) {
    const preset = ENVIRONMENT_PRESETS.find((p) => p.id === id);
    if (!preset) {
      this.cancelEnvironmentDownload();
      return; // Scene lighting or custom pixels are already available.
    }
    const url = environmentUrl(preset, this.settings.envResolution);
    if (!url) {
      this.applySky(id);
      return;
    }
    const name = `${preset.name} ${this.settings.envResolution.toUpperCase()}`;
    try {
      await this.downloadEnvironment(url, id, name);
    } catch (error) {
      showToast(`Could not load ${preset.name}: ${(error as Error).message}. Using the procedural sky.`, 'warning');
      useViewer.setState((s) => ({ settings: { ...s.settings, envId: 'sky' } }));
    }
  }

  private applySky(_id: string) {
    this.cancelEnvironmentDownload();
    this.sky.time = this.settings.skyTime;
    this.applyBackground();
  }

  private async loadEnvironmentFromURL(url: string) {
    try {
      await this.downloadEnvironment(url, 'custom', url.split('?')[0].split('/').pop() || 'Environment');
    } catch (error) {
      showToast(`Could not load environment: ${(error as Error).message}`, 'error');
    }
  }

  /** Downloads an .hdr with progress. Resolves quietly when a newer request supersedes it. */
  private async downloadEnvironment(url: string, id: string, name: string) {
    this.cancelEnvironmentDownload();
    const token = this.envToken;
    const controller = new AbortController();
    this.envAbort = controller;
    const current = () => token === this.envToken;
    set({ envLoading: { id, name, loaded: 0, total: 0 } });
    try {
      const data = await loadHDR(url, (loaded, total) => {
        if (current()) set({ envLoading: { id, name, loaded, total } });
      }, controller.signal);
      if (current()) this.setEnvironmentData(data, id);
    } catch (error) {
      if (current()) {
        set({ envLoading: null });
        throw error;
      }
    } finally {
      if (this.envAbort === controller) this.envAbort = undefined;
    }
  }

  private cancelEnvironmentDownload() {
    this.envToken++;
    this.envAbort?.abort();
    this.envAbort = undefined;
    set({ envLoading: null });
  }

  private setEnvironmentData(data: EquirectData, id: string) {
    this.cancelEnvironmentDownload();
    this.environment.setSource(data);
    this.applyBackground();
    if (get().settings.envId !== id) useViewer.setState((s) => ({ settings: { ...s.settings, envId: id } }));
  }

  /** Also selects the lighting: studio mode swaps the HDRI for a dim ambient fill. */
  private applyBackground() {
    const { background, backgroundColor, groundedHeight, groundedRadius, lighting } = this.settings;
    const studio = lighting === 'studio';
    const sketch = this.model?.sketch;
    const scene = sketch?.scene ?? this.scene;
    // A sketch's scene lighting is its own environment, kept as authored.
    const sketchLighting = !!sketch && !studio && this.settings.envId === 'model';
    this.studioRig.visible = studio;
    if (sketch) {
      const { envIntensity, envRotation } = this.settings;
      const ownBackground = sketchLighting && background === 'environment';
      if (ownBackground && envIntensity === 1 && envRotation === 0) return this.restoreSketchLook(sketch);
      this.sketchLook ??= new SketchLook(scene);
      this.sketchLook.absorb();
      if (sketchLighting) {
        // Intensity and rotation adjust the sketch's own environment and background.
        if (ownBackground) this.sketchLook.restore(); else this.sketchLook.restoreEnvironment();
        const turn = THREE.MathUtils.degToRad(envRotation);
        scene.environmentIntensity *= envIntensity;
        scene.environmentRotation.y += turn;
        if (ownBackground) {
          scene.backgroundIntensity *= envIntensity;
          scene.backgroundRotation.y += turn;
          return this.sketchLook.wrote();
        }
      }
    }
    const environment = studio ? this.studioAmbient : this.settings.envId === 'model' && this.modelEnvironment ? this.modelEnvironment : this.environment;
    const intensity = sketchLighting ? scene.environmentIntensity : studio ? this.settings.studioAmbient : this.settings.envIntensity;
    const rotation = studio ? 0 : this.settings.envRotation;
    if (!sketchLighting) environment.apply(scene, intensity, rotation);
    scene.userData.mutracerHiddenBackground = background === 'transparent';
    // Projects the environment onto a ground disc and dome around the model.
    // The studio ambient is a plain gradient, so it is shown as a backdrop.
    const grounded = autoGroundedSkybox(get().modelRadius, groundedHeight);
    const texture = this.settings.envId === 'sky' ? this.sky : sketchLighting ? scene.environment : environment.texture;
    scene.userData.mutracerGroundedSkybox = background === 'grounded' && !studio && texture ? {
      texture,
      intensity,
      rotation: scene.environmentRotation.y,
      height: grounded.height,
      radius: groundedRadius ?? grounded.radius,
      groundHeight: 0
    } : undefined;
    // An omitted background follows the environment's intensity and orientation.
    scene.background = background === 'color' ? new THREE.Color(backgroundColor) : null;
    if (sketch) this.sketchLook?.wrote();
  }

  /** Removes the viewer's lighting from a sketch and lets the sketch set its own again. */
  private restoreSketchLook(sketch: SketchRuntime) {
    if (!this.sketchLook) return;
    this.sketchLook.absorb();
    this.sketchLook.restore();
    this.sketchLook = null;
    sketch.invalidate();
    this.evaluateSketch(sketch, get().animation?.time ?? 0);
  }

  /** Rebuilds the studio rect lights around the current model. */
  private applyStudioRig() {
    const { studioPreset, studioIntensity, studioRotation, studioSize } = this.settings;
    const sphere = this.modelBounds().getBoundingSphere(new THREE.Sphere());
    for (const light of [...this.studioRig.children]) {
      this.studioRig.remove(light);
      (light as THREE.RectAreaLight).dispose();
    }
    const lights = buildStudioRig(findStudioPreset(studioPreset), sphere, studioIntensity, studioRotation, studioSize);
    if (lights.length) this.studioRig.add(...lights);
  }

  // ---------------------------------------------------------------- settings

  private applySettings(s: Settings, prev: Settings | null) {
    // Old links, saved settings or undo must not select an empty lighting setup.
    if (s.envId === 'model' && this.model && !this.model.lighting?.available) {
      setSettings({ envId: 'sky', envIntensity: 1, envRotation: 0 }, { record: false });
      return;
    }
    const changed = (key: keyof Settings) => !prev || prev[key] !== s[key];
    this.temporalResolution.setFrameBudget(s.previewFrameBudgetMs);
    if ((['previewBounces', 'samplingPattern', 'caustics', 'causticLightTracing', 'causticPhotonMapping', 'denoise', 'output'] as const).some(changed))
      this.temporalResolution.resetMeasurements();
    const changes = (Object.keys(s) as (keyof Settings)[]).filter(key => key !== 'previewHandoffSamples' && changed(key));
    if (changes.length) this.handoff.settingsChanged();
    if (changes.some(key => key !== 'maxSamples')) this.stationary.reset();
    const r = this.final, display = this.engine.display;
    if (this.host.isNative && (['nativeKeyEnabled', 'nativeKeyIntensity', 'nativeKeyColor', 'nativeKeyAzimuth', 'nativeKeyElevation'] as const).some(changed)) {
      const azimuth = THREE.MathUtils.degToRad(s.nativeKeyAzimuth), elevation = THREE.MathUtils.degToRad(s.nativeKeyElevation);
      this.nativeKey.visible = s.nativeKeyEnabled;
      this.nativeKey.intensity = s.nativeKeyIntensity;
      this.nativeKey.color.set(s.nativeKeyColor);
      this.nativeKey.position.set(Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), Math.cos(azimuth) * Math.cos(elevation));
      this.nativeKey.updateMatrixWorld();
    }
    this.engine.bvhBuilder = s.bvhBuilder;
    r.aovs = this.preview.aovs = VIEWER_AOVS.filter(kind => kind === s.output);
    r.maxSamples = s.maxSamples; r.bounces = s.bounces; r.resolutionScale = renderResolutionScale(s, display.canvas.height);
    r.caustics = this.preview.caustics = causticOptions(s);
    r.samplingPattern = s.samplingPattern; r.clamping = s.clamping;
    this.preview.bounces = s.previewBounces;
    this.preview.samplingPattern = s.samplingPattern; this.preview.clamping = s.clamping;
    r.fallback = this.interactivePreviewEnabled && !this.temporalActive ? this.preview : null;
    this.loop.coalesceSceneUpdates = this.interactivePreviewEnabled && s.denoiseWhileConverging;
    const previewCap = 1;
    this.preview.resolutionScale = previewCap;
    this.preview.timeBudgetMs = s.previewFrameBudgetMs;
    this.preview.adaptiveResolution = {targetFrameMs: s.previewFrameBudgetMs, minScale: this.host.isNative ? 1 / 3 : Math.min(PREVIEW_MIN_SCALE, previewCap)};
    const displaySettings: DisplaySettings = {
      toneMapping: s.toneMapping, toneMappingExposure: s.exposure,
      agxContrast: s.agxContrast,
      hdrOutputEnabled: s.hdrOutputEnabled,
      contrast: s.contrast, saturation: s.saturation,
      temperature: s.temperature, tint: s.tint,
      bloomIntensity: s.bloomIntensity, bloomThreshold: s.bloomThreshold, bloomRadius: s.bloomRadius,
      vignette: s.vignette, channel: s.output, shadowCatcherAlpha: s.groundOpacity,
      aovDepthRange: [0, s.aovDepthFar], aovPositionScale: s.aovPositionScale,
      aovMotionScale: s.aovMotionScale, aovIdComponent: s.aovIdComponent,
    };
    Object.assign(display, displaySettings);
    this.ground.visible = s.groundShadow;
    this.controls.enabled = get().navigationMode === 'orbit';
    this.controls.autoRotate = this.controls.enabled && s.autoRotate;

    if ((changed('envId') || changed('envResolution') || (changed('skyTime') && s.envId === 'sky')) && s.envId !== 'custom') void this.applyEnvironmentPreset(s.envId);
    if (changed('studioPreset') || changed('studioIntensity') || changed('studioRotation') || changed('studioSize')) this.applyStudioRig();
    if (changed('studioAmbientColor')) {
      // THREE.Color converts the sRGB hex to linear RGB.
      const tint = new THREE.Color(s.studioAmbientColor);
      this.studioAmbient.setTint([tint.r, tint.g, tint.b]);
    }
    if (changed('lighting') || changed('envId') || changed('background') || changed('backgroundColor') || changed('groundedHeight') ||
      changed('groundedRadius') || changed('envIntensity') || changed('envRotation') ||
      changed('studioAmbient') || changed('studioAmbientColor')) this.applyBackground();
    const sketchControls = this.model?.sketch?.controls;
    if (sketchControls?.camera && changed('cameraIndex') && s.cameraIndex >= 0 && s.cameraIndex !== sketchControls.view)
      sketchControls.set(sketchControls.camera, s.cameraIndex);
    // Free navigation takes over the authored pose without jumping to another view.
    if (prev && changed('cameraIndex') && s.cameraIndex >= 0) {
      this.resetNavigationInput();
      this.cutTemporalPreview();
    }
    if (changed('cameraIndex') || changed('outputAspect')) this.needsResize = true;
    // A focus distance set elsewhere (the slider, fitting) ends a running pull.
    if (prev && changed('focusDistance') && !this.writingFocus) {
      this.pull = null;
      this.manualFocus = null;
      ++this.focusQueryVersion;
    }
    // End manual picking when its controls disappear, so the next scene click
    // selects the object. Autofocus is positioned by dragging its center handle.
    if ((!(s.fStop > 0) || s.autoFocus) && get().pickingFocus) set({ pickingFocus: false });
    // Aperture changes blur, but do not change the subject's depth. Only
    // enabling the lens needs a new measurement; scrubbing f-number does not.
    if ((!prev || (prev.fStop <= 0 && s.fStop > 0)) || changed('autoFocus') || changed('fov') || changed('cameraIndex') || changed('projection')) {
      ++this.focusQueryVersion;
      this.requestAutofocus();
    }
    if (changed('fov')) {
      this.perspectiveCamera.fov = s.fov;
      this.perspectiveCamera.updateProjectionMatrix();
    }
    if (prev && changed('projection')) {
      this.switchProjection(prev.projection === 'orthographic' ? this.orthographicCamera : this.perspectiveCamera);
    }
    if (DENOISER_FIELDS.some(changed)) {
      clearTimeout(this.denoiserUpdateTimer);
      // Shape changes compile a filter shader. Apply the settled slider value.
      if (prev && !changed('denoise') && !changed('denoiseModel')) {
        this.denoiserUpdateTimer = setTimeout(() => void this.updateDenoiser(), 180);
      } else {
        void this.updateDenoiser();
      }
    }
    if (this.controls.autoRotate && s.cameraIndex >= 0) this.beginOrbit();
    if (prev && URL_SETTINGS_FIELDS.some(changed)) {
      writeHash(s, get().model?.presetId ?? null);
    }
  }

  private async updateDenoiser() {
    if (this.disposed || !this.engine.backend) return;
    const token = ++this.denoiserUpdateToken;
    const final = getDenoiserOptions(this.settings, OIDN_WEIGHTS, false, this.host.isNative);
    const preview = this.interactivePreviewEnabled ? getDenoiserOptions(this.settings, OIDN_WEIGHTS, true) : null;
    set({ oidnLoading: final?.type === 'oidn' || preview?.type === 'oidn' });
    const results = await Promise.allSettled([
      this.final.setDenoiser(final), this.preview.setDenoiser(preview)
    ]);
    if (this.disposed || token !== this.denoiserUpdateToken) return;
    set({ oidnLoading: false });
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') showToast(`Denoiser failed to load: ${failed.reason.message}`, 'error');
  }

  // ----------------------------------------------------------------- camera

  /** The orbit camera for the current projection. */
  private get camera(): ViewCamera {
    return this.settings.projection === 'orthographic' ? this.orthographicCamera : this.perspectiveCamera;
  }

  private createOrbitControls() {
    const controls = new ViewerOrbitControls(this.camera, this.canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.2;
    controls.addEventListener('start', () => {
      this.dragging = true;
      if (!this.model?.sketch || !this.pointerDown) this.beginOrbit();
    });
    controls.addEventListener('change', () => {
      if (get().paused) set({ paused: false });
    });
    controls.addEventListener('end', () => { this.dragging = false; });
    controls.addEventListener('change', this.scheduleCameraSave);
    controls.addEventListener('change', this.requestAutofocus);
    return controls;
  }

  private bindHostViewport() {
    this.host.bindViewport(this.controls, {
      getCameraTarget: createCameraTargetReader(
        () => this.modelCameras[this.settings.cameraIndex], this.controls.target, () => this.modelBounds()
      ),
      onOpenModel: (path) => { void this.loadHostPath(path); },
      onResize: () => { this.needsResize = true; },
      onViewportClick: (x, y, alt) => {
        if (x < 0 || x > 1 || y < 0 || y > 1) return;
        if (alt || !this.navigationInput.capture()) this.viewportClick(x, y, alt);
      },
      onNavigationInput: this.onNavigationInput,
      onPointerCaptureLost: this.navigationInput.nativeCaptureLost,
      onCamera: (matrix, target, zoom) => {
        if (get().navigationMode !== 'orbit') return;
        this.beginOrbit(target);
        this.camera.matrix.fromArray(matrix);
        this.camera.matrix.decompose(this.camera.position, this.camera.quaternion, this.camera.scale);
        this.camera.zoom = zoom;
        this.camera.updateProjectionMatrix();
        this.camera.updateMatrixWorld(true);
        this.controls.target.fromArray(target);
        this.scheduleCameraSave();
        this.requestAutofocus();
      }
    });
  }

  /**
   * Hands the orbit controls from `from` to the camera of the current
   * projection. The orthographic view keeps the size of the perspective
   * view's focus plane at the orbit target, and back.
   */
  private switchProjection(from: ViewCamera) {
    const to = this.camera;
    if (from === to) return;
    // Settle damping on the old camera first.
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = true;
    this.bindHostViewport();

    const target = this.controls.target;
    const direction = from.position.clone().sub(target);
    const distance = direction.length();
    direction.divideScalar(distance || 1);
    const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(this.perspectiveCamera.fov) / 2);
    let toDistance: number;
    if (isOrthographic(to)) {
      to.top = (distance * tanHalfFov) / from.zoom;
      to.bottom = -to.top;
      // Zooming does not dolly an orthographic camera, so keep it outside the model.
      const bounds = this.modelBounds().getBoundingSphere(new THREE.Sphere());
      toDistance = Math.max(distance, target.distanceTo(bounds.center) + bounds.radius * 1.1);
    } else {
      toDistance = (from as THREE.OrthographicCamera).top / from.zoom / tanHalfFov;
    }
    const scale = toDistance / Math.max(distance, 1e-6);
    to.position.copy(target).addScaledVector(direction, toDistance);
    to.up.copy(from.up);
    to.scale.copy(from.scale);
    to.zoom = 1;
    to.near = from.near * scale;
    to.far = from.far * scale;
    setAspect(to, this.viewAspect());
    this.controls.object = to;
    this.controls.update();
    this.needsResize = true;
  }

  private viewAspect() {
    return this.host.viewAspect(this.canvas);
  }

  private scheduleCameraSave = () => {
    if (this.modelId && this.cameraSaveTimer === undefined) this.cameraSaveTimer = setTimeout(this.saveCamera, 200);
  };

  private saveCamera = () => {
    clearTimeout(this.cameraSaveTimer);
    this.cameraSaveTimer = undefined;
    if (this.model?.sketch || !this.modelId) return;
    writeCameraState({
      modelId: this.modelId,
      position: this.camera.position.toArray(), target: this.controls.target.toArray(), up: this.camera.up.toArray(),
      near: this.camera.near, far: this.camera.far, zoom: this.camera.zoom,
      orthoHalfHeight: this.orthographicCamera.top,
      settings: cameraSettings(this.settings)
    });
  };

  private restoreCamera(modelId: string) {
    const saved = readCameraState(modelId);
    if (!saved) return false;
    // Flush any damping from fitting without rotating the saved view.
    this.controls.autoRotate = false;
    this.controls.enableDamping = false;
    this.controls.update();
    // Applying the settings switches the controls to the saved projection.
    useViewer.setState((s) => ({ settings: {
      ...s.settings, ...saved.settings,
      cameraIndex: saved.settings.cameraIndex < this.modelCameras.length ? saved.settings.cameraIndex : -1
    } }));
    const camera = this.camera;
    camera.position.fromArray(saved.position);
    camera.scale.set(1, 1, 1);
    // Earlier versions saved a tilted up after orbiting from a scene camera.
    camera.up.set(0, 1, 0);
    this.controls.target.fromArray(saved.target);
    camera.near = saved.near;
    camera.far = saved.far;
    camera.zoom = saved.zoom;
    if (saved.orthoHalfHeight) {
      this.orthographicCamera.top = saved.orthoHalfHeight;
      this.orthographicCamera.bottom = -saved.orthoHalfHeight;
    }
    setAspect(camera, this.viewAspect());
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = true;
    this.bindHostViewport();
    this.controls.autoRotate = this.settings.autoRotate;
    this.needsResize = true;
    return true;
  }

  private activeCamera(): ViewCamera {
    return this.modelCameras[this.settings.cameraIndex] ?? this.camera;
  }

  setNavigationMode(mode: NavigationMode) {
    this.resetNavigationInput();
    if (mode === get().navigationMode) return;
    this.controls.enabled = mode === 'orbit';
    this.host.setNavigationEnabled(mode !== 'orbit');
    set({ navigationMode: mode });
    if (!this.controls.enabled && this.settings.autoRotate) setSettings({ autoRotate: false }, { record: false });
  }

  private resetNavigationInput() {
    this.navigationInput.clear();
    this.navigationMoving = false;
    this.walkSurface = undefined;
  }

  private onNavigationInput = (event: NavigationInput) => {
    if (!this.exporting || 'reset' in event || 'code' in event && !event.pressed)
      this.navigation.input(get().navigationMode, event);
  };

  private updateNavigation(dt: number) {
    const mode = get().navigationMode;
    this.navigationMoving = false;
    if (mode === 'orbit' || !this.navigation.moving) return;
    this.beginOrbit(undefined, true);
    if (this.settings.projection === 'orthographic') setSettings({ projection: 'perspective' }, { record: false });
    const camera = this.perspectiveCamera;
    if (mode === 'walk' && this.walkScene) this.walkSurface ??= new WalkSurface(this.modelRoot, camera.up);
    const units = this.walkScene ? 1 : 1 / (this.settings.metersPerUnit ?? get().lens.guessedMetersPerUnit);
    this.navigationMoving = this.navigation.update(camera, mode, dt, units, this.controls.target, this.walkSurface?.move);
    if (this.navigationMoving) {
      if (get().paused) set({ paused: false });
      this.scheduleCameraSave();
      this.requestAutofocus();
    }
  }

  /** Starts an orbit gesture at the authored camera's current world-space view. */
  beginOrbit(nativeTarget?: number[], preserveOrientation = get().navigationMode !== 'orbit') {
    const source = this.modelCameras[this.settings.cameraIndex];
    if (!source) return;
    source.updateWorldMatrix(true, false);
    const position = source.getWorldPosition(new THREE.Vector3());
    const quaternion = source.getWorldQuaternion(new THREE.Quaternion());
    const target = nativeTarget ? new THREE.Vector3().fromArray(nativeTarget)
      : modelCameraPivot(source, this.modelBounds().getCenter(new THREE.Vector3()));
    const autoRotate = this.settings.autoRotate;
    const damping = this.controls.enableDamping;
    this.controls.autoRotate = false;
    this.controls.enableDamping = false;
    this.controls.update();
    // Switch projection before copying the view, so its framing conversion
    // cannot replace the authored pose. Keep the source camera untouched.
    setSettings({ cameraIndex: -1, projection: isOrthographic(source) ? 'orthographic' : 'perspective',
      ...(!isOrthographic(source) ? { fov: source.fov } : {}) }, { record: !preserveOrientation });
    if (isOrthographic(source)) this.orthographicCamera.copy(source, false);
    else this.perspectiveCamera.copy(source, false);
    const camera = this.camera;
    camera.position.copy(position);
    camera.quaternion.copy(quaternion);
    source.getWorldScale(camera.scale);
    // Preserve the scene axis independently of authored camera roll.
    camera.up.copy(this.controls.orbitUp);
    camera.matrixAutoUpdate = true;
    camera.matrixWorldAutoUpdate = true;
    setAspect(camera, this.viewAspect());
    this.controls.object = camera;
    this.controls.target.copy(target);
    this.controls.autoRotate = false;
    this.controls.enableDamping = false;
    if (!preserveOrientation) this.controls.update();
    camera.updateMatrixWorld(true);
    this.controls.enableDamping = damping;
    this.controls.autoRotate = autoRotate;
    this.needsResize = true;
    this.requestAutofocus();
  }

  /** Applies a camera identified by its scene-tree object, including duplicate names. */
  applyModelCamera(objectId: string) {
    const index = this.modelCameras.findIndex((camera) => camera.uuid === objectId);
    if (index < 0) return;
    setSettings({ cameraIndex: index });
    set({ toast: null });
  }

  private get modelRoot() { return this.model?.sketch?.scene ?? this.modelGroup; }

  private modelBounds() {
    const box = new THREE.Box3();
    this.modelRoot.traverseVisible((o) => {
      if ((o as THREE.Mesh).isMesh) box.expandByObject(o, false);
    });
    return box.isEmpty() ? new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 1, 1)) : box;
  }

  /**
   * Frames the visible model's bounding box from a three-quarter view.
   * `aspect` overrides the viewport's, e.g. for a render at another size;
   * `margin` is the fraction of the frame the model may fill.
   */
  fit(aspect?: number, margin = 0.85) {
    this.resetNavigationInput();
    this.cutTemporalPreview();
    if (this.model?.sketch) return this.resetView();
    // Fitting also leaves the selected model camera. A reload restores the saved
    // camera only after the new model has been fitted.
    setSettings({ cameraIndex: -1 });
    // Both projections outlive model loads. Discard any imported reflection or
    // scale when framing a new orbit view, including Reset all and scene loads.
    this.perspectiveCamera.scale.set(1, 1, 1);
    this.orthographicCamera.scale.set(1, 1, 1);
    if (this.needsResize) this.resize();
    const box = this.modelBounds();
    const center = box.getCenter(new THREE.Vector3());
    const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
    const direction = new THREE.Vector3(0.55, 0.38, 1).normalize();
    const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), direction).normalize();
    const up = new THREE.Vector3().crossVectors(direction, right);
    const frameAspect = aspect ?? (this.viewAspect() || 1);
    const tanV = Math.tan(THREE.MathUtils.degToRad(this.perspectiveCamera.fov) / 2) * margin;
    const tanH = tanV * frameAspect;
    // Closest distance at which every box corner projects inside the frame,
    // and the orthographic half height that holds every corner.
    let distance = 0;
    let halfHeight = 0;
    const corner = new THREE.Vector3();
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(center);
      const depth = corner.dot(direction);
      distance = Math.max(distance, depth + Math.abs(corner.dot(right)) / tanH, depth + Math.abs(corner.dot(up)) / tanV);
      halfHeight = Math.max(halfHeight, Math.abs(corner.dot(right)) / frameAspect / margin, Math.abs(corner.dot(up)) / margin);
    }
    const camera = this.camera;
    camera.position.copy(center).addScaledVector(direction, distance);
    camera.near = Math.max((distance - radius) / 20, distance / 1000, 1e-4);
    camera.far = (distance + radius) * 100;
    camera.zoom = 1;
    if (isOrthographic(camera)) {
      camera.top = halfHeight;
      camera.bottom = -halfHeight;
    }
    setAspect(camera, this.viewAspect());
    this.controls.target.copy(center);
    this.controls.update();
    useViewer.setState((s) => ({ settings: { ...s.settings, focusDistance: Number(distance.toFixed(3)) } }));
  }

  /** Places the orbit camera explicitly. */
  lookAt(position: THREE.Vector3, target: THREE.Vector3) {
    this.camera.scale.set(1, 1, 1);
    this.camera.position.copy(position);
    this.controls.target.copy(target);
    this.controls.update();
    const distance = position.distanceTo(target);
    // A previous Fit can include a large floor. Its near plane must not
    // clip the subject after moving to a close preview camera.
    this.camera.near = Math.min(this.camera.near, Math.max(distance / 1000, 1e-4));
    this.camera.updateProjectionMatrix();
    useViewer.setState((s) => ({ settings: { ...s.settings, cameraIndex: -1, focusDistance: Number(distance.toFixed(3)) } }));
  }

  // ------------------------------------------------------------------ focus

  /** The MuTracer camera for a view, with the lens settings applied. */
  private lensCamera(camera: ViewCamera, focusDistance: number) {
    const sketch = this.model?.sketch;
    if (sketch) {
      const lens = applyLens(THREE, fromTHREECamera(camera), sketch.camera, sketch.scene);
      if (!this.customLens) return lens;
      lens.fStop = this.settings.fStop;
      lens.focusDistance = focusDistance;
      lens.metersPerUnit = this.settings.metersPerUnit ?? get().lens.guessedMetersPerUnit;
      return lens;
    }
    return fromTHREECamera(camera, {
      fStop: this.settings.fStop,
      focusDistance,
      metersPerUnit: this.settings.metersPerUnit ?? get().lens.guessedMetersPerUnit
    });
  }

  private get customLens() { return get().lens.sketchLens === 'custom'; }

  /** Renders the sketch's own lens, or the viewer's depth of field starting from it. */
  setSketchLens(lens: 'sketch' | 'custom') {
    const sketch = this.model?.sketch;
    if (!sketch || lens === get().lens.sketchLens) return;
    if (lens === 'custom') {
      const authored = applyLens(THREE, fromTHREECamera(sketch.camera), sketch.camera, sketch.scene);
      setSettings({ fStop: authored.fStop, focusDistance: authored.focusDistance, autoFocus: false }, { record: false });
    }
    set({ lens: { ...get().lens, sketchLens: lens } });
    ++this.focusQueryVersion;
    this.requestAutofocus();
  }

  private publishLens(camera: ViewCamera) {
    const focalLength = isOrthographic(camera) ? 0 : camera.getFocalLength() * camera.zoom;
    const fov = isOrthographic(camera) ? 0 : camera.fov;
    const lens = get().lens;
    if (Math.abs(focalLength - lens.focalLength) > 0.05 || Math.abs(fov - lens.fov) > 0.05) set({ lens: { ...lens, focalLength, fov } });
  }

  private requestAutofocus = () => {
    this.autofocusPending = true;
    this.lastViewChange = performance.now();
  };

  /**
   * Focuses on the point under viewport coordinates `x`, `y` (0..1 from the
   * top left), turning depth of field on. With autofocus the focus area
   * moves there; otherwise the focus pulls to that point once.
   */
  pickFocus(x: number, y: number) {
    const camera = this.activeCamera();
    if (isOrthographic(camera)) return;
    if (!(this.settings.fStop > 0)) setSettings({ fStop: DEFAULT_F_STOP });
    if (this.settings.autoFocus) {
      set({ focusArea: { ...get().focusArea, x, y } });
      this.requestAutofocus();
      this.lastViewChange = 0;
      return;
    }
    this.manualFocus = { x, y };
    ++this.focusQueryVersion;
  }

  /**
   * Measures the focus area once the view settles, or periodically while
   * the view or the animation keeps moving, and pulls focus to it.
   */
  private updateAutofocus(now: number) {
    const camera = this.activeCamera();
    if ((this.model?.sketch && !this.customLens) || this.disposed || this.focusQueryInFlight || !(this.settings.fStop > 0) || isOrthographic(camera)) return;
    if (!this.settings.autoFocus) {
      if (this.manualFocus) this.queryFocus(this.manualFocus, now, false, false);
      return;
    }
    this.manualFocus = null;
    const tracking = (this.settings.autoRotate && this.settings.cameraIndex < 0) || get().animation?.playing;
    if (tracking ? now - this.lastAutofocus < AUTOFOCUS_TRACK_MS
      : !this.autofocusPending || this.dragging || now - this.lastViewChange < AUTOFOCUS_SETTLE_MS) return;
    const area = get().focusArea;
    this.queryFocus(area, now, true, !!tracking);
  }

  /** One compact asynchronous GPU query; late results never replace a new target. */
  private queryFocus(area: { x: number; y: number }, now: number, automatic: boolean, tracking: boolean) {
    const version = this.focusQueryVersion;
    const loadToken = this.loadToken;
    const viewChange = this.lastViewChange;
    const camera = this.activeCamera();
    const projection = camera.projectionMatrix.clone();
    this.focusQueryInFlight = true;
    void this.engine.readDepthSamples({ x: area.x, y: area.y, size: automatic ? FOCUS_AREA_SIZE : 0.004 })
      .then((samples) => {
        if (this.disposed || version !== this.focusQueryVersion || loadToken !== this.loadToken ||
          !(this.settings.fStop > 0) || automatic !== this.settings.autoFocus ||
          camera !== this.activeCamera() || !projection.equals(camera.projectionMatrix)) return;
        const currentArea = get().focusArea;
        if (automatic ? currentArea.x !== area.x || currentArea.y !== area.y ||
          (!tracking && viewChange !== this.lastViewChange) : this.manualFocus !== area) return;
        // Preparation/compilation or a busy renderer: retry on a later frame.
        if (!samples) return;
        if (automatic) {
          this.autofocusPending = false;
          this.lastAutofocus = now;
        } else {
          this.manualFocus = null;
        }
        const depth = pickFocusDepth(Array.from(samples).filter(d => Number.isFinite(d) && d > 0), samples.length);
        if (depth === null) {
          if (automatic) set({ focusArea: { ...currentArea, status: 'missed', attempt: currentArea.attempt + 1 } });
          return;
        }
        // Start the pull on completion, so readback latency cannot skip it.
        this.startPull(depth, performance.now(), !tracking);
      })
      .catch((error) => {
        if (this.disposed || loadToken !== this.loadToken) return;
        // Retry at the tracking interval without flooding the GPU on failure.
        this.lastAutofocus = performance.now();
        this.lastViewChange = this.lastAutofocus;
        console.warn('Focus depth query failed.', error);
      })
      .finally(() => { this.focusQueryInFlight = false; });
  }

  private startPull(target: number, now: number, announce = true) {
    const current = this.advanceFocus(now);
    const area = get().focusArea;
    if (Math.abs(Math.log(target / current)) < 0.004) {
      this.pull = null;
      this.commitFocus(target);
      if (announce || area.status !== 'locked') set({ focusArea: { ...area, status: 'locked', attempt: area.attempt + 1 } });
      return;
    }
    this.pull = { from: current, to: target, start: now };
    if (announce || area.status !== 'focusing') set({ focusArea: { ...area, status: 'focusing', attempt: area.attempt + (announce ? 1 : 0) } });
  }

  /** Focus distance of this frame; ends a finished pull. */
  private advanceFocus(now: number) {
    if (!this.pull) return this.settings.focusDistance;
    const { from, to, start } = this.pull;
    const { distance, done } = focusPull(from, to, now - start);
    if (done) {
      this.pull = null;
      this.commitFocus(to);
      const area = get().focusArea;
      if (area.status === 'focusing') set({ focusArea: { ...area, status: 'locked' } });
    }
    return distance;
  }

  private commitFocus(distance: number) {
    this.writingFocus = true;
    try {
      useViewer.setState((s) => ({ settings: { ...s.settings, focusDistance: Number(distance.toPrecision(5)) } }));
    } finally {
      this.writingFocus = false;
    }
  }

  // ---------------------------------------------------------------- picking

  private onPointerDown = (event: PointerEvent) => {
    this.pickRequest++;
    this.pointerDown = event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
  };

  private onOrbitMove = (event: PointerEvent) => {
    const down = this.pointerDown;
    if (this.model?.sketch && this.dragging && down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) {
      this.pointerDown = null;
      this.beginOrbit();
    }
  };

  private onPointerUp = (event: PointerEvent) => {
    const down = this.pointerDown;
    this.pointerDown = null;
    if (event.defaultPrevented || !down || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) return;
    const rect = this.canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    this.viewportClick(x, y, event.altKey);
  };

  private viewportClick = (x: number, y: number, alt: boolean) => {
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    if (get().pickingFocus) {
      set({ pickingFocus: false });
      this.pickFocus(x, y);
      return;
    }
    const sketch = this.model?.sketch;
    if (sketch && !alt && sketch.behavior.click(sketch.scene, this.activeCamera(), x, y)) {
      set({ paused: false });
      return;
    }
    void this.pickAt(x, y, ++this.pickRequest);
  };

  private async pickAt(x: number, y: number, request: number) {
    try {
      let hit = await this.engine._pick(x, y);
      for (let attempt = 0; hit === undefined && attempt < 3 && request === this.pickRequest; attempt++) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        hit = await this.engine._pick(x, y);
      }
      if (request !== this.pickRequest || hit === undefined) return;
      if (!hit) {this.lastClick = null; this.select(null); return;}
      const objectId = this.pickObjects.get(hit.object);
      if (!objectId) return;
      const target = this.clickTarget(objectId);
      this.select(target, this.pickMaterials.get(hit.material) ?? null);
      this.lastClick = { mesh: objectId, selected: target, time: performance.now() };
    } catch (error) {
      if (request === this.pickRequest) showToast(`Could not select object: ${(error as Error).message}`, 'error');
    }
  }

  /**
   * A click selects the mesh under the cursor. Clicking it again soon after
   * selects the next enclosing group up to the model root, then the mesh again.
   */
  private clickTarget(meshId: string) {
    const last = this.lastClick, selected = get().selection.objectId;
    if (!last || last.mesh !== meshId || last.selected !== selected || performance.now() - last.time > REPEAT_CLICK_MS) return meshId;
    const current = this.modelRoot.getObjectByProperty('uuid', selected);
    const parent = current?.parent;
    return parent && parent !== this.modelGroup ? parent.uuid : meshId;
  }

  /** Reads the material at a drop position without changing the current selection. */
  async pickMaterialTarget(clientX: number, clientY: number): Promise<MaterialDropTarget | null> {
    const token = this.loadToken;
    const rect = this.canvas.getBoundingClientRect();
    const x = (clientX - rect.left) / rect.width, y = (clientY - rect.top) / rect.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    let hit = await this.engine._pick(x, y);
    for (let attempt = 0; hit === undefined && attempt < 3 && token === this.loadToken; attempt++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      hit = await this.engine._pick(x, y);
    }
    if (!hit || token !== this.loadToken) return null;
    const objectId = this.pickObjects.get(hit.object), materialId = this.pickMaterials.get(hit.material);
    const description = materialId ? this.materials.describe(materialId) : null;
    return objectId && materialId && description ? { objectId, materialId, name: description.name } : null;
  }

  select(objectId: string | null, materialId?: string | null) {
    this.pickRequest++;
    const object = objectId ? this.modelRoot.getObjectByProperty('uuid', objectId) : null;
    if (objectId && !object) return;
    if (materialId === undefined && object && (object as THREE.Mesh).isMesh) {
      materialId = toArray((object as THREE.Mesh).material)[0]?.uuid ?? null;
    }
    const light = objectId ? this.lights.describe(objectId) : null;
    set({ selection: { objectId, materialId: materialId ?? null }, light });
    this.publishMaterial(materialId ?? null, object?.name);
    if ((materialId || light) && window.matchMedia('(max-width: 768px)').matches === false) {
      useViewer.setState((s) => ({ ui: { ...s.ui, tab: 'material' } }));
    }
  }

  /** Edits a light; calls with the same `mergeKey` in quick succession collapse into one undo step. */
  setLightValues(lightId: string, values: Partial<LightValues>, label = 'Edit light', mergeKey?: string) {
    this.lights.set(lightId, values, label, mergeKey);
  }

  resetLight(lightId: string) {
    this.lights.reset(lightId);
  }

  selectMaterial(materialId: string, objectId: string) {
    this.select(objectId, materialId);
  }

  private publishMaterial(materialId: string | null, meshName?: string) {
    const description = materialId ? this.materials.describe(materialId) : null;
    const objectId = get().selection.objectId;
    const mesh = objectId ? this.modelRoot.getObjectByProperty('uuid', objectId) as THREE.Mesh | undefined : undefined;
    set({ material: materialId && description ? {
      id: materialId, meshName: meshName ?? '', ...description,
      displacementRange: displacementHeightRange(mesh?.geometry)
    } : null });
  }

  /**
   * Edits a material; each call is an undo step. Calls with the same
   * `mergeKey` in quick succession (a slider drag) collapse into one step.
   */
  setMaterialValues(materialId: string, values: MaterialValues, label = 'Edit material', mergeKey?: string) {
    this.materials.setValues(materialId, values, label, mergeKey);
  }

  /** Applies a value preset in place of the graph; one undo step. */
  applyMaterialPreset(materialId: string, values: MaterialValues, label: string) {
    cancelMaterialXImport(this, materialId);
    this.materials.setPreset(materialId, values, label);
  }

  setMaterialTextureSampling(materialId: string, slot: TextureKey, patch: Partial<TextureSampling>, label: string, mergeKey?: string) {
    this.materials.setTextureSampling(materialId, slot, patch, label, mergeKey);
  }

  /** Replaces the texture in a slot with an image file, or removes it with `null`. */
  async setMaterialTexture(materialId: string, slot: TextureKey, file: Blob | null, label: string) {
    try {
      await this.materials.setTexture(materialId, slot, file, label);
    } catch (error) {
      showToast(`Could not read the image: ${(error as Error).message}`, 'error');
    }
  }

  async setMaterialXHeight(materialId: string, name: string) {
    if (this.engine.backend !== 'webgpu') return false;
    const selected = get().material;
    if (selected?.id !== materialId) return false;
    const scale = Number(selected.values.displacementScale);
    try {
      return await this.materials.setMaterialXHeight(materialId, name,
        scale !== 0 ? scale : selected.displacementRange.max * .1);
    } catch (error) {
      showToast(`Could not read the height map: ${(error as Error).message}`, 'error');
      return false;
    }
  }

  /** Disconnects one graph-driven surface input so its material value applies; one undo step. */
  disconnectMaterialGraphInput(materialId: string, terminal: string, label: string) {
    const graph = this.materials.graph(materialId);
    if (graph && terminal in graph.terminal) this.materials.setGraph(materialId, disconnectGraphInput(graph, terminal), label);
  }

  /** The material's current graph; replace it with {@link setMaterialGraph}, never edit it in place. */
  materialGraph(materialId: string) {
    return this.materials.graph(materialId);
  }

  /** Replaces the material graph; one undo step, merged with quick edits of the same `mergeKey`. */
  setMaterialGraph(materialId: string, graph: MaterialGraph | null, label: string, mergeKey?: string) {
    this.materials.setGraph(materialId, graph, label, mergeKey);
  }

  /** Removes the material graph so every material value applies; one undo step. */
  clearMaterialGraph(materialId: string, label: string) {
    this.materials.setGraph(materialId, null, label);
  }

  /** Replaces the image of a graph image node with an image file; one undo step. */
  async setMaterialGraphImage(materialId: string, node: string, port: string, file: Blob, label: string) {
    try {
      await this.materials.setGraphImage(materialId, node, port, file, label);
    } catch (error) {
      showToast(`Could not read the image: ${(error as Error).message}`, 'error');
    }
  }

  /**
   * Downloads a Poly Haven texture set and applies it to a material, each map
   * as soon as it arrives so the set previews early; the whole pick is one
   * undo step. Slots the set has no map for are cleared, and the factors the
   * maps multiply are set to neutral values so the textures show as authored.
   * Returns whether every map was applied.
   */
  async applyPolyHavenTexture(
    materialId: string, id: string, name: string, resolution: TextureResolution,
    onProgress?: (loaded: number, total: number) => void, signal?: AbortSignal, displacement = false
  ) {
    try {
      const { urls, metal } = await polyHavenMaps(id, resolution, displacement && this.engine.backend === 'webgpu');
      if (signal?.aborted) return false;
      const entries = Object.entries(urls) as [TextureKey, string][];
      const loaded = new Array<number>(entries.length).fill(0);
      const totals = new Array<number>(entries.length).fill(0);
      const report = () => onProgress?.(loaded.reduce((a, b) => a + b, 0), totals.reduce((a, b) => a + b, 0));
      const merge = { key: `${materialId}:polyhaven:${++this.polyHavenPicks}`, ms: Infinity };
      // The maps carry the color, roughness and metalness; the other layers would hide them.
      const values: MaterialValues = {
        ...MATERIAL_BASE, baseColor: [1, 1, 1], baseMetalness: metal ? 1 : 0,
        ...(urls.metallicRoughnessMap || urls.roughnessMap ? { specularRoughness: 1 } : {})
      };
      // The first map to land also clears the slots of the previous set.
      let pending: Partial<Record<TextureKey, Blob | null>> | null = {
        map: null, normalMap: null, metallicRoughnessMap: null, roughnessMap: null, metalnessMap: null, displacementMap: null
      };
      // Maps are applied in arrival order, one at a time.
      let applying = Promise.resolve();
      await Promise.all(entries.map(async ([slot, url], i) => {
        const blob = await downloadPolyHavenMap(url, (bytes, total) => {
          loaded[i] = bytes;
          totals[i] = total;
          report();
        }, signal);
        applying = applying.then(async () => {
          if (signal?.aborted) return;
          const first = pending;
          pending = null;
          await this.materials.setTextures(materialId, { ...first, [slot]: blob },
            first ? values : {},
            `${name} textures`, merge);
        });
        await applying;
      }));
      return !signal?.aborted;
    } catch (error) {
      if (!signal?.aborted) showToast(`Could not load ${name} from Poly Haven: ${(error as Error).message}`, 'error');
      return false;
    }
  }

  /**
   * Imports a MaterialX document, with its textures or as a zip, into a
   * material as one undo step. The import replaces the whole material: every
   * value starts from the neutral base and every texture slot is set or cleared.
   */
  /** A model's own starting materials; they need its materials converted, so they follow its first sample. */
  private async applyMaterialXDefaults() {
    const defaults = this.materialXDefaults, token = this.loadToken;
    this.materialXDefaults = null;
    if (!defaults || !this.model) return;
    const materials = new Map<string, string>();
    this.model.root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh) for (const material of toArray(mesh.material)) materials.set(material.name, material.uuid);
    });
    for (const [name, sampleId] of Object.entries(defaults)) {
      const sample = MATERIALX_SAMPLES.find((entry) => entry.id === sampleId), materialId = materials.get(name);
      if (token !== this.loadToken) return;
      if (sample && materialId) await this.importMaterialX(materialId, materialXSampleFiles(sample), undefined, true);
    }
  }

  async importMaterialX(materialId: string, files: PathedFile[], signal?: AbortSignal, quiet = false) {
    const token = this.loadToken;
    let name = files[0]?.file.name ?? 'MaterialX';
    let imports=materialXImports.get(this);
    if(!imports){imports=new Map();materialXImports.set(this,imports);}
    imports.get(materialId)?.abort();
    const request = new AbortController(), model = this.modelGroup;
    imports.set(materialId, request);
    signal = signal ? AbortSignal.any([signal, request.signal]) : request.signal;
    try {
      const pkg=await readMaterialXPackage(files), material=parseMaterialXGraph(pkg.text);
      name=material.name;
      const warnings=[...material.warnings];
      if(material.graph||material.displacement)warnings.push(...await loadGraphImages(material,pkg));
      const maps:Partial<Record<TextureKey,Blob|null>>=Object.fromEntries(TEXTURE_KEYS.map(key=>[key,null]));
      let fallbackValues:MaterialValues={};
      // Constant fallback is available while a graph compiles; graph resources
      // remain the sole owners of connected surface images.
      try {
        const fallback=parseMaterialX(pkg.text);fallbackValues=fallback.values;
        await Promise.all(Object.entries(material.graph ? {} : fallback.maps).map(async ([slot,plan])=>{
          try{maps[slot as TextureKey]=await loadMapImage(plan!,pkg);}catch(error){warnings.push(`texture ${(error as Error).message}`);}
        }));
      } catch { /* Unsupported surface families retain the neutral material. */ }
      let displacement:Awaited<ReturnType<typeof loadMaterialXDisplacement>>;
      try{displacement=await loadMaterialXDisplacement(material,pkg);}
      catch(error){warnings.push(`displacement: ${(error as Error).message}`);displacement={file:null,values:{displacementScale:0,displacementBias:0},warnings:[]};}
      if(displacement){maps.displacementMap=displacement.file;warnings.push(...displacement.warnings);}
      signal?.throwIfAborted();
      if(token!==this.loadToken||imports.get(materialId)!==request||this.modelGroup!==model)return false;
      const materialXHeights=findMaterialXHeights(material,pkg);
      const applied=await this.materials.setTextures(materialId,maps,{...readMaterial(new OpenPBRMaterial()),...MATERIAL_BASE,...fallbackValues,...material.values,...displacement?.values,
        ...(materialXHeights.length ? {displacementScale:0,displacementBias:0} : {})},`${name} MaterialX`,undefined,undefined,material.graph??null,{...(displacement?.transform?{displacementMap:displacement.transform}:{})},signal,materialXHeights);
      if(!applied||signal?.aborted)return false;
      const parts=`${warnings.length} unsupported ${warnings.length===1?'part':'parts'}`;
      if(warnings.length)console.warn(`MaterialX ${name}: ${parts}\n${warnings.join('\n')}`);
      if(!quiet&&warnings.length)showToast(`Imported ${name} with ${parts} (details in the console)`,'warning');
      return true;
    } catch (error) {
      if(signal?.aborted||imports.get(materialId)!==request||this.modelGroup!==model)return false;
      showToast(`Could not import ${name}: ${(error as Error).message}`, 'error');
      return false;
    }
  }

  resetMaterial(materialId: string) {
    cancelMaterialXImport(this, materialId);
    this.materials.reset(materialId);
  }

  private flushMaterials = () => this.materials.flush();

  setVisible(objectId: string, visible: boolean) {
    const object = this.modelRoot.getObjectByProperty('uuid', objectId);
    if (!object) return;
    object.visible = visible;
    const update = (nodes: TreeNode[]): TreeNode[] => nodes.map((node) =>
      node.id === objectId ? { ...node, visible } : { ...node, children: update(node.children) });
    set({ tree: update(get().tree) });
  }

  /**
   * Outlines the material drop target, or else the selection. Any edit that
   * restarts the render hides the outline until edits settle; the box marks
   * objects the outline cannot draw.
   */
  private updateSelection(dt: number, restarted: boolean) {
    const state = get();
    const id = state.dropTarget ?? state.selection.objectId;
    const object = id && !state.ui.hidden ? this.modelRoot.getObjectByProperty('uuid', id) ?? null : null;
    // Animation, auto-rotation and focus pulls restart every frame without the user editing anything.
    const autonomous = this.viewSync.active || this.settings.autoRotate;
    const editing = !state.dropTarget && (this.dragging || (restarted && !autonomous));
    if (this.outline?.update(object, this.activeCamera(), editing, dt)) {
      if (state.selectionRect) set({ selectionRect: null });
      return;
    }
    this.updateSelectionRect(object);
  }

  private updateSelectionRect(object: THREE.Object3D | null) {
    if (!object || !isVisible(object)) {
      if (get().selectionRect) set({ selectionRect: null });
      return;
    }
    const box = new THREE.Box3().setFromObject(object);
    // Lights, cameras and empty groups have no extent to mark.
    if (box.isEmpty()) {
      if (get().selectionRect) set({ selectionRect: null });
      return;
    }
    const camera = this.activeCamera();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const corner = new THREE.Vector3();
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
      corner.project(camera);
      if (corner.z > 1) {
        if (get().selectionRect) set({ selectionRect: null });
        return;
      }
      minX = Math.min(minX, corner.x); maxX = Math.max(maxX, corner.x);
      minY = Math.min(minY, corner.y); maxY = Math.max(maxY, corner.y);
    }
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const rect = {
      x: Math.round(((minX + 1) / 2) * w), y: Math.round(((1 - maxY) / 2) * h),
      w: Math.round(((maxX - minX) / 2) * w), h: Math.round(((maxY - minY) / 2) * h),
      label: object.name || 'Object'
    };
    const prev = get().selectionRect;
    if (!prev || prev.x !== rect.x || prev.y !== rect.y || prev.w !== rect.w || prev.h !== rect.h) set({ selectionRect: rect });
  }

  // -------------------------------------------------------------- animation

  selectClip(index: number) {
    if (!this.mixer || !this.model) return;
    this.mixer.stopAllAction();
    const clip = this.model.animations[index];
    this.action = this.mixer.clipAction(clip);
    this.action.reset().play();
    this.action.paused = false;
    this.mixer.setTime(0);
    const loop = get().animation?.loop ?? true;
    this.action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
    this.action.clampWhenFinished = true;
    set({
      animation: {
        kind: 'clip', clips: this.model.animations.map((c, i) => c.name || `Clip ${i + 1}`),
        clip: index, playing: false, time: 0, duration: clip.duration,
        speed: get().animation?.speed ?? 1, loop
      }
    });
  }

  private evaluateSketch(sketch: SketchRuntime, time: number, dt = 0) {
    // A sketch may reset its projection even when only a light changes.
    if (!sketch.evaluate(time, dt)) return;
    setAspect(sketch.camera, this.viewAspect());
    this.lights.reapply();
    // The script may set its environment again; the viewer's lighting stays.
    if (this.sketchLook) this.applyBackground();
  }

  setAnimation(patch: Partial<{ playing: boolean; time: number; speed: number; loop: boolean }>) {
    const anim = get().animation;
    if (anim && this.model?.sketch) {
      const next = { ...anim, ...patch };
      if (!next.duration) next.playing = false;
      if (patch.playing && next.time >= next.duration) next.time = 0;
      next.time = THREE.MathUtils.clamp(next.time, 0, next.duration);
      this.evaluateSketch(this.model.sketch, next.time);
      set({ animation: next });
      return;
    }
    if (!anim || !this.action || !this.mixer) return;
    if (patch.time !== undefined) {
      this.action.time = Math.min(Math.max(patch.time, 0), anim.duration);
      this.mixer.update(0);
    }
    if (patch.loop !== undefined) this.action.setLoop(patch.loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
    if (patch.playing && !anim.loop && this.action.time >= anim.duration - 1e-3) {
      this.action.reset().play();
    }
    set({ animation: { ...anim, ...patch, time: this.action.time } });
  }

  // ----------------------------------------------------------------- export

  private exportFileName(samples: number, extension: ExportFormat | VideoFormat | 'zip', suffix?: string) {
    const base = (get().model?.name ?? 'mutracer').replace(/\.[^.]+$/, '');
    return `mutracer-${base}${suffix ? `-${suffix}` : ''}-${samples}spp.${extension}`;
  }

  /** Downloads the displayed viewport at its current size without restarting accumulation. */
  async downloadViewportImage(format: ExportFormat = 'png') {
    if (this.exporting) return;
    try {
      const render = this.displayed ?? this.final;
      const samples = format === 'exr' ? render.samples : this.displaySamples(render);
      if (samples === 0) throw new Error('The viewport has not rendered an image yet');
      if (format === 'png') {
        const name = this.exportFileName(samples, 'png', 'viewport');
        const direct = this.host.saveTargetPng(render, name);
        if (direct) {
          if (await direct) showToast(`Saved ${name}`, 'success');
          return;
        }
      }
      const blob = await this.captureImage(format === 'exr' ? EXR_MIME : 'image/png');
      this.downloadImage(blob, samples, 'viewport');
    } catch (error) {
      showToast(`Export failed: ${(error as Error).message}`, 'error');
    }
  }

  async exportImage(options: ExportOptions, motion?: Motion) {
    if (this.exporting) return;
    try {
      if (motion) {
        const format = options.format ?? 'png';
        const blob = await this.renderAnimation(options, motion);
        this.downloadImage(blob, options.samples, `${motion.kind}-${motion.fps}fps-${format}`);
        return;
      }
      if (options.format !== 'exr' && this.host.isNative) {
        const name = this.exportFileName(options.samples, 'png');
        const saved = await this.withExportRender(options, false, (image) => this.host.saveTargetPng(image, name)!);
        if (saved) showToast(`Saved ${name}`, 'success');
        return;
      }
      const blob = await this.renderImage(options);
      this.downloadImage(blob, options.samples);
    } catch (error) {
      if ((error as Error).name !== 'AbortError') showToast(`Export failed: ${(error as Error).message}`, 'error');
    }
  }

  renderAnimation(options: ExportOptions, motion: Motion): Promise<Blob> {
    const format = options.format ?? 'png';
    const exr = format === 'exr';
    return this.withExportSession(options, signal =>
      renderSequence(motion, format, signal, count => this.animationFrames(options, motion, count, exr, signal)));
  }

  async renderVideo(options: ExportOptions, motion: Motion, format: VideoFormat): Promise<VideoResult> {
    if (options.transparent || options.format === 'exr') throw new Error('Video requires opaque PNG frames.');
    const name = this.exportFileName(options.samples, format, `${motion.kind}-${motion.fps}fps`);
    const blob = await this.withExportSession(options, async signal => {
      set({export: {...get().export!, stage: 'encoder'}});
      const {encodeVideo} = await import('./videoExport');
      const frames = checkedFrames(motion, signal, count => this.animationFrames(options, motion, count, false, signal));
      return encodeVideo(format, options.width, options.height, motion.fps, frames, signal,
        () => set({export: {...get().export!, stage: 'finishing'}}));
    });
    return {name, blob, save: () => this.saveExport(blob, name)};
  }

  private async *animationFrames(options: ExportOptions, motion: Motion, count: number, exr: boolean, signal: AbortSignal) {
    if (motion.temporal) {
      const reason = temporalUnavailable(this.host.isNative ? 'Native' : get().backend.name, this.settings.output, options.transparent);
      if (exr || reason) throw new Error(reason ?? 'Temporal denoising requires PNG.');
      const image = this.exportTarget(options, false, true);
      try {
        yield* temporalFrames(image, {
          count, settings: motion.temporal, signal,
          pose: index => this.exportPose(options, {motion, index, count}),
          firstOutput: (firstOutput, temporalPlan) => set({export: {...get().export!, firstOutput, temporalPlan}}),
          filtering: filtered => set({export: {...get().export!, stage: 'filtering', filtered}}),
          encoded: filtered => set({export: {...get().export!, filtered}})
        }, OIDN_WEIGHTS);
      } finally { image.dispose(); }
      return;
    }
    for (let index = 0; index < count; ++index) {
      signal.throwIfAborted();
      yield await this.renderFrame(options, exr, image => exr ? exportExr(image, options.transparent)
        : this.engine.display.toBlob(image, {type: 'image/png'}), {motion, index, count});
    }
  }

  private downloadImage(blob: Blob, samples: number, suffix?: string) {
    const extension = blob.type === 'application/zip' ? 'zip' : blob.type === EXR_MIME ? 'exr' : 'png';
    const name = this.exportFileName(samples, extension, suffix);
    this.saveExport(blob, name);
  }

  private saveExport(blob: Blob, name: string) {
    this.host.saveBlob(
      blob,
      name,
      (savedName) => showToast(`Saved ${savedName}`, 'success'),
      (message) => showToast(message, 'error')
    );
  }

  captureImage(type = 'image/png', quality?: number): Promise<Blob> {
    const render = this.displayed ?? this.final;
    return type === EXR_MIME ? exportExr(render, this.settings.background === 'transparent')
      : this.engine.display.toBlob(render, {type, quality});
  }

  private async withExportRender<T>(options: ExportOptions, exr: boolean, consume: (image: Render) => Promise<T>): Promise<T> {
    return this.withExportSession(options, () => this.renderFrame(options, exr, consume));
  }

  private async withExportSession<T>(options: ExportOptions, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.exporting) throw new Error('A render is already running');
    this.frameTiming?.suspend();
    this.handoff.cancel();
    this.temporal?.reset();
    this.resetNavigationInput();
    this.exporting = true; this.exportAbort = new AbortController();
    const background = this.settings.background;
    const exportBackground = options.transparent ? 'transparent' : background === 'transparent' ? 'environment' : background;
    const action = this.action;
    const time = action?.time;
    set({export: {stage: 'final', samples: 0, target: options.samples}});
    try {
      if (exportBackground !== background) { this.settings = {...this.settings, background: exportBackground}; this.applyBackground(); }
      return await run(this.exportAbort.signal);
    } finally {
      try {
        if (action && action === this.action && time !== undefined && action.time !== time) {
          action.time = time;
          this.mixer?.update(0);
        }
        if (!this.disposed) {
          this.settings = get().settings; this.applyBackground();
          this.sync.update(); this.viewSync.update(); this.engine.update();
        }
      } finally {
        this.exporting = false; this.exportAbort = null; set({export: null});
      }
    }
  }

  private async renderFrame<T>(options: ExportOptions, exr: boolean, consume: (image: Render) => Promise<T>,
    sequence?: {motion: Motion; index: number; count: number}): Promise<T> {
    const pose = this.exportPose(options, sequence);
    const image = this.exportTarget(options, exr);
    try {
      await image.converge(pose);
      pose.signal?.throwIfAborted();
      return await consume(image);
    } finally { image.dispose(); }
  }

  private exportPose(options: ExportOptions, sequence?: {motion: Motion; index: number; count: number}): ConvergeOptions {
    const signal = this.exportAbort!.signal;
    const progress = sequence && {frame: sequence.index + 1, frames: sequence.count,
      ...(sequence.motion.temporal && {filtered: get().export?.filtered ?? 0, firstOutput: get().export?.firstOutput,
        temporalPlan: get().export?.temporalPlan})};
    if (sequence) {
      set({export: {stage: 'final', samples: 0, target: options.samples, ...progress}});
      if (sequence.motion.kind === 'clip') {
        if (!this.action || !this.mixer) throw new Error('Select an animation clip first.');
        this.action.time = sequence.index / sequence.motion.fps;
        this.mixer.update(0);
      }
    }
    const source = this.activeCamera();
    source.updateWorldMatrix(true, false);
    const camera = source.clone();
    // A detached clone must retain the model camera's full parent transform.
    camera.matrixAutoUpdate = false;
    if (sequence?.motion.kind === 'turntable') {
      const pivot = source === this.camera ? this.controls.target :
        modelCameraPivot(source, this.modelBounds().getCenter(new THREE.Vector3()));
      camera.matrix.copy(orbitMatrix(source.matrixWorld, pivot, sequence.index / sequence.count));
    } else camera.matrix.copy(source.matrixWorld);
    camera.matrixWorldNeedsUpdate = true;
    setAspect(camera, options.width / options.height);
    this.sync.update(); this.viewSync.update(); this.engine.update();
    return {samples: options.samples, camera: this.lensCamera(camera, this.pull?.to ?? this.settings.focusDistance),
      signal, previewIntervalMs: 250,
      onProgress: ({stage, samples, targetSamples}) => set({export: {stage, samples, target: targetSamples, ...progress}})};
  }

  private exportTarget(options: ExportOptions, exr: boolean, temporal = false) {
    return createRender(this.engine, {width: options.width, height: options.height,
      aovs: exr ? [] : VIEWER_AOVS.filter(kind => kind === this.settings.output), aovSamples: this.final.aovSamples,
      maxSamples: options.samples, bounces: this.final.bounces, clamping: this.final.clamping, caustics: this.final.caustics,
      samplingPattern: this.final.samplingPattern, bevel: this.final.bevel, bevelSamples: this.final.bevelSamples,
      dispersionWavelengths: this.final.dispersionWavelengths, directLightCandidates: this.final.directLightCandidates,
      alphaBlendStrategy: this.final.alphaBlendStrategy, transmissiveOutputAlphaMin: this.final.transmissiveOutputAlphaMin,
      denoiser: !temporal && !exr && this.final.denoiser ? {...this.final.denoiser, schedule: 'converged'} : null});
  }

  /** Renders an independent fixed-size image without resizing the viewport. */
  renderImage(options: ExportOptions, type = options.format === 'exr' ? EXR_MIME : 'image/png', quality?: number): Promise<Blob> {
    const exr = type === EXR_MIME;
    return this.withExportRender(options, exr, async (image) => {
      if (exr) {
        const blob = await exportExr(image, options.transparent);
        this.exportAbort?.signal.throwIfAborted();
        return blob;
      }
      return this.engine.display.toBlob(image, {type, quality});
    });
  }

  cancelExport() {
    this.exportAbort?.abort();
  }

  /** The current scene and settings as a standalone MuTracer program. */
  code() {
    const s = this.settings, state = get();
    const camera = this.activeCamera();
    camera.updateWorldMatrix(true, false);
    const position = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
    const focusDistance = this.pull?.to ?? s.focusDistance;
    // Model cameras have no orbit target; aim at the focus plane.
    const target = s.cameraIndex < 0 ? this.controls.target.clone()
      : camera.getWorldDirection(new THREE.Vector3()).multiplyScalar(focusDistance).add(position);
    const preset = state.model?.presetId ? MODEL_PRESETS.find((p) => p.id === state.model!.presetId) : undefined;
    const env = ENVIRONMENT_PRESETS.find((p) => p.id === s.envId);
    const grounded = autoGroundedSkybox(state.modelRadius, s.groundedHeight);
    const anim = state.animation;
    const metadataLights: NonNullable<Parameters<typeof generateCode>[0]['metadataLights']> = [];
    this.model?.root.traverse((object) => {
      if (!object.userData.mutracerMetadataLight) return;
      const light = object as THREE.DirectionalLight;
      metadataLights.push({ color: [light.color.r, light.color.g, light.color.b], intensity: light.intensity,
        position: light.getWorldPosition(new THREE.Vector3()).toArray(), target: light.target.getWorldPosition(new THREE.Vector3()).toArray() });
    });
    return generateCode({
      settings: { ...s, resolutionScale: this.final.resolutionScale },
      modelUrl: preset ? preset.url : state.model?.sourceUrl ?? null,
      pbrt: !!this.model?.pbrt,
      environmentUrl: env ? environmentUrl(env, s.envResolution) : null,
      blackEnvironment: s.envId === 'model' && !this.model?.lighting?.environment,
      metadataLights,
      camera: {
        projection: isOrthographic(camera) ? 'orthographic' : 'perspective',
        fov: isOrthographic(camera) ? 0 : camera.fov,
        halfHeight: isOrthographic(camera) ? (camera.top - camera.bottom) / 2 : 0,
        zoom: camera.zoom, near: camera.near, far: camera.far,
        position: position.toArray(), target: target.toArray(), up: camera.up.toArray()
      },
      focusDistance,
      metersPerUnit: s.metersPerUnit ?? state.lens.guessedMetersPerUnit,
      groundSize: this.ground.scale.x,
      grounded: { height: grounded.height, radius: s.groundedRadius ?? grounded.radius },
      studioLights: (this.studioRig.children as THREE.RectAreaLight[]).map((light) => ({
        name: light.name, intensity: light.intensity, width: light.width, height: light.height,
        position: light.position.toArray(), quaternion: light.quaternion.toArray() as [number, number, number, number]
      })),
      animation: anim?.playing ? { clip: anim.clip, speed: anim.speed, loop: anim.loop } : null
    });
  }

  /** {@link code} as Markdown with the viewer state, for coding agents. */
  agentMarkdown() {
    const s = this.settings, model = get().model;
    // The view fit rewrites the focus distance; it only matters with depth of field.
    const changed = Object.fromEntries((Object.keys(s) as (keyof Settings)[])
      .filter((key) => s[key] !== DEFAULT_SETTINGS[key] && !(key === 'focusDistance' && !(s.fStop > 0)))
      .map((key) => [key, s[key]]));
    return formatForAgent(this.code(), {
      modelName: model?.name ?? null,
      credit: model?.credit ?? null,
      viewerUrl: model?.presetId ? location.href : null,
      changedSettings: changed
    });
  }

  // ------------------------------------------------------------ render loop

  private resize() {
    this.needsResize = false;
    const nativeSize = this.host.nativeSize();
    if (nativeSize) {
      const [width, height] = nativeSize;
      this.engine.display.setSize(width, height);
      this.final.resolutionScale = renderResolutionScale(this.settings, height);
      setAspect(this.activeCamera(), width / Math.max(1, height));
      return;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const frame = this.canvas.parentElement;
    if (frame) {
      const aspect = this.settings.outputAspect;
      const width = aspect ? Math.min(frame.clientWidth, frame.clientHeight * aspect) : frame.clientWidth;
      const height = aspect ? width / aspect : frame.clientHeight;
      this.canvas.style.width = `${width}px`; this.canvas.style.height = `${height}px`; this.canvas.style.margin = 'auto';
    }
    const width = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    const size = this.engine.display.canvas;
    if (size.width !== width || size.height !== height) {
      this.handoff.cancel();
      this.temporal?.reset();
      this.engine.display.setSize(width, height);
    }
    this.final.resolutionScale = renderResolutionScale(this.settings, height);
    setAspect(this.activeCamera(), this.viewAspect());
  }

  private frame = (now: number) => {
    this.raf = requestAnimationFrame(this.frame);
    const dt = Math.min((now - (this.lastTime || now)) / 1000, 0.1);
    this.lastTime = now;
    const timing = this.frameTiming;
    if (this.exporting) { timing?.suspend(); return; }
    const debug = get().ui.debug;
    timing?.setDevice(debug || this.temporalAvailable ? this.engine.device : undefined);
    if (this.needsResize) this.resize();

    const anim = get().animation;
    if (anim && this.model?.sketch) {
      // Several batches can arrive between frames. Rebuild the inspector only once.
      if (this.sketchDirty) {
        this.sketchDirty = false;
        this.refreshSketch(this.model);
      }
      const next = anim.playing ? advanceTimeline(anim, dt) : anim;
      this.evaluateSketch(this.model.sketch, next.time, dt);
      if (next !== anim) set({ animation: next });
    }
    if (anim?.playing && this.mixer && this.action) {
      this.mixer.update(dt * anim.speed);
      const finished = !anim.loop && this.action.time >= anim.duration - 1e-3;
      if (now - this.lastPublish > 100 || finished) {
        set({ animation: { ...anim, time: this.action.time, playing: !finished } });
      }
    }

    this.updateNavigation(dt);
    if (get().paused) {
      timing?.suspend();
      this.publishStats('paused', now, true);
      this.updateSelection(dt, false);
      return;
    }
    if (this.tickTemporal(performance.now())) {
      const finished = this.stationary.finished(this.settings.maxSamples);
      this.publishStats(finished ? 'finished' : 'previewing', now, false);
      this.updateSelection(dt, !finished);
      return;
    }
    timing?.beginProgressive(debug);
    if (!this.host.isNative) this.final._setProgressiveDenoiseMinSamples(this.handoff.waiting ? this.settings.previewHandoffSamples : 1);
    const phase = this.loop.tick();
    if (phase === 'error') this.handoff.finalFailed();
    timing?.endProgressive(phase !== 'previewing' && phase !== 'converging' && phase !== 'denoising');
    this.publishLens(this.activeCamera());
    const shown = phase === 'previewing' || this.host.stationarySamples?.() !== undefined ? this.preview : this.final;
    if (!this.handoff.waiting && this.displaySamples(shown) > 0) this.displayed = shown;
    // Query only after the renderer uploads the current animation pose and
    // camera. Readback runs alongside subsequent frames.
    if (phase !== 'preparing' && phase !== 'compiling' && phase !== 'error') {
      this.updateAutofocus(now);
    }
    this.publishStats(phase, now, false);
    // Previews and preparation follow edits; final samples drop when accumulation restarts.
    const samples = this.displaySamples(this.final);
    const restarted = phase === 'previewing' || phase === 'preparing' || phase === 'compiling' || samples < this.outlineSamples;
    this.outlineSamples = samples;
    this.updateSelection(dt, restarted);
  };

  private get interactivePreviewEnabled() {
    return !this.benchmark;
  }

  private get temporalEnabled() {
    return OIDN3_PREVIEW_AVAILABLE && this.interactivePreviewEnabled && temporalDenoiseEnabled(this.settings) &&
      this.engine.backend === 'webgpu' && !this.host.isNative;
  }

  /** Whether temporal preview can render: enabled, and its history has not failed for the current shot. */
  private get temporalAvailable() {
    return this.temporalEnabled && this.temporal?.state !== 'failed';
  }

  private cutTemporalPreview() {
    this.stationary.reset();
    this.temporalResolution.resetMeasurements();
    this.temporal?.cut();
    this.host.cutTemporalPreview();
  }

  /**
   * Renders camera and scene motion through the interactive temporal denoiser.
   * Returns false when the progressive loop can render.
   */
  private tickTemporal(now: number): boolean {
    const enabled = this.temporalEnabled;
    if (!enabled) this.temporal?.stop();
    if (this.temporal?.state === 'running') return true;
    if (!enabled || this.awaitingFirstSample) {
      this.handoff.cancel();
      this.setTemporalActive(false);
      this.temporalResolution.setMoving(false);
      this.temporalChange = undefined;
      return false;
    }
    const s = this.settings, resolution = this.temporalResolution;
    const canvas = this.engine.display.canvas;
    resolution.setViewport(canvas);
    // Until a temporal frame is measured, size the history from the final render's sample time.
    const final = this.final, sampleMs = final.gpuSampleTimeMs;
    resolution.estimate(sampleMs && sampleMs * canvas.width * canvas.height / (final.width * final.height));
    const dimensions = resolution.resolution;
    if (!dimensions) {
      this.temporal?.stop();
      this.handoff.cancel();
      this.setTemporalActive(false);
      resolution.setMoving(false);
      return false;
    }
    const config: TemporalPreviewConfig = {
      resolutionScale: dimensions.scale, outputScale: dimensions.outputScale, samples: 1, bounces: s.previewBounces,
      samplingPattern: s.samplingPattern, clamping: s.clamping, caustics: causticOptions(s),
    };
    const temporal = this.temporal ??= new TemporalPreview(this.engine, () => {
      this.displayed = this.temporal!.directPresentationRender;
      this.stationary.presented(this.temporal!.directPresentationRender.samples);
      this.handoff.temporalPresented();
    });
    if (!this.prepareTemporal(temporal, config)) return false;
    const before = this.engine._inputs;
    try {
      this.sync.update(); this.viewSync.update();
      this.engine.update();
    } catch { this.stationary.reset(); return false; }
    const after = this.engine._inputs;
    const motion = temporalMotion(this.temporalChange, now, this.loop.idleMs,
      after.scene !== before.scene, after.camera !== before.camera, this.dragging || this.sync.active || this.viewSync.active);
    this.temporalChange = motion.change;
    resolution.setMoving(motion.moving);
    const action = this.stationary.next(motion.moving, s.keepTemporalPreview, after, s.maxSamples);
    if (action === 'finished') return true;
    if (action === 'handoff') {
      temporal.compile(config, now);
      this.handoff.motionStopped();
      return false;
    }
    clearTimeout(this.temporalContinuation);
    const timing = this.frameTiming ??= new FrameTiming(this.engine.display, this.preview, this.final);
    timing.setDevice(this.engine.device);
    const start = performance.now();
    void temporal.step(config, timing.beginTemporal(temporal.directPresentationRender), this.canPresentTemporal, async () => {
      const gpu = await timing.temporalGpu;
      // The fence also bounds timing when timestamps are unavailable. Include the
      // time to read the query and yield between successive preview jobs.
      const elapsed = performance.now() - start;
      resolution.record(Math.max(gpu?.totalMs ?? 0, elapsed) + 2, gpu, timing.temporalIntervalMs);
    }).then(shown => {
      if (shown && this.canPresentTemporal()) {
        // Yield to input and rendering tasks between GPU-backed frames.
        this.temporalContinuation = setTimeout(this.continueTemporal, 0);
      }
    }).catch(this.handleTemporalError);
    this.publishLens(this.activeCamera());
    this.updateAutofocus(now);
    return true;
  }

  private prepareTemporal(temporal: TemporalPreview, config: TemporalPreviewConfig) {
    void temporal.prepare(config)?.catch(this.handleTemporalError);
    // The regular preview covers the frames until the history is prepared, and after a failure.
    const ready = temporal.state !== 'preparing' && temporal.state !== 'failed';
    this.setTemporalActive(ready);
    if (!ready) this.handoff.cancel();
    return ready;
  }

  private canPresentTemporal = () => !this.disposed && !this.exporting && !get().paused &&
    !this.awaitingFirstSample && !this.needsResize && this.temporalEnabled;

  private continueTemporal = () => {
    this.temporalContinuation = undefined;
    // The display loop owns resize, animation sampling and final handoff.
    if (this.canPresentTemporal() && !document.hidden) this.tickTemporal(performance.now());
  };

  private createHandoff() {
    const display = this.engine.display, canvas = this.canvas;
    return new TemporalHandoff<Render, HTMLCanvasElement>({
      final: this.final,
      now: () => performance.now(),
      inspect: render => ({complete: render._complete, samples: render.samples, maxSamples: render.maxSamples,
        denoisedSamples: render._denoisedSampleCount, finished: render.status === 'finished'}),
      denoise: () => ({enabled: this.settings.denoise, whileConverging: this.settings.denoiseWhileConverging}),
      minSamples: () => this.settings.previewHandoffSamples,
      present: render => display.present(render),
      setPresenter: presenter => this.loop._setTickPresenter(presenter),
      canFade: () => canvas.isConnected && !display.hdrOutputEnabled && this.settings.background !== 'transparent' &&
        !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
      capture: () => display._readPresentedSDR()?.then(image => {
        const snapshot = document.createElement('canvas');
        snapshot.width = image.width;
        snapshot.height = image.height;
        const context = snapshot.getContext('2d');
        if (!context) return null;
        context.putImageData(image, 0, 0);
        snapshot.className = 'viewport__canvas viewport__handoff';
        snapshot.style.cssText = canvas.style.cssText;
        snapshot.setAttribute('aria-hidden', 'true');
        return snapshot;
      }),
      fade: (snapshot, duration) => {
        canvas.after(snapshot);
        const animation = snapshot.animate([{opacity: 1}, {opacity: 0}], {duration, fill: 'both'});
        return {finished: animation.finished, cancel() { animation.cancel(); snapshot.remove(); }};
      },
    });
  }

  private setTemporalActive(active: boolean) {
    if (!active) this.stationary.reset();
    if (active === this.temporalActive) return;
    this.temporalActive = active;
    // Keep regular previews responsive while the temporal history is being prepared.
    for (const sync of [this.sync, this.viewSync]) active ? this.loop.removeSync(sync) : this.loop.addSync(sync);
    // A restarted final keeps showing the last temporal frame instead of an older preview.
    this.final.fallback = this.interactivePreviewEnabled && !active ? this.preview : null;
  }

  private handleTemporalError = (error: unknown) => {
    if (this.disposed || this.temporalResolution.rejectPendingTrial()) return;
    const message = error instanceof Error ? error.message : String(error);
    showToast(`Temporal preview paused until the size or preview settings change: ${message}`, 'error');
  };

  private displaySamples(render: Render): number {
    return VIEWER_AOVS.some(kind => kind === this.settings.output) ? render.aovSamplesRendered : render.samples;
  }

  private publishStats(phase: RenderPhase, now: number, force: boolean) {
    const samples = this.stationary.samples ?? this.host.stationarySamples?.() ?? (phase === 'previewing' ? 0 : this.displaySamples(this.final));
    // Restarted accumulation (an edit, a camera move or an animation frame).
    if (samples < this.lastSamples || samples <= 1) this.sampleStart = now;
    // Time stops at the last added sample, so it freezes once rendering finishes.
    if (samples !== this.lastSamples) this.lastSampleTime = now;
    this.lastSamples = samples;
    if (this.awaitingFirstSample) {
      const loading = get().loading;
      // Preparation keeps the previous scene's accumulation alive. Only a
      // rendering phase can confirm that the newly loaded model has a sample.
      const hasNewSample = (samples > 0 && (phase === 'converging' || phase === 'denoising' || phase === 'finished')) ||
        (phase === 'previewing' && (this.displayed ? this.displaySamples(this.displayed) : 0) > 0);
      if (hasNewSample || phase === 'error') {
        this.awaitingFirstSample = false;
        set({ loading: null });
        if (hasNewSample) void this.applyMaterialXDefaults();
      } else if (loading) {
        const stage = phase === 'compiling' ? 'shaders'
          : phase === 'preparing' ? 'bvh' : loading.sketch ? 'firstFrame' : loading.stage;
        if (loading.stage !== stage) set({ loading: { ...loading, stage } });
      }
    }
    const prev = get().stats;
    if (!force && phase === prev.phase && now - this.lastPublish < 120) return;
    this.lastPublish = now;
    const elapsed = samples > 1 ? Math.max(0, this.lastSampleTime - this.sampleStart) / 1000 : 0;
    const size = {width: this.final.width, height: this.final.height};
    if (prev.phase === phase && prev.samples === samples && prev.elapsed === elapsed &&
      prev.width === size.width && prev.height === size.height) return;
    set({
      stats: {
        phase, samples, elapsed,
        msPerSample: samples > 1 ? (elapsed * 1000) / (samples - 1) : 0,
        width: size.width, height: size.height
      }
    });
  }

}

/** Window in which another click on the same mesh selects its enclosing group. */
const REPEAT_CLICK_MS = 1500;

const toArray = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);

function isVisible(object: THREE.Object3D) {
  for (let o: THREE.Object3D | null = object; o; o = o.parent) if (!o.visible) return false;
  return true;
}

/** "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Max, …)" -> "Apple M3 Max". */
function shortAdapterName(name: string) {
  const renderer = /Renderer: ([^,)]+)/.exec(name)?.[1];
  const angle = /^ANGLE \(([^,]+), ([^,(]+)/.exec(name);
  return (renderer ?? angle?.[2] ?? name).trim();
}

/** Sets the frame aspect, keeping an orthographic camera's height and center. */
function setAspect(camera: ViewCamera, aspect: number) {
  if (isOrthographic(camera)) {
    const halfWidth = ((camera.top - camera.bottom) / 2) * aspect;
    const centerX = (camera.left + camera.right) / 2;
    camera.left = centerX - halfWidth;
    camera.right = centerX + halfWidth;
  } else {
    camera.aspect = aspect;
  }
  camera.updateProjectionMatrix();
}
