//! Shared WebEngine + React UI; only Engine/Render/Display execution crosses IPC.
#[cfg(target_os = "macos")]
mod activity;
mod assets;
mod binary;
mod catalog;
mod commands;
#[cfg(all(target_os = "windows", feature = "dlss-rr"))]
mod dlss;
mod frame;
mod gpu;
#[cfg(test)]
mod hwrt_regression;
mod initial_files;
mod input;
mod model_import;
#[cfg(test)]
mod reference_tests;
mod sky;
mod smoke;
mod temporal_export;
mod timing;
mod window;
mod wire;
use anyhow::{Context, Result, bail, ensure};
#[cfg(target_os = "linux")]
use gtk::prelude::*;
use mutracer_native::api;
use mutracer_native::scene_api::descriptor_transport::{ValidatedDescriptor, decode_packet};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
#[cfg(any(target_os = "macos", target_os = "linux"))]
use winit::event::{DeviceEvent, DeviceId};
use winit::{
    application::ApplicationHandler,
    dpi::LogicalSize,
    event::{StartCause, WindowEvent},
    event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy},
    window::{Window, WindowId},
};
use wry::{WebView, WebViewBuilder};

pub(crate) struct Message {
    pub(crate) body: String,
}

pub(crate) struct Host {
    #[cfg(target_os = "linux")]
    pub(crate) gtk_window: gtk::Window,
    pub(crate) restart: Option<Value>,
    pub(crate) closing: bool,
    pub(crate) workflow: bool,
    #[cfg(target_os = "linux")]
    pub(crate) cursor: [f32; 2],
    #[cfg(target_os = "linux")]
    pub(crate) down: Option<[f32; 2]>,
    #[cfg(target_os = "linux")]
    pub(crate) modifiers: winit::keyboard::ModifiersState,
    #[cfg(target_os = "linux")]
    pub(crate) navigation_dragging: bool,
    pub(crate) navigation_enabled: bool,
    pub(crate) pointer_captured: bool,
    pub(crate) webview: WebView,
    pub(crate) render_loop: Option<api::RenderLoop>,
    pub(crate) targets: BTreeMap<u64, Arc<api::Render>>,
    pub(crate) target_configs: BTreeMap<u64, Value>,
    pub(crate) sample_subscriptions: BTreeMap<u64, api::Subscription>,
    pub(crate) events: Arc<Mutex<Vec<Value>>>,
    _engine_subscription: api::Subscription,
    pub(crate) engine: api::Engine,
    #[cfg(all(target_os = "windows", feature = "dlss-rr"))]
    pub(crate) dlss: Option<Arc<dlss::Dlss>>,
    pub(crate) orbit: input::Orbit,
    pub(crate) gpu: gpu::Gpu,
    pub(crate) window: Arc<Window>,
    pub(crate) binary: binary::Shared,
    pub(crate) models: model_import::Shared,
    pub(crate) active_models: std::collections::BTreeSet<u64>,
    pub(crate) import_serial: Arc<AtomicU64>,
    pub(crate) import_gate: Arc<Mutex<()>>,
    pub(crate) import_session: u64,
    pub(crate) proxy: EventLoopProxy<Message>,
    pub(crate) sky: sky::Baker,
    pub(crate) descriptor: Option<Arc<Vec<u8>>>,
    pub(crate) validated_descriptor: Option<ValidatedDescriptor>,
    pub(crate) camera: api::Camera,
    pub(crate) rect: [u32; 4],
    pub(crate) logical_height: f32,
    pub(crate) output_aspect: f64,
    pub(crate) ready: bool,
    pub(crate) paused: bool,
    pub(crate) dirty: bool,
    pub(crate) phase: String,
    pub(crate) render_failure: Option<String>,
    pub(crate) last_publish: Instant,
    pub(crate) publish_first_sample: bool,
    pub(crate) timing: timing::Timing,
    pub(crate) awaiting_camera: Option<Instant>,
    pub(crate) polling_sample: bool,
    pub(crate) last_loop_frame: Instant,
    pub(crate) profile: bool,
    pub(crate) commit_started: Option<Instant>,
    pub(crate) import_started: Option<Instant>,
    pub(crate) benchmark_camera: Option<api::Camera>,
    pub(crate) sample_started: Option<Instant>,
    pub(crate) sample_milestones: std::collections::BTreeSet<u32>,
    pub(crate) upscale: Option<api::PostProcessSubscription>,
    pub(crate) temporal: Option<temporal_export::Session>,
    pub(crate) export: Option<frame::Export>,
    pub(crate) evidence: Option<PathBuf>,
    pub(crate) started: Instant,
    pub(crate) last_surface: Option<(u64, [u32; 4], [u32; 2], bool)>,
    pub(crate) window_state: (bool, bool),
}

impl Host {
    pub(crate) fn dlss_available(&self) -> bool {
        #[cfg(all(target_os = "windows", feature = "dlss-rr"))]
        {
            self.dlss.is_some()
        }
        #[cfg(not(all(target_os = "windows", feature = "dlss-rr")))]
        {
            false
        }
    }

    fn new(
        event_loop: &ActiveEventLoop,
        proxy: EventLoopProxy<Message>,
        path: Option<&std::path::Path>,
        evidence: Option<PathBuf>,
        workflow: bool,
    ) -> Result<Self> {
        let window = Arc::new(event_loop.create_window(window::attributes())?);
        #[cfg(all(target_os = "windows", feature = "dlss-rr"))]
        let dlss = if std::env::var("MUTRACER_VIEWER_DLSS").as_deref() == Ok("1") {
            let dir = std::env::current_exe()?
                .parent()
                .context("App directory")?
                .to_path_buf();
            Some(dlss::Dlss::new(&dir, 0)?)
        } else {
            None
        };
        #[cfg(all(target_os = "windows", feature = "dlss-rr"))]
        let gpu = if let Some(filter) = &dlss {
            gpu::Gpu::from_device(&window, filter.device())?
        } else {
            gpu::Gpu::new(event_loop, &window)?
        };
        #[cfg(not(all(target_os = "windows", feature = "dlss-rr")))]
        let gpu = gpu::Gpu::new(event_loop, &window)?;
        let engine = gpu.engine();
        let events = Arc::new(Mutex::new(Vec::new()));
        let outgoing = events.clone();
        let subscription = engine.on(move |event| {
            let event = match event {
                api::EngineEvent::Error { message } => json!({"event": "error", "value": message}),
                api::EngineEvent::DeviceLost { reason, .. } => {
                    json!({"event": "error", "value": reason})
                }
                api::EngineEvent::Progress { stage, progress } => json!({
                    "event": "progress",
                    "value": {
                        "stage": if *stage == api::ProgressStage::Preparation { "bvh" } else { "shaders" },
                        "progress": progress
                    }
                }),
            };
            outgoing.lock().unwrap().push(event);
        });
        let sky = sky::Baker::new(gpu.device.clone(), gpu.queue.clone());
        let binary = binary::Shared::default();
        let models = model_import::Shared::default();
        let command_proxy = proxy.clone();
        let mailbox = binary.clone();
        let mut initial_model = Value::Null;
        if let Some(path) = path {
            initial_model = initial_files::stage(path, &binary)?;
        }
        let size = window.inner_size();
        let protocol = Arc::new(move |request: wry::http::Request<Vec<u8>>| {
            let (parts, body) = request.into_parts();
            if let Some(key) = parts.uri.path().strip_prefix("/bridge/") {
                let result = if parts.method == wry::http::Method::POST {
                    let number = |key: &str| -> Result<usize> {
                        Ok(parts
                            .headers
                            .get(key)
                            .context("Missing upload header")?
                            .to_str()?
                            .parse()?)
                    };
                    if parts.headers.contains_key("X-Mutracer-Offset") {
                        (|| {
                            mailbox.lock().unwrap().receive_chunk(
                                key,
                                number("X-Mutracer-Offset")?,
                                number("X-Mutracer-Length")?,
                                body,
                            )?;
                            Ok(Vec::new())
                        })()
                    } else {
                        mailbox
                            .lock()
                            .unwrap()
                            .receive(key, body)
                            .map(|_| Vec::new())
                    }
                } else if parts.method == wry::http::Method::DELETE {
                    mailbox.lock().unwrap().discard(key);
                    Ok(Vec::new())
                } else {
                    mailbox.lock().unwrap().take(key)
                };
                return match result {
                    Ok(bytes) => wry::http::Response::builder()
                        .header("Content-Type", "application/octet-stream")
                        .header("Cache-Control", "no-store")
                        .body(Cow::Owned(bytes))
                        .unwrap(),
                    Err(error) => wry::http::Response::builder()
                        .status(400)
                        .body(Cow::Owned(error.to_string().into_bytes()))
                        .unwrap(),
                };
            }
            if parts.method == wry::http::Method::GET
                && let Some(name) = parts.uri.path().strip_prefix("/sketch/")
            {
                return catalog::sketch(name);
            }
            assets::response(parts.uri.path())
        });
        let import_only = std::env::var_os("MUTRACER_VIEWER_IMPORT_ONLY").is_some();
        let benchmark: Value = if workflow {
            std::env::var_os("MUTRACER_VIEWER_BENCHMARK")
                .map(|path| {
                    std::fs::read(path)
                        .context("Read benchmark camera")
                        .and_then(|data| {
                            serde_json::from_slice(&data).context("Benchmark camera JSON")
                        })
                })
                .transpose()?
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let benchmark_camera = if benchmark.is_object() {
            let c = &benchmark["camera"];
            let mut camera = api::Camera::default();
            camera.fov = c["fov"].as_f64().context("Benchmark FOV")? as f32;
            camera.near_clip = c["near"].as_f64().context("Benchmark near plane")? as f32;
            camera.far_clip = c["far"].as_f64().context("Benchmark far plane")? as f32;
            for index in 0..16 {
                camera.world_matrix[index] =
                    c["matrix"][index].as_f64().context("Benchmark matrix")? as f32;
            }
            for axis in 0..3 {
                camera.world_matrix[12 + axis] -= c["groundOffset"][axis]
                    .as_f64()
                    .context("Benchmark grounding")?
                    as f32;
            }
            Some(camera)
        } else {
            None
        };
        let native_profile = std::env::var("MUTRACER_NATIVE_PROFILE").as_deref() == Ok("1");
        let js_import = std::env::var_os("MUTRACER_VIEWER_JS_IMPORT").is_some();
        let init = format!(
            "window.mutracerBenchmark={benchmark};window.mutracerNativeProfile={native_profile};window.mutracerJSImport={js_import};window.mutracerImportOnly={import_only};window.mutracerWorkflow={workflow};window.mutracerEvidence={};window.mutracerInitialModel={initial_model};window.addEventListener('error',e=>window.ipc.postMessage(JSON.stringify({{version:1,id:0,command:'frontendError',args:{{message:e.message}}}})));window.addEventListener('unhandledrejection',e=>window.ipc.postMessage(JSON.stringify({{version:1,id:0,command:'frontendError',args:{{message:String(e.reason)}}}})));",
            evidence.is_some()
        );
        #[cfg(target_os = "linux")]
        let ui_proxy = proxy.clone();
        #[cfg(target_os = "macos")]
        let recovery_proxy = proxy.clone();
        let builder = WebViewBuilder::new()
            .with_incognito(evidence.is_some())
            .with_transparent(true)
            .with_bounds(wry::Rect {
                position: wry::dpi::PhysicalPosition::new(0, 0).into(),
                size: wry::dpi::PhysicalSize::new(size.width, size.height).into(),
            })
            .with_asynchronous_custom_protocol("mutracer".into(), move |_id, request, responder| {
                if request.uri().path().starts_with("/api/gpuopen/")
                    && request.method() == wry::http::Method::GET
                {
                    let path = request
                        .uri()
                        .path_and_query()
                        .map(|v| v.as_str())
                        .unwrap_or("")
                        .to_owned();
                    std::thread::spawn(move || responder.respond(catalog::response(&path)));
                } else {
                    let protocol = protocol.clone();
                    std::thread::spawn(move || responder.respond(protocol(request)));
                }
            })
            .with_initialization_script(&init)
            .with_ipc_handler(move |request| {
                let _ = proxy.send_event(Message {
                    body: request.into_body(),
                });
            })
            .with_navigation_handler(|url| {
                url.starts_with("mutracer://localhost/")
                    || url.starts_with("http://mutracer.localhost/")
            })
            .with_url("mutracer://localhost/index.html");
        #[cfg(not(target_os = "windows"))]
        let builder = {
            let drop_proxy = command_proxy.clone();
            builder.with_drag_drop_handler(move |event| {
                let model = |paths: &[PathBuf]| {
                    paths.iter().position(|path| {
                        path.extension().is_some_and(|ext| {
                            ext.eq_ignore_ascii_case("glb") || ext.eq_ignore_ascii_case("gltf")
                        })
                    })
                };
                match event {
                    wry::DragDropEvent::Enter { paths, .. } => model(&paths).is_some(),
                    wry::DragDropEvent::Drop { paths, .. } => {
                        if let Some(index) = model(&paths) {
                            let path = &paths[index];
                            let _ = drop_proxy.send_event(Message {
                                body: format!(
                                    "@model-path:{}",
                                    serde_json::to_string(path).unwrap()
                                ),
                            });
                            true
                        } else {
                            false
                        }
                    }
                    _ => false,
                }
            })
        };
        #[cfg(target_os = "macos")]
        let builder = {
            use wry::WebViewBuilderExtDarwin;
            builder.with_on_web_content_process_terminate_handler(move || {
                eprintln!("WebView content process terminated; restoring UI");
                let _ = recovery_proxy.send_event(Message {
                    body: "__content_process_terminated".into(),
                });
            })
        };
        #[cfg(not(target_os = "linux"))]
        let webview = builder.build_as_child(&*window)?;
        #[cfg(target_os = "macos")]
        window::align_window_buttons(&webview);
        #[cfg(target_os = "linux")]
        let (webview, gtk_window) = {
            use wry::WebViewBuilderExtUnix;
            let ui = gtk::Window::new(gtk::WindowType::Toplevel);
            ui.set_title("MuTracer · Controls");
            let close_proxy = ui_proxy.clone();
            ui.connect_delete_event(move |_, _| {
                let _ = close_proxy.send_event(Message {
                    body: "{\"version\":1,\"id\":0,\"command\":\"quit\",\"args\":{}}".into(),
                });
                gtk::glib::Propagation::Proceed
            });
            ui.set_default_size(900, 800);
            let fixed = gtk::Fixed::new();
            let resize_proxy = ui_proxy.clone();
            fixed.connect_size_allocate(move |_, size| {
                let _ = resize_proxy.send_event(Message {
                    body: json!({
                        "version": 1,
                        "id": 0,
                        "command": "uiBounds",
                        "args": {"width": size.width(), "height": size.height()}
                    })
                    .to_string(),
                });
            });
            ui.add(&fixed);
            ui.show_all();
            let view = builder.with_transparent(false).build_gtk(&fixed)?;
            (view, ui)
        };
        Ok(Self {
            #[cfg(target_os = "linux")]
            gtk_window,
            restart: None,
            closing: false,
            workflow,
            #[cfg(target_os = "linux")]
            cursor: [0., 0.],
            #[cfg(target_os = "linux")]
            down: None,
            #[cfg(target_os = "linux")]
            modifiers: Default::default(),
            #[cfg(target_os = "linux")]
            navigation_dragging: false,
            navigation_enabled: false,
            pointer_captured: false,
            webview,
            render_loop: None,
            targets: BTreeMap::new(),
            target_configs: BTreeMap::new(),
            sample_subscriptions: BTreeMap::new(),
            events,
            _engine_subscription: subscription,
            engine,
            #[cfg(all(target_os = "windows", feature = "dlss-rr"))]
            dlss,
            orbit: input::Orbit::default(),
            gpu,
            window,
            binary,
            models,
            active_models: Default::default(),
            import_serial: Arc::new(AtomicU64::new(0)),
            import_gate: Arc::default(),
            import_session: 0,
            proxy: command_proxy,
            sky,
            descriptor: None,
            validated_descriptor: None,
            camera: api::Camera::default(),
            rect: [0, 0, 640, 400],
            logical_height: 400.,
            output_aspect: 0.,
            ready: false,
            paused: false,
            dirty: true,
            phase: "preparing".into(),
            render_failure: None,
            last_publish: Instant::now(),
            publish_first_sample: false,
            timing: Default::default(),
            awaiting_camera: None,
            polling_sample: false,
            last_loop_frame: Instant::now(),
            profile: std::env::var("MUTRACER_NATIVE_PROFILE").as_deref() == Ok("1"),
            commit_started: None,
            import_started: None,
            benchmark_camera,
            sample_started: None,
            sample_milestones: Default::default(),
            upscale: None,
            temporal: None,
            export: None,
            evidence,
            started: Instant::now(),
            last_surface: None,
            window_state: (false, false),
        })
    }

    pub(crate) fn send(&self, value: Value) -> Result<()> {
        self.webview
            .evaluate_script(&format!("window.mutracerNativeReceive?.({value})"))?;
        Ok(())
    }

    pub(crate) fn event(&self, event: &str, value: Value) -> Result<()> {
        self.send(json!({"event": event, "value": value}))
    }

    pub(crate) fn target(&self, v: &Value) -> Result<&Arc<api::Render>> {
        self.targets
            .get(&v["target"].as_u64().context("Missing target")?)
            .context("Unknown render target")
    }
}

struct App {
    #[cfg(target_os = "macos")]
    activity: Option<activity::RenderActivity>,
    host: Option<Host>,
    proxy: EventLoopProxy<Message>,
    model: Option<PathBuf>,
    evidence: Option<PathBuf>,
    workflow: bool,
    error: Option<String>,
}

impl ApplicationHandler<Message> for App {
    fn resumed(&mut self, e: &ActiveEventLoop) {
        if self.host.is_none() {
            match Host::new(
                e,
                self.proxy.clone(),
                self.model.as_deref(),
                self.evidence.clone(),
                self.workflow,
            ) {
                Ok(h) => self.host = Some(h),
                Err(error) => {
                    self.error = Some(format!("{error:#}"));
                    e.exit();
                }
            }
        }
    }

    fn user_event(&mut self, e: &ActiveEventLoop, message: Message) {
        if let Some(host) = &mut self.host {
            if let Err(error) = host.message(message) {
                eprintln!("IPC: {error:#}");
            }
            host.window.request_redraw();
            if host.closing {
                e.exit();
            }
            if let Some(options) = host.restart.take() {
                let mut command = std::process::Command::new(std::env::current_exe().unwrap());
                if let Some(gpu) = options["gpu"].as_str() {
                    command.env("MUTRACER_VIEWER_GPU", gpu);
                }
                if let Some(backend) = options["backend"].as_str() {
                    command.env("MUTRACER_VIEWER_BACKEND", backend);
                }
                match command.spawn() {
                    Ok(_) => e.exit(),
                    Err(error) => {
                        eprintln!("Restart failed: {error}");
                    }
                }
            }
        }
    }

    fn window_event(&mut self, e: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        let Some(host) = &mut self.host else {
            return;
        };
        if matches!(event, WindowEvent::Focused(false)) {
            host.release_pointer_capture();
        }
        #[cfg(target_os = "linux")]
        host.handle_linux_input(&event);
        let result = match event {
            WindowEvent::CloseRequested => {
                e.exit();
                Ok(())
            }
            WindowEvent::Resized(size) => {
                host.gpu.resize(size.width, size.height);
                host.dirty = true;
                let _ = host.sync_window_state();
                #[cfg(not(target_os = "linux"))]
                {
                    host.webview
                        .set_bounds(wry::Rect {
                            position: wry::dpi::PhysicalPosition::new(0, 0).into(),
                            size: wry::dpi::PhysicalSize::new(size.width, size.height).into(),
                        })
                        .map_err(Into::into)
                }
                #[cfg(target_os = "linux")]
                {
                    host.native_bounds()
                }
            }
            WindowEvent::Focused(true)
            | WindowEvent::Occluded(false)
            | WindowEvent::Moved(_)
            | WindowEvent::ScaleFactorChanged { .. } => {
                host.last_surface = None;
                host.dirty = true;
                let _ = host.sync_window_state();
                host.window.request_redraw();
                Ok(())
            }
            WindowEvent::RedrawRequested => host.frame(),
            _ => Ok(()),
        };
        if let Err(error) = result {
            if let Err(report) = host.fail_render(format!("{error:#}")) {
                self.error = Some(format!("{report:#}"));
                e.exit();
            }
        }
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn device_event(&mut self, _: &ActiveEventLoop, _: DeviceId, event: DeviceEvent) {
        if let DeviceEvent::MouseMotion { delta: (dx, dy) } = event {
            if let Some(host) = self.host.as_mut().filter(|host| host.pointer_captured) {
                let _ = host.navigation_delta(dx, dy);
            }
        }
    }

    fn exiting(&mut self, _: &ActiveEventLoop) {
        if let Some(host) = &mut self.host {
            host.capture_pointer(false);
        }
    }

    fn new_events(&mut self, e: &ActiveEventLoop, cause: StartCause) {
        if matches!(cause, StartCause::ResumeTimeReached { .. }) {
            if let Some(host) = self.host.as_mut().filter(|h| h.needs_tick()) {
                // RedrawRequested itself can be display-paced on macOS. Refill
                // on the timer wakeup, without waiting for another redraw.
                match host.refill() {
                    Ok(true) => {}
                    Ok(false) => host.window.request_redraw(),
                    Err(error) => {
                        if let Err(report) = host.fail_render(format!("{error:#}")) {
                            self.error = Some(format!("{report:#}"));
                            e.exit();
                        }
                    }
                }
            }
        }
    }

    fn about_to_wait(&mut self, e: &ActiveEventLoop) {
        #[cfg(target_os = "linux")]
        while gtk::events_pending() {
            gtk::main_iteration_do(false);
        }
        if let Some(host) = &self.host {
            let ticking = host.needs_tick();
            #[cfg(target_os = "macos")]
            activity::RenderActivity::sync(
                &mut self.activity,
                ticking
                    && !host.paused
                    && host.render_loop.as_ref().is_some_and(|l| {
                        !matches!(
                            l.status(),
                            api::RenderLoopStatus::Idle
                                | api::RenderLoopStatus::Finished
                                | api::RenderLoopStatus::Error
                        )
                    }),
                host.awaiting_camera.is_some()
                    || host.render_loop.as_ref().is_some_and(|l| l.changing()),
            );
            if ticking {
                e.set_control_flow(ControlFlow::WaitUntil(Instant::now() + host.tick_delay()));
            } else {
                e.set_control_flow(ControlFlow::Wait);
            }
            if !host.workflow
                && host.evidence.is_some()
                && std::env::var("MUTRACER_NATIVE_GPU_VALIDATION").as_deref() == Ok("1")
                && host
                    .evidence
                    .as_ref()
                    .is_some_and(|dir| dir.join("run.json").is_file())
            {
                e.exit();
            }
            if host.evidence.is_some() {
                if host.started.elapsed() > Duration::from_secs(120) {
                    e.exit();
                } else if !ticking {
                    e.set_control_flow(ControlFlow::WaitUntil(
                        Instant::now() + Duration::from_millis(16),
                    ));
                }
            }
            // GTK still needs polling when the renderer is idle. Do not replace
            // the 1 ms refill wakeup while rendering.
            #[cfg(target_os = "linux")]
            if !ticking {
                e.set_control_flow(ControlFlow::WaitUntil(
                    Instant::now() + Duration::from_millis(16),
                ));
            }
        }
    }
}

fn main() -> Result<()> {
    if std::env::var("MUTRACER_NATIVE_PROFILE").as_deref() == Ok("1") {
        mutracer_native::logging::stderr();
    }
    let mut model = None;
    let mut evidence = None;
    let mut workflow = false;
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--package-smoke" {
            return smoke::run(&PathBuf::from(
                args.next().context("Package output directory")?,
            ));
        }
        if arg == "--workflow-evidence" {
            workflow = true;
            evidence = Some(PathBuf::from(
                args.next().context("Workflow evidence directory")?,
            ));
        } else if arg == "--evidence" {
            evidence = Some(PathBuf::from(args.next().context("Evidence directory")?));
        } else if arg == "--startup-smoke" {
            let report = PathBuf::from(args.next().context("Startup report")?);
            evidence = Some(
                report
                    .parent()
                    .unwrap_or(std::path::Path::new("."))
                    .join("startup-window"),
            );
        } else {
            model = Some(PathBuf::from(arg));
        }
    }
    // The headless package smoke returns above, so it runs without a display.
    #[cfg(target_os = "linux")]
    gtk::init()?;
    let event_loop = EventLoop::<Message>::with_user_event().build()?;
    let mut app = App {
        #[cfg(target_os = "macos")]
        activity: None,
        host: None,
        proxy: event_loop.create_proxy(),
        model,
        evidence,
        workflow,
        error: None,
    };
    event_loop.run_app(&mut app)?;
    if let Some(error) = app.error {
        bail!(error);
    }
    Ok(())
}
