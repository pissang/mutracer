//! Window attributes, frameless controls, macOS button alignment and Linux split bounds.
use super::*;

pub(crate) fn attributes() -> winit::window::WindowAttributes {
    let mut attributes = Window::default_attributes()
        .with_title("MuTracer Viewer")
        .with_inner_size(LogicalSize::new(1280., 800.))
        .with_min_inner_size(LogicalSize::new(760., 480.));
    #[cfg(target_os = "macos")]
    {
        use winit::platform::macos::WindowAttributesExtMacOS;
        attributes = attributes
            .with_titlebar_transparent(true)
            .with_fullsize_content_view(true)
            .with_title_hidden(true);
    }
    #[cfg(target_os = "windows")]
    {
        use winit::platform::windows::{CornerPreference, WindowAttributesExtWindows};
        attributes = attributes
            .with_decorations(false)
            .with_undecorated_shadow(true)
            .with_corner_preference(CornerPreference::Round);
    }
    attributes
}

#[cfg(target_os = "macos")]
pub(crate) fn align_window_buttons(webview: &WebView) {
    use objc2_app_kit::{NSWindowButton, NSWindowStyleMask};
    use wry::WebViewExtMacOS;

    let window = webview.ns_window();
    if window.styleMask().contains(NSWindowStyleMask::FullScreen) {
        return;
    }

    // The header in native.css is 44 points high with a one-point bottom border.
    let center = window.frame().size.height - 21.5;
    for kind in [
        NSWindowButton::CloseButton,
        NSWindowButton::MiniaturizeButton,
        NSWindowButton::ZoomButton,
    ] {
        let Some(button) = window.standardWindowButton(kind) else {
            continue;
        };
        // This runs on the AppKit event thread, with the window owning the button.
        let Some(parent) = (unsafe { button.superview() }) else {
            continue;
        };
        let frame = button.frame();
        let bounds = parent.bounds();
        let mut origin = frame.origin;
        origin.y = center;
        origin.y = parent.convertPoint_fromView(origin, None).y - frame.size.height / 2.;
        if origin.y >= bounds.origin.y
            && origin.y + frame.size.height <= bounds.origin.y + bounds.size.height
            && origin.y != frame.origin.y
        {
            button.setFrameOrigin(origin);
        }
    }
}

impl Host {
    pub(crate) fn capture_pointer(&mut self, capture: bool) -> bool {
        use winit::window::CursorGrabMode;
        if capture
            && (!self.navigation_enabled || !self.window.has_focus() || self.export.is_some())
        {
            return false;
        }
        if self.pointer_captured == capture {
            return capture;
        }
        let result = if capture {
            let lock = self.window.set_cursor_grab(CursorGrabMode::Locked);
            #[cfg(target_os = "linux")]
            let lock = lock.or_else(|_| self.window.set_cursor_grab(CursorGrabMode::Confined));
            lock
        } else {
            self.window.set_cursor_grab(CursorGrabMode::None)
        };
        match result {
            Ok(()) => {
                self.pointer_captured = capture;
                self.window.set_cursor_visible(!capture);
            }
            Err(error) => eprintln!("Mouse capture: {error}"),
        }
        self.pointer_captured
    }

    pub(crate) fn release_pointer_capture(&mut self) {
        if self.pointer_captured && !self.capture_pointer(false) {
            let _ = self.event("pointerCaptureLost", Value::Null);
        }
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn native_bounds(&mut self) -> Result<()> {
        let size = self.window.inner_size();
        let (mut w, mut h) = (size.width.max(1), size.height.max(1));
        if self.output_aspect > 0. {
            w = w
                .min((f64::from(h) * self.output_aspect).round() as u32)
                .max(1);
            h = (f64::from(w) / self.output_aspect).round().max(1.) as u32;
        }
        self.rect = [
            size.width.saturating_sub(w) / 2,
            size.height.saturating_sub(h) / 2,
            w,
            h,
        ];
        self.logical_height = h as f32;
        self.engine.display().set_size(w, h)?;
        Ok(())
    }

    pub(crate) fn sync_window_state(&mut self) -> Result<()> {
        #[cfg(target_os = "macos")]
        align_window_buttons(&self.webview);
        let state = (
            self.window.is_maximized(),
            self.window.fullscreen().is_some(),
        );
        if state != self.window_state {
            self.window_state = state;
            if self.ready {
                self.event(
                    "windowState",
                    json!({"maximized": state.0, "fullscreen": state.1}),
                )?;
            }
        }
        Ok(())
    }

    pub(crate) fn handle_window_command(&mut self, command: &str, args: &Value) -> Result<bool> {
        match command {
            "windowDrag" => {
                let _ = self.window.drag_window();
            }
            "windowMinimize" => {
                self.window.set_minimized(true);
            }
            "windowToggleMaximize" => {
                if self.window.fullscreen().is_some() {
                    self.window.set_fullscreen(None);
                } else {
                    self.window.set_maximized(!self.window.is_maximized());
                }
                self.sync_window_state()?;
            }
            "windowClose" => {
                self.closing = true;
            }
            "windowResize" => {
                use winit::window::ResizeDirection;
                let direction = match args["direction"].as_str().unwrap_or("") {
                    "north" => ResizeDirection::North,
                    "south" => ResizeDirection::South,
                    "east" => ResizeDirection::East,
                    "west" => ResizeDirection::West,
                    "northEast" => ResizeDirection::NorthEast,
                    "northWest" => ResizeDirection::NorthWest,
                    "southEast" => ResizeDirection::SouthEast,
                    "southWest" => ResizeDirection::SouthWest,
                    _ => bail!("Unknown window resize direction"),
                };
                let _ = self.window.drag_resize_window(direction);
            }
            _ => return Ok(false),
        }
        Ok(true)
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn handle_linux_input(&mut self, event: &WindowEvent) {
        use winit::event::{ElementState, MouseButton, MouseScrollDelta};
        use winit::keyboard::{KeyCode, PhysicalKey};
        let input = match event {
            WindowEvent::ModifiersChanged(modifiers) => {
                self.modifiers = modifiers.state();
                None
            }
            WindowEvent::Focused(false) => {
                self.down = None;
                self.navigation_dragging = false;
                self.orbit.cancel_input();
                let _ = self.event("navigationInput", json!({"reset": true}));
                None
            }
            WindowEvent::KeyboardInput { event, .. } if self.navigation_enabled => {
                if self.pointer_captured && event.physical_key == PhysicalKey::Code(KeyCode::Escape)
                {
                    if event.state == ElementState::Pressed {
                        self.release_pointer_capture();
                    }
                    return;
                }
                let code = match event.physical_key {
                    PhysicalKey::Code(KeyCode::KeyW) => "KeyW",
                    PhysicalKey::Code(KeyCode::KeyA) => "KeyA",
                    PhysicalKey::Code(KeyCode::KeyS) => "KeyS",
                    PhysicalKey::Code(KeyCode::KeyD) => "KeyD",
                    PhysicalKey::Code(KeyCode::KeyQ) => "KeyQ",
                    PhysicalKey::Code(KeyCode::KeyE) => "KeyE",
                    PhysicalKey::Code(KeyCode::ArrowUp) => "ArrowUp",
                    PhysicalKey::Code(KeyCode::ArrowLeft) => "ArrowLeft",
                    PhysicalKey::Code(KeyCode::ArrowDown) => "ArrowDown",
                    PhysicalKey::Code(KeyCode::ArrowRight) => "ArrowRight",
                    PhysicalKey::Code(KeyCode::ShiftLeft) => "ShiftLeft",
                    PhysicalKey::Code(KeyCode::ShiftRight) => "ShiftRight",
                    _ => return,
                };
                let pressed = event.state == ElementState::Pressed;
                if !event.repeat
                    && (!pressed
                        || !(self.modifiers.alt_key()
                            || self.modifiers.control_key()
                            || self.modifiers.super_key()))
                {
                    let _ =
                        self.event("navigationInput", json!({"code": code, "pressed": pressed}));
                }
                None
            }
            WindowEvent::CursorMoved { position, .. } => {
                let previous = self.cursor;
                self.cursor = [position.x as f32, position.y as f32];
                if self.pointer_captured {
                    return;
                }
                if self.navigation_enabled {
                    if let Some(start) = self.down.filter(|_| !self.modifiers.alt_key()) {
                        let from = if self.navigation_dragging {
                            previous
                        } else {
                            start
                        };
                        let scale = self.window.scale_factor() as f32;
                        let dx = (self.cursor[0] - from[0]) / scale;
                        let dy = (self.cursor[1] - from[1]) / scale;
                        if self.navigation_dragging || dx.hypot(dy) > 4. {
                            self.navigation_dragging = true;
                            let _ = self.event("navigationInput", json!({"dx": dx, "dy": dy}));
                        }
                    }
                    return;
                }
                Some([1., self.cursor[0], self.cursor[1], 0., 0.])
            }
            WindowEvent::MouseInput { state, button, .. } => {
                if self.pointer_captured {
                    return;
                }
                let button = match button {
                    MouseButton::Left => 0.,
                    MouseButton::Right => 2.,
                    MouseButton::Middle => 1.,
                    _ => 3.,
                };
                if button == 0. && *state == ElementState::Pressed {
                    self.down = Some(self.cursor);
                    self.navigation_dragging = false;
                } else if button == 0.
                    && self.down.take().is_some_and(|p| {
                        !self.navigation_dragging
                            && (p[0] - self.cursor[0]).hypot(p[1] - self.cursor[1])
                                <= 4. * self.window.scale_factor() as f32
                    })
                {
                    let _ = self.event(
                        "viewportClick",
                        json!({
                            "alt": self.modifiers.alt_key(),
                            "x": (self.cursor[0] - self.rect[0] as f32) / self.rect[2].max(1) as f32,
                            "y": (self.cursor[1] - self.rect[1] as f32) / self.rect[3].max(1) as f32
                        }),
                    );
                }
                Some([
                    if *state == ElementState::Pressed {
                        0.
                    } else {
                        2.
                    },
                    self.cursor[0],
                    self.cursor[1],
                    button,
                    0.,
                ])
            }
            WindowEvent::MouseWheel { delta, .. } => Some([
                3.,
                match delta {
                    MouseScrollDelta::LineDelta(_, y) => -y * 16.,
                    MouseScrollDelta::PixelDelta(p) => -p.y as f32,
                },
                0.,
                0.,
                0.,
            ]),
            _ => None,
        };
        if let Some(packet) = input.filter(|_| !self.navigation_enabled) {
            match self.orbit.input(packet, self.logical_height) {
                Ok(true) => {
                    self.camera = self.orbit.camera();
                    let _ = self.engine.set_camera(Some(self.camera));
                    let _ = self.event(
                        "camera",
                        json!({
                            "matrix": self.camera.world_matrix,
                            "target": self.orbit.target.to_array(),
                            "zoom": self.camera.zoom,
                            "revision": self.orbit.revision,
                            "words": wire::camera_words(&self.camera)
                        }),
                    );
                    self.dirty = true;
                    self.window.request_redraw();
                }
                Err(error) => eprintln!("Input: {error}"),
                _ => {}
            }
        }
    }
}
