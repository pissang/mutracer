export type NativeWindowResizeDirection =
    | 'north'
    | 'south'
    | 'east'
    | 'west'
    | 'northEast'
    | 'northWest'
    | 'southEast'
    | 'southWest';

export type NativeWindowAction =
    | { type: 'drag' }
    | { type: 'minimize' }
    | { type: 'toggleMaximize' }
    | { type: 'close' }
    | { type: 'resize'; direction: NativeWindowResizeDirection };

export interface NativeCapabilities {
    adapterName: string;
    maxImageDimension: number;
    hwrt: boolean;
    dlssRR: boolean;
    gpuSelection: boolean;
    hdrWindow: boolean;
    layout: 'overlay' | 'split';
    adapters: string[];
    backend: 'hardware' | 'software';
    platform?: 'macos' | 'windows' | 'linux';
    frameless?: boolean;
    maximized?: boolean;
    fullscreen?: boolean;
}
let change: ((options: {
    gpu?: string;
    backend?: 'hardware' | 'software';
}) => Promise<void>) | undefined;
let windowControl: ((action: NativeWindowAction) => Promise<void>) | undefined;
const viewportSyncs = new Set<() => void>();
/** Registers the live host's device change; the returned function clears it only while it is still registered. */
export function bindNativeDeviceChange(callback: NonNullable<typeof change>) { change = callback; return () => { if (change === callback) change = undefined; }; }
export function changeNativeDevice(options: {
    gpu?: string;
    backend?: 'hardware' | 'software';
}) { return change?.(options); }
/** Registers the live host's window actions; the returned function clears them only while they are still registered. */
export function bindNativeWindowAction(callback: NonNullable<typeof windowControl>) { windowControl = callback; return () => { if (windowControl === callback) windowControl = undefined; }; }
export function nativeWindowAction(action: NativeWindowAction) { return windowControl?.(action); }
/** Registers a host for layout notifications; the returned function removes only that host. */
export function bindNativeViewportSync(callback: () => void) { viewportSyncs.add(callback); return () => { viewportSyncs.delete(callback); }; }
export function notifyNativeViewportLayout() { for (const sync of viewportSyncs) sync(); }
