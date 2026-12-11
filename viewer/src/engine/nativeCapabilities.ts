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
let viewportSync: (() => void) | undefined;
export function bindNativeDeviceChange(callback: typeof change) { change = callback; }
export function changeNativeDevice(options: {
    gpu?: string;
    backend?: 'hardware' | 'software';
}) { return change?.(options); }
export function bindNativeWindowAction(callback: typeof windowControl) { windowControl = callback; }
export function nativeWindowAction(action: NativeWindowAction) { return windowControl?.(action); }
export function bindNativeViewportSync(callback: (() => void) | undefined) { viewportSync = callback; }
export function notifyNativeViewportLayout() { viewportSync?.(); }
