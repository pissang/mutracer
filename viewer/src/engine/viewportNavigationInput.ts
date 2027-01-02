import { LOOK_DRAG_THRESHOLD, type NavigationInput, type NavigationMode } from './firstPersonNavigation';

interface NavigationInputOptions {
  mode(): NavigationMode;
  accepts(code: string): boolean;
  input(event: NavigationInput): void;
  canCapture(): boolean;
  usesNativeCapture(): boolean;
  captureNative(capture: boolean): Promise<boolean>;
  onCaptureChange(captured: boolean): void;
  onCaptureError(): void;
}

export function bindViewportNavigationInput(canvas: HTMLCanvasElement, config: NavigationInputOptions) {
  const events = new AbortController();
  const options = { capture: true, signal: events.signal };
  const document = canvas.ownerDocument;
  const window = document.defaultView!;
  let drag: { id: number; x: number; y: number; moved: boolean } | undefined;
  let requested = false;
  let captured = false;
  // Keep one browser request in flight. Older engines complete via document events.
  let pending = false;
  let nativeRequest = 0;
  const setCaptured = (value: boolean) => {
    if (captured === value) return;
    captured = value;
    config.input({ reset: true });
    config.onCaptureChange(value);
  };
  const captureFailed = () => {
    pending = false;
    if (requested && !captured) {
      requested = false;
      config.onCaptureError();
    }
  };
  const clear = () => {
    drag = undefined;
    if (config.usesNativeCapture() && requested) void config.captureNative(false).catch(() => {});
    requested = false;
    nativeRequest++;
    setCaptured(false);
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    config.input({ reset: true });
  };
  const nativeCaptureLost = () => {
    requested = false;
    nativeRequest++;
    setCaptured(false);
  };
  const capture = () => {
    if (!config.canCapture()) return false;
    if (requested || pending) return true;
    requested = true;
    if (config.usesNativeCapture()) {
      const request = ++nativeRequest;
      void config.captureNative(true).then(locked => {
        if (request !== nativeRequest) return;
        if (locked) setCaptured(true);
        else captureFailed();
      }, () => { if (request === nativeRequest) captureFailed(); });
    } else {
      pending = true;
      try {
        if (typeof canvas.requestPointerLock !== 'function') captureFailed();
        else void canvas.requestPointerLock()?.catch(captureFailed);
      } catch { captureFailed(); }
    }
    return true;
  };
  const lockChanged = () => {
    const locked = document.pointerLockElement === canvas;
    if (locked) {
      pending = false;
      if (requested && config.canCapture()) setCaptured(true);
      else document.exitPointerLock();
    } else if (!config.usesNativeCapture() && captured) {
      requested = false;
      setCaptured(false);
    }
  };
  document.addEventListener('pointerlockchange', lockChanged, options);
  document.addEventListener('pointerlockerror', () => { if (pending) captureFailed(); }, options);
  document.addEventListener('mousemove', event => {
    if (captured && document.pointerLockElement === canvas)
      config.input({ dx: event.movementX, dy: event.movementY });
  }, options);

  canvas.addEventListener('pointerdown', event => {
    if (config.mode() === 'orbit' || captured || drag || event.button !== 0) return;
    canvas.focus({ preventScroll: true });
    if (event.altKey) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  }, options);
  canvas.addEventListener('pointermove', event => {
    if (config.mode() === 'orbit' || captured || event.pointerId !== drag?.id) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) <= LOOK_DRAG_THRESHOLD) return;
    drag = { id: drag.id, x: event.clientX, y: event.clientY, moved: true };
    config.input({ dx, dy });
  }, options);
  canvas.addEventListener('pointerup', event => {
    if (captured) event.preventDefault();
    if (drag?.id !== event.pointerId) return;
    const { x, y, moved } = drag;
    drag = undefined;
    if (moved || Math.hypot(event.clientX - x, event.clientY - y) > LOOK_DRAG_THRESHOLD ||
      (event.pointerType === 'mouse' && !event.altKey && capture())) event.preventDefault();
  }, options);
  for (const type of ['pointercancel', 'lostpointercapture'] as const) {
    canvas.addEventListener(type, event => {
      if (drag?.id === event.pointerId) drag = undefined;
    }, options);
  }
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && (requested || captured)) {
      event.preventDefault();
      clear();
      return;
    }
    if ((!captured && event.target !== canvas) || event.metaKey || event.ctrlKey || event.altKey || !config.accepts(event.code)) return;
    event.preventDefault();
    config.input({ code: event.code, pressed: true });
  }, options);
  window.addEventListener('keyup', event => config.input({ code: event.code, pressed: false }), options);
  window.addEventListener('blur', clear, options);
  canvas.addEventListener('blur', clear, options);
  window.addEventListener('pagehide', clear, options);
  // A browser request that succeeds just after disposal is still ours to release.
  return { capture, clear, nativeCaptureLost, dispose() {
    clear();
    if (pending) {
      const finish = () => {
        if (document.pointerLockElement === canvas) document.exitPointerLock();
        document.removeEventListener('pointerlockchange', finish);
        document.removeEventListener('pointerlockerror', finish);
      };
      document.addEventListener('pointerlockchange', finish);
      document.addEventListener('pointerlockerror', finish);
    }
    events.abort();
  } };
}
