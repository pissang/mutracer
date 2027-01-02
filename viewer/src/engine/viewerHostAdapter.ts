import type * as THREE from 'three';
import type { Engine, EngineInfo, Render } from '@meimu/mutracer';
import { NativeRenderHost, type NativeModelFiles, type NativeRender } from './NativeRenderHost';
import type { LoadedModel, LoadProgress, ModelSource } from './loadModel';
import type { NavigationInput } from './firstPersonNavigation';
import type { ViewerOrbitControls } from './orbitControls';
import { SelectionOutline } from './selectionOutline';
import type { ViewerEngineEvents } from './ViewerEngine';
import type { PathedFile } from './droppedFiles';

export interface HostViewportCallbacks {
  getCameraTarget(boundsChanged: boolean): [number, number, number];
  onOpenModel(path: string): void;
  onResize(): void;
  onViewportClick(x: number, y: number, alt: boolean): void;
  onNavigationInput(input: NavigationInput): void;
  onPointerCaptureLost(): void;
  onCamera(matrix: number[], target: number[], zoom: number): void;
}

export interface HostOpenFileHandlers {
  onHostModel(path: string): Promise<void>;
  onFiles(files: PathedFile[]): Promise<void>;
  onError(error: unknown): void;
}

export type InitialHostModel =
  | { kind: 'recovered' }
  | { kind: 'model'; source: ModelSource }
  | null;

/** Platform-specific boundary between WebEngine and the browser or native WebView host. */
export interface ViewerHostAdapter {
  readonly isNative: boolean;
  backendName(info: EngineInfo): 'WebGPU' | 'Native';
  createSelectionOutline(canvas: HTMLCanvasElement, group: THREE.Group): SelectionOutline | null;
  bindViewport(controls: ViewerOrbitControls, callbacks: HostViewportCallbacks): void;
  setNavigationEnabled(enabled: boolean): void;
  usesNativePointerCapture(): boolean;
  capturePointer(capture: boolean): Promise<boolean>;
  nativeSize(): [number, number] | undefined;
  viewAspect(canvas: HTMLCanvasElement): number;
  stationarySamples?(): number | undefined;
  frameTiming?(): import('./frameTiming').ViewerFrameTiming | undefined;
  subscribeFrame(
    listener: (value: ViewerEngineEvents['frame']) => void
  ): (() => void) | null;
  openFiles(handlers: HostOpenFileHandlers): void;
  loadHostModel(source: ModelSource, progress: LoadProgress, signal: AbortSignal): Promise<LoadedModel> | null;
  loadHostPath(path: string, progress: LoadProgress, signal: AbortSignal): Promise<LoadedModel> | null;
  takeInitialModel(): Promise<InitialHostModel>;
  cachePathResolver(): ((path: string) => Promise<ModelSource>) | undefined;
  cutTemporalPreview(): void;
  saveTargetPng(render: Render, name: string): Promise<boolean> | null;
  saveBlob(blob: Blob, name: string, onSaved: (name: string) => void, onError: (message: string) => void): void;
}

function createWebHostAdapter(): ViewerHostAdapter {
  return {
    isNative: false,
    backendName: () => 'WebGPU',
    createSelectionOutline: (canvas, group) => new SelectionOutline(canvas, group),
    bindViewport: () => {},
    setNavigationEnabled: () => {},
    usesNativePointerCapture: () => false,
    capturePointer: async () => false,
    nativeSize: () => undefined,
    viewAspect: (canvas) => canvas.clientWidth / Math.max(1, canvas.clientHeight),
    subscribeFrame: () => null,
    openFiles: () => {
      document.getElementById('open-files')?.click();
    },
    loadHostModel: () => null,
    loadHostPath: () => null,
    takeInitialModel: async () => null,
    cachePathResolver: () => undefined,
    cutTemporalPreview: () => {},
    saveTargetPng: () => null,
    saveBlob: (blob, name, onSaved) => {
      const link = document.createElement('a');
      link.download = name;
      const url = URL.createObjectURL(blob);
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      onSaved(link.download);
    }
  };
}

function createNativeHostAdapter(host: NativeRenderHost): ViewerHostAdapter {
  return {
    isNative: true,
    backendName: () => 'Native',
    createSelectionOutline: () => null,
    bindViewport: (controls, callbacks) => {
      controls.disconnect();
      host.onOpenModel = callbacks.onOpenModel;
      host.onResize = callbacks.onResize;
      host.onViewportClick = callbacks.onViewportClick;
      host.onCamera = callbacks.onCamera;
      host.onNavigationInput = callbacks.onNavigationInput;
      host.onPointerCaptureLost = callbacks.onPointerCaptureLost;
      host.getCameraTarget = callbacks.getCameraTarget;
    },
    setNavigationEnabled: enabled => host.setNavigationEnabled(enabled),
    usesNativePointerCapture: () => host.usesNativePointerCapture(),
    capturePointer: capture => host.transport.request<boolean>('capturePointer', { capture }),
    nativeSize: () => host.nativeSize,
    viewAspect: (canvas) =>
      host.nativeSize
        ? host.nativeSize[0] / Math.max(1, host.nativeSize[1])
        : canvas.clientWidth / Math.max(1, canvas.clientHeight),
    frameTiming: () => host.frameTiming,
    stationarySamples: () => host.stationarySamples,
    subscribeFrame: listener => host.frames.on('frame', listener),
    openFiles: ({ onHostModel, onFiles, onError }) => {
      void host.transport
        .request<string[]>('openFiles')
        .then(async (paths) => {
          if (!paths.length) return;
          const model = paths.find((path) => /\.(glb|gltf)$/i.test(path));
          if (model) {
            await onHostModel(model);
            return;
          }
          const files = await host.transport.request<NativeModelFiles>('readFiles', { paths });
          await onFiles((await host.readModelSource(files)).files);
        })
        .catch(onError);
    },
    loadHostModel: (source, progress, signal) =>
      source.hostPath ? host.loadHostModel(source, progress, signal) : null,
    loadHostPath: (path, progress, signal) =>
      host.modelSource(path).then((source) => host.loadHostModel(source, progress, signal)),
    takeInitialModel: async () => {
      await host.init();
      if (new URLSearchParams(location.search).has('recovered')) return { kind: 'recovered' };
      const bridgeWindow = window as Window & { mutracerInitialModel?: NativeModelFiles };
      const initial = bridgeWindow.mutracerInitialModel;
      if (!initial) return null;
      delete bridgeWindow.mutracerInitialModel;
      return { kind: 'model', source: await host.modelSource(initial) };
    },
    cachePathResolver: () => (path) => host.modelSource(path),
    cutTemporalPreview: () => {
      host.temporalCut++;
    },
    saveTargetPng: (render, name) => host.saveTargetImage(render as NativeRender, name),
    saveBlob: (blob, name, onSaved, onError) => {
      void blob
        .arrayBuffer()
        .then((buffer) => host.upload(new Uint8Array(buffer)))
        .then((payload) => host.transport.request<boolean>('save', { blob: payload, name }))
        .then((saved) => {
          if (saved) onSaved(name);
        })
        .catch((error: Error) => onError(error.message));
    }
  };
}

export function createViewerHostAdapter(engine?: Engine): ViewerHostAdapter {
  return engine instanceof NativeRenderHost
    ? createNativeHostAdapter(engine)
    : createWebHostAdapter();
}
