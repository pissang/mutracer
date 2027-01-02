import { describe, expect, it, vi } from 'vitest';
import { bindViewportNavigationInput } from '../src/engine/viewportNavigationInput';

function fixture(native = false) {
  const window = new EventTarget();
  const ownerDocument = Object.assign(new EventTarget(), { defaultView: window, pointerLockElement: null as EventTarget | null });
  const setLock = (element: EventTarget | null) => {
    ownerDocument.pointerLockElement = element;
    ownerDocument.dispatchEvent(new Event('pointerlockchange'));
  };
  const exitPointerLock = vi.fn(() => setLock(null));
  Object.assign(ownerDocument, { exitPointerLock });
  const target = Object.assign(new EventTarget(), {
    ownerDocument,
    focus: vi.fn(),
    setPointerCapture: vi.fn(),
    requestPointerLock: vi.fn(async () => setLock(target))
  });
  const input = vi.fn();
  const onCaptureChange = vi.fn();
  const onCaptureError = vi.fn();
  let canCapture = true;
  const captureNative = vi.fn(async (value: boolean) => value);
  const binding = bindViewportNavigationInput(target as unknown as HTMLCanvasElement, {
    mode: () => 'walk', canCapture: () => canCapture, accepts: () => true,
    usesNativeCapture: () => native, captureNative, input, onCaptureChange, onCaptureError
  });
  function emit(target: EventTarget, type: string, values: object = {}) {
    const event = Object.assign(new Event(type, { cancelable: true }), values);
    target.dispatchEvent(event);
    return event;
  }
  function pointer(type: string, values: object = {}) {
    return emit(target, type, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 2, clientY: 3, ...values });
  }
  return { binding, target, window, ownerDocument, setLock, exitPointerLock, captureNative, onCaptureChange, onCaptureError, input, emit, pointer,
    disallowCapture() { canCapture = false; } };
}

describe('viewport mouse capture', () => {
  it('captures on a click, reads relative movement with no buttons, and releases on Escape', () => {
    const f = fixture();
    f.pointer('pointerdown');
    expect(f.pointer('pointerup').defaultPrevented).toBe(true);
    expect(f.target.requestPointerLock).toHaveBeenCalledTimes(1);
    expect(f.onCaptureChange).toHaveBeenLastCalledWith(true);
    f.emit(f.ownerDocument, 'mousemove', { movementX: 14, movementY: -5, buttons: 0 });
    expect(f.input).toHaveBeenLastCalledWith({ dx: 14, dy: -5 });
    expect(f.emit(f.window, 'keydown', { key: 'Escape', code: 'Escape' }).defaultPrevented).toBe(true);
    expect(f.exitPointerLock).toHaveBeenCalledTimes(1);
    expect(f.onCaptureChange).toHaveBeenLastCalledWith(false);
    expect(f.input).toHaveBeenLastCalledWith({ reset: true });
    f.emit(f.ownerDocument, 'mousemove', { movementX: 3, movementY: 7 });
    expect(f.input).toHaveBeenLastCalledWith({ reset: true });
    f.binding.dispose();
  });

  it('keeps a drag and a focus-pick click separate from capture', () => {
    const f = fixture();
    f.pointer('pointerdown');
    f.pointer('pointermove', { clientX: 20 });
    expect(f.input).toHaveBeenLastCalledWith({ dx: 18, dy: 0 });
    expect(f.pointer('pointerup', { clientX: 20 }).defaultPrevented).toBe(true);
    f.disallowCapture();
    f.pointer('pointerdown');
    expect(f.pointer('pointerup').defaultPrevented).toBe(false);
    expect(f.target.requestPointerLock).not.toHaveBeenCalled();
    f.binding.dispose();
  });

  it('releases a browser request that finishes after blur and ignores a stale native acknowledgment', async () => {
    const web = fixture();
    web.target.requestPointerLock.mockImplementation(async () => {});
    web.binding.capture();
    web.emit(web.window, 'blur');
    web.setLock(web.target);
    expect(web.ownerDocument.pointerLockElement).toBeNull();
    expect(web.onCaptureChange).not.toHaveBeenCalled();
    web.binding.dispose();

    const native = fixture(true);
    native.binding.capture();
    native.emit(native.window, 'blur');
    expect(native.captureNative.mock.calls).toEqual([[true], [false]]);
    await Promise.resolve();
    expect(native.onCaptureChange).not.toHaveBeenCalled();
    native.binding.dispose();
  });
});
