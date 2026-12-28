//! IPC command dispatch, settings synchronization and message routing.
use super::*;

impl Host {
    pub(crate) fn settings(&mut self, v: &Value) -> Result<()> {
        // Parse all settings before mutating the engine. SDK validation guards values.
        let configs = v["targets"].as_array().context("Expected targets")?;
        let parsed = configs
            .iter()
            .map(|c| {
                Ok((
                    c["id"].as_u64().context("Target ID")?,
                    wire::render(&c["settings"], &c["fixedSize"])?,
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        let display = wire::display(&v["display"])?;
        for (id, (settings, auto_candidates)) in parsed {
            if let Some(target) = self.targets.get(&id) {
                if self.target_configs.get(&id) != configs.iter().find(|c| c["id"] == id) {
                    target.set_settings(settings)?;
                    target.set_auto_direct_light_candidates(auto_candidates)?;
                }
            } else {
                let target = Arc::new(api::Render::new(&self.engine, settings)?);
                target.set_auto_direct_light_candidates(auto_candidates)?;
                let events = self.events.clone();
                let subscription = target.on_sample(move |event| {
                    events.lock().unwrap().push(json!({
                        "event": "sample",
                        "value": {
                            "target": id,
                            "samples": event.samples,
                            "isFirstFrame": event.is_first_frame,
                            "frameTimeMs": event.frame_time_ms
                        }
                    }));
                });
                self.sample_subscriptions.insert(id, subscription);
                self.targets.insert(id, target);
            }
        }
        for c in configs {
            let id = c["id"].as_u64().unwrap();
            if self.target_configs.get(&id) != Some(c) {
                let target = &self.targets[&id];
                target
                    .set_viewer_handoff_samples(c["handoffSamples"].as_u64().unwrap_or(4) as u32)?;
                let fallback = c["fallback"].as_u64().and_then(|id| self.targets.get(&id));
                target.set_fallback(fallback.map(Arc::as_ref))?;
                #[cfg(all(target_os = "windows", feature = "dlss-rr"))]
                if c["denoiser"]["type"] == "dlss" {
                    let filter = self
                        .dlss
                        .as_ref()
                        .context("DLSS runtime is unavailable")?
                        .clone();
                    target.set_jnlm_display_filter(None)?;
                    target.set_custom_denoiser(Some(filter), api::DenoiseSchedule::EverySample)?;
                } else {
                    wire::denoiser(target, &c["denoiser"])?;
                }
                #[cfg(not(all(target_os = "windows", feature = "dlss-rr")))]
                wire::denoiser(target, &c["denoiser"])?;
                self.target_configs.insert(id, c.clone());
            }
        }
        self.engine.display().set_settings(display)?;
        #[cfg(not(target_os = "linux"))]
        let size = v["size"].as_array().context("Expected display size")?;
        #[cfg(not(target_os = "linux"))]
        {
            ensure!(size.len() == 2, "Expected display size");
            self.engine.display().set_size(
                size[0].as_u64().context("Invalid width")? as u32,
                size[1].as_u64().context("Invalid height")? as u32,
            )?;
        }
        self.output_aspect = v["aspect"]
            .as_f64()
            .filter(|n| n.is_finite() && *n > 0.)
            .unwrap_or(0.);
        #[cfg(target_os = "linux")]
        self.native_bounds()?;
        let upscale = v["upscale"].as_bool().unwrap_or(false);
        if upscale && self.upscale.is_none() {
            self.upscale = Some(self.engine.display().add_upscale(api::EasuOptions {
                albedo_detail: true,
                ..Default::default()
            })?);
        } else if !upscale {
            self.upscale = None;
        }
        let final_id = v["final"].as_u64();
        let preview_id = v["preview"].as_u64();
        let preview_filter = preview_id
            .and_then(|id| self.target_configs.get(&id))
            .map(|c| &c["denoiser"]);
        let temporal = preview_filter.is_some_and(|filter| filter["type"] == "temporal");
        let revision = preview_filter
            .and_then(|filter| filter["previewRevision"].as_str())
            .map(str::to_owned);
        let debug = v["debug"] == true;
        if self.timing.enabled != debug
            || self.timing.temporal != temporal
            || self.timing.preview_revision != revision
        {
            self.timing.reset();
            self.timing.enabled = debug;
            self.timing.temporal = temporal;
            self.timing.preview_revision = revision;
        }
        let coalesce = v["coalesce"].as_bool().unwrap_or(false);
        if let Some(final_target) = final_id.and_then(|id| self.targets.get(&id)) {
            if self.render_loop.is_none() {
                self.render_loop = Some(api::RenderLoop::new(
                    &self.engine,
                    api::RenderLoopOptions {
                        preview: preview_id
                            .and_then(|id| self.targets.get(&id))
                            .map(|t| api::LoopRender::Render(t.clone())),
                        final_render: api::LoopRender::Render(final_target.clone()),
                        syncs: vec![self.orbit.activity.clone()],
                        coalesce_scene_updates: coalesce,
                        ..Default::default()
                    },
                )?);
            }
            self.render_loop.as_mut().unwrap().coalesce_scene_updates = coalesce;
            let preview_enabled = final_target.settings().is_ok()
                && configs
                    .iter()
                    .find(|c| c["id"].as_u64() == final_id)
                    .is_some_and(|c| !c["fallback"].is_null());
            let requested = v["selection"] == "preview";
            let keep = preview_id
                .and_then(|id| self.target_configs.get(&id))
                .is_some_and(|c| c["keepTemporalPreview"] == true);
            let loop_ = self.render_loop.as_mut().unwrap();
            loop_.set_keep_temporal_preview(preview_enabled && temporal && keep);
            loop_.set_select(move |info| {
                if preview_enabled && (requested || info.changing) {
                    api::Selection::Preview
                } else {
                    api::Selection::Final
                }
            });
        }
        Ok(())
    }

    pub(crate) fn command(&mut self, request: &Value) -> Result<Option<Value>> {
        ensure!(request["version"] == 1, "Unsupported IPC version");
        let args = &request["args"];
        let name = request["command"].as_str().context("Missing command")?;
        if self.handle_window_command(name, args)? {
            self.dirty = true;
            return Ok(Some(Value::Null));
        }
        match name {
            "ready" => {
                self.ready = true;
                self.window_state = (
                    self.window.is_maximized(),
                    self.window.fullscreen().is_some(),
                );
                let platform = if cfg!(target_os = "macos") {
                    "macos"
                } else if cfg!(target_os = "windows") {
                    "windows"
                } else {
                    "linux"
                };
                return Ok(Some(json!({
                    "adapterName": self.engine.info().adapter_name,
                    "maxImageDimension": self.gpu.device.limits().max_texture_dimension_2d.min(8192),
                    "hwrt": self.engine.info().hardware_ray_query,
                    "dlssRR": self.dlss_available(),
                    "gpuSelection": !self.dlss_available(),
                    "adapters": pollster::block_on(self.gpu.instance.enumerate_adapters(wgpu::Backends::all()))
                        .iter()
                        .filter(|a| a.is_surface_supported(&self.gpu.surface))
                        .map(|a| a.get_info().name)
                        .collect::<Vec<_>>(),
                    "backend": if self.engine.info().backend == api::Backend::Software { "software" } else { "hardware" },
                    "hdrWindow": self.gpu.hdr_supported(),
                    "layout": if cfg!(target_os = "linux") { "split" } else { "overlay" },
                    "platform": platform,
                    "frameless": cfg!(any(target_os = "macos", target_os = "windows")),
                    "maximized": self.window_state.0,
                    "fullscreen": self.window_state.1
                })));
            }
            "openFiles" => {
                return Ok(Some(json!(
                    rfd::FileDialog::new().pick_files().unwrap_or_default()
                )));
            }
            "readFiles" => {
                let paths = args["paths"]
                    .as_array()
                    .context("File paths")?
                    .iter()
                    .map(|v| v.as_str().map(PathBuf::from).context("File path"))
                    .collect::<Result<Vec<_>>>()?;
                let first = paths.first().context("No files")?;
                let root = first.parent().context("File directory")?;
                let mut files = Vec::new();
                for path in &paths {
                    let metadata = std::fs::metadata(path)?;
                    let name = path
                        .strip_prefix(root)
                        .unwrap_or(path.file_name().context("File name")?.as_ref())
                        .to_string_lossy();
                    let blob = self.binary.lock().unwrap().put_file(path.clone());
                    files.push(json!({
                        "path": name,
                        "blob": blob,
                        "size": metadata.len(),
                        "lastModified": metadata.modified()?.duration_since(std::time::UNIX_EPOCH)?.as_millis() as u64
                    }));
                }
                return Ok(Some(json!({"hostPath": first, "files": files})));
            }
            "beginImport" => {
                if self.profile {
                    self.import_started = Some(Instant::now());
                }
                return Ok(Some(Value::Null));
            }
            "importGltf" => {
                let path = PathBuf::from(args["path"].as_str().context("Model path")?);
                let models = self.models.clone();
                let mailbox = self.binary.clone();
                let proxy = self.proxy.clone();
                let id = request["id"].clone();
                let serial = self.import_serial.fetch_add(1, Ordering::SeqCst) + 1;
                let latest = self.import_serial.clone();
                let gate = self.import_gate.clone();
                let session = self.import_session;
                std::thread::spawn(move || {
                    // Decode one large source at a time. Superseded requests may
                    // finish their decoder call, but cannot retain or publish it.
                    let _guard = gate.lock().unwrap();
                    let result = (|| -> Result<Value> {
                        ensure!(latest.load(Ordering::SeqCst) == serial, "Import cancelled");
                        let started = Instant::now();
                        let document = initial_files::read_document(&path)?;
                        if model_import::requires_js(&document) {
                            return Ok(json!({"fallback": true}));
                        }
                        let load_started = Instant::now();
                        let model = mutracer_native::scene_api::viewer_support::Model::load(&path)?;
                        let load_ms = load_started.elapsed().as_secs_f64() * 1000.;
                        let manifest_started = Instant::now();
                        let mut pool = models.lock().unwrap();
                        ensure!(latest.load(Ordering::SeqCst) == serial, "Import cancelled");
                        let result = pool.insert(model, document, &mailbox);
                        if std::env::var("MUTRACER_NATIVE_PROFILE").as_deref() == Ok("1") {
                            eprintln!(
                                "{}",
                                json!({
                                    "clientImportProfile": {
                                        "modelMs": load_ms,
                                        "manifestMs": manifest_started.elapsed().as_secs_f64() * 1000.,
                                        "totalMs": started.elapsed().as_secs_f64() * 1000.
                                    }
                                })
                            );
                        }
                        result
                    })();
                    let reply = match result {
                        Ok(result) if result["fallback"] != true => {
                            // Large documents/previews must not become a megabyte
                            // evaluate_script expression on the UI thread.
                            let manifest = mailbox
                                .lock()
                                .unwrap()
                                .put(serde_json::to_vec(&result).unwrap());
                            json!({
                                "id": id,
                                "result": {
                                    "manifest": manifest,
                                    "id": result["id"],
                                    "descriptor": result["descriptor"]
                                }
                            })
                        }
                        Ok(result) => json!({"id": id, "result": result}),
                        Err(error) => json!({"id": id, "error": format!("{error:#}")}),
                    };
                    let _ = proxy.send_event(Message {
                        body: format!(
                            "@worker-reply:{}",
                            json!({"session": session, "reply": reply})
                        ),
                    });
                });
                return Ok(None);
            }
            "releaseModel" => {
                for field in ["descriptor", "manifest"] {
                    if let Some(key) = args[field].as_str() {
                        self.binary.lock().unwrap().discard(key);
                    }
                }
                self.models
                    .lock()
                    .unwrap()
                    .release(args["id"].as_u64().context("Model id")?);
                self.models.lock().unwrap().collect(&self.active_models);
                return Ok(Some(Value::Null));
            }
            "files" => {
                return Ok(Some(initial_files::stage(
                    std::path::Path::new(args["path"].as_str().context("Model path")?),
                    &self.binary,
                )?));
            }
            "commit" => {
                let next = if let Some(key) = args["blob"].as_str() {
                    let bytes = self.binary.lock().unwrap().take(key)?;
                    Some(Arc::new(decode_packet(
                        self.descriptor.as_deref().map(Vec::as_slice),
                        bytes,
                    )?))
                } else {
                    None
                };
                if args["settings"].is_object() {
                    self.last_surface = None;
                    self.settings(&args["settings"])?;
                }
                if let Some(next) = next {
                    self.commit_started = Some(Instant::now());
                    self.sample_started = None;
                    self.sample_milestones.clear();
                    self.last_surface = None;
                    let retained = args["refs"]["geometries"]
                        .as_array()
                        .is_some_and(|a| !a.is_empty())
                        || args["refs"]["textures"]
                            .as_array()
                            .is_some_and(|a| !a.is_empty());
                    let (bytes, active) = if retained {
                        let hydrate_started = Instant::now();
                        let (bytes, active) =
                            self.models.lock().unwrap().hydrate(&next, &args["refs"])?;
                        if self.profile {
                            eprintln!(
                                "{}",
                                json!({
                                    "clientHydrateProfile": {
                                        "ms": hydrate_started.elapsed().as_secs_f64() * 1000.,
                                        "bytes": bytes.len()
                                    }
                                })
                            );
                        }
                        (Arc::new(bytes), active)
                    } else {
                        (next.clone(), Default::default())
                    };
                    let validated = ValidatedDescriptor::from_shared(
                        self.validated_descriptor.as_ref(),
                        bytes,
                    )?;
                    validated.publish(&self.engine)?;
                    self.validated_descriptor = Some(validated);
                    self.active_models = active;
                    self.models.lock().unwrap().collect(&self.active_models);
                    self.publish_first_sample = true;
                    self.descriptor = Some(next);
                }
                if args["clear"] == true {
                    self.last_surface = None;
                    self.engine.clear_scene()?;
                    self.descriptor = None;
                    self.validated_descriptor = None;
                    self.active_models.clear();
                    self.models.lock().unwrap().collect(&self.active_models);
                }
                if args["camera"].is_array() {
                    let target = args["cameraTarget"]
                        .as_array()
                        .filter(|v| v.len() == 3)
                        .map(|v| {
                            glam::Vec3::new(
                                v[0].as_f64().unwrap_or(0.) as f32,
                                v[1].as_f64().unwrap_or(0.) as f32,
                                v[2].as_f64().unwrap_or(0.) as f32,
                            )
                        });
                    self.camera = self.orbit.sync_camera(
                        wire::camera(&args["camera"])?,
                        target,
                        args["cameraRevision"].as_u64(),
                    );
                    if let Some(camera) = self.benchmark_camera {
                        self.camera = camera;
                    }
                    self.awaiting_camera = None;
                    self.engine.set_camera(Some(self.camera))?;
                }
            }
            "settled" => {
                if let Some(message) = &self.render_failure {
                    bail!("{message}");
                }
                if let Some(loop_) = &self.render_loop {
                    ensure!(
                        loop_.status() != api::RenderLoopStatus::Error,
                        "Render failed: {:?}",
                        self.engine.last_error()
                    );
                }
                return Ok(Some(json!(self.render_loop.as_ref().is_some_and(
                    |l| l.status() == api::RenderLoopStatus::Finished
                        && !l.needs_tick()
                        && (l.stationary_preview_samples().is_some()
                            || l.final_render().status() == api::RenderStatus::Finished)
                        && !self.engine.diagnostics().preparing
                        && !self.engine.diagnostics().compiling
                ))));
            }
            "artifact" => {
                ensure!(self.workflow, "Evidence driver is disabled");
                let label = args["label"].as_str().context("Artifact name")?;
                ensure!(
                    !label.is_empty()
                        && label
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-'),
                    "Invalid artifact name"
                );
                let kind = args["kind"].as_str().context("Artifact type")?;
                ensure!(
                    ["png", "f32", "json", "mp4"].contains(&kind),
                    "Invalid artifact type"
                );
                let bytes = self
                    .binary
                    .lock()
                    .unwrap()
                    .take(args["blob"].as_str().context("Artifact payload")?)?;
                let dir = self.evidence.as_ref().unwrap();
                std::fs::create_dir_all(dir)?;
                std::fs::write(dir.join(format!("{label}.{kind}")), bytes)?;
            }
            "workflowDone" => {
                ensure!(self.workflow, "Evidence driver is disabled");
                let dir = self.evidence.as_ref().unwrap();
                std::fs::create_dir_all(dir)?;
                std::fs::write(dir.join("workflow.json"), serde_json::to_vec_pretty(args)?)?;
                self.closing = true;
            }
            "uiBounds" => {
                self.webview.set_bounds(wry::Rect {
                    position: wry::dpi::LogicalPosition::new(0., 0.).into(),
                    size: wry::dpi::LogicalSize::new(
                        args["width"].as_f64().unwrap_or(900.),
                        args["height"].as_f64().unwrap_or(800.),
                    )
                    .into(),
                })?;
            }
            "quit" => self.closing = true,
            "device" => {
                self.restart = Some(args.clone());
            }
            "capturePointer" => {
                let capture = args["capture"].as_bool().context("Mouse capture bool")?;
                return Ok(Some(json!(self.capture_pointer(capture))));
            }
            "navigation" => {
                self.navigation_enabled = args["enabled"].as_bool().context("Navigation bool")?;
                if !self.navigation_enabled {
                    self.release_pointer_capture();
                }
                self.orbit.cancel_input();
                #[cfg(target_os = "linux")]
                {
                    self.down = None;
                    self.navigation_dragging = false;
                }
            }
            "viewport" => {
                #[cfg(target_os = "linux")]
                {
                    return Ok(Some(Value::Null));
                }
                let dpr = self.window.scale_factor();
                let s = self.window.inner_size();
                let n = |k: &str| -> Result<u32> {
                    let value = args[k].as_f64().context("Viewport coordinate")?;
                    ensure!(value.is_finite() && value >= 0., "Invalid viewport");
                    Ok((value * dpr).round() as u32)
                };
                let x = n("x")?;
                let y = n("y")?;
                self.rect = [
                    x,
                    y,
                    n("width")?.min(s.width.saturating_sub(x)),
                    n("height")?.min(s.height.saturating_sub(y)),
                ];
                self.logical_height = args["height"].as_f64().unwrap_or(1.) as f32;
            }
            "pause" => self.paused = args["paused"].as_bool().context("Pause bool")?,
            "sky" => {
                let width = args["width"].as_u64().context("Sky width")? as u32;
                let height = args["height"].as_u64().context("Sky height")? as u32;
                ensure!(
                    width > 0
                        && height > 0
                        && width <= self.gpu.device.limits().max_texture_dimension_2d
                        && height <= self.gpu.device.limits().max_texture_dimension_2d,
                    "Sky dimensions exceed device limits"
                );
                let time = args["sky"]["time"].as_f64().context("Sky time")? as f32;
                let intensity = args["intensity"].as_f64().context("Sky intensity")? as f32;
                let ambient = args["ambient"].as_array().context("Sky ambient")?;
                ensure!(ambient.len() == 3, "Sky RGB ambient");
                let ambient = ambient
                    .iter()
                    .map(|n| n.as_f64().context("Ambient number").map(|v| v as f32))
                    .collect::<Result<Vec<_>>>()?;
                let pixels = self.sky.bake(time, width, height)?;
                let bytes = pixels
                    .iter()
                    .enumerate()
                    .flat_map(|(i, v)| {
                        if i % 4 == 3 {
                            1f32
                        } else {
                            v * intensity + ambient[i % 4]
                        }
                        .to_le_bytes()
                    })
                    .collect();
                let blob = self.binary.lock().unwrap().put(bytes);
                return Ok(Some(json!({"blob": blob})));
            }
            "save" => {
                let bytes = self
                    .binary
                    .lock()
                    .unwrap()
                    .take(args["blob"].as_str().context("Missing binary")?)?;
                let path = rfd::FileDialog::new()
                    .set_file_name(args["name"].as_str().unwrap_or("mutracer.png"))
                    .save_file();
                if let Some(path) = path {
                    std::fs::write(path, bytes)?;
                    return Ok(Some(json!(true)));
                }
                return Ok(Some(json!(false)));
            }
            "saveTarget" => {
                let bytes = self.engine.display().encode_png(self.target(args)?)?;
                let path = rfd::FileDialog::new()
                    .set_file_name(args["name"].as_str().unwrap_or("mutracer.png"))
                    .save_file();
                if let Some(path) = path {
                    std::fs::write(path, bytes)?;
                    return Ok(Some(json!(true)));
                }
                return Ok(Some(json!(false)));
            }
            "pixels" => {
                let kind = wire::pixel(args["kind"].as_str().unwrap_or("hdr"))?;
                let mut image = self.target(args)?.read_pixels(kind)?;
                if kind == api::PixelKind::Normal {
                    // Browser readPixels('normal') exposes encoded RGB plus guide
                    // coverage; the SDK's normal guide is signed, with alpha 1.
                    let coverage = self.target(args)?.read_pixels(api::PixelKind::Albedo)?;
                    for (normal, albedo) in image
                        .data
                        .chunks_exact_mut(4)
                        .zip(coverage.data.chunks_exact(4))
                    {
                        if albedo[3] > 0. {
                            for value in &mut normal[..3] {
                                *value = *value * 0.5 + 0.5;
                            }
                            normal[3] = albedo[3];
                        } else {
                            normal.fill(0.);
                        }
                    }
                }
                let bytes = if kind == api::PixelKind::Id {
                    image
                        .id_data
                        .unwrap_or_default()
                        .iter()
                        .flat_map(|v| v.to_le_bytes())
                        .collect()
                } else {
                    image.data.iter().flat_map(|v| v.to_le_bytes()).collect()
                };
                let blob = self.binary.lock().unwrap().put(bytes);
                return Ok(Some(
                    json!({"width": image.width, "height": image.height, "blob": blob}),
                ));
            }
            "image" => {
                let bytes = self.engine.display().encode_png(self.target(args)?)?;
                let blob = self.binary.lock().unwrap().put(bytes);
                return Ok(Some(json!({"blob": blob})));
            }
            "pick" => {
                let result = self.engine.pick_surface(
                    args["x"].as_f64().context("Pick X")? as f32,
                    args["y"].as_f64().context("Pick Y")? as f32,
                )?;
                return Ok(Some(match result {
                    api::SurfacePick::Unavailable => json!("unavailable"),
                    api::SurfacePick::Background => json!(null),
                    api::SurfacePick::Hit(hit) => {
                        json!({"object": hit.object, "material": hit.material, "instance": hit.instance})
                    }
                }));
            }
            "depth" => {
                let depth = self.engine.read_depth_samples(api::DepthSampleArea {
                    x: args["x"].as_f64().unwrap_or(0.5) as f32,
                    y: args["y"].as_f64().unwrap_or(0.5) as f32,
                    size: args["size"].as_f64().unwrap_or(0.004) as f32,
                })?;
                return Ok(Some(json!(depth.map(|a| a.to_vec()))));
            }
            "graphs" => {
                let d =
                    mutracer_native::scene_api::viewer_support::graph_diagnostics(&self.engine)?;
                return Ok(Some(json!({
                    "outcome": "settled",
                    "state": {
                        "revision": d.scene_revision,
                        "installedRevision": d.scene_revision,
                        "status": if d.compiling || d.preparing {
                            "compiling"
                        } else if d.material_graphs.is_empty() {
                            "ready"
                        } else {
                            "failed"
                        },
                        "diagnostics": d.material_graphs,
                        "topologyCount": d.cached_pipelines
                    }
                })));
            }
            "temporalExport" => {
                self.temporal_request(request)?;
                return Ok(None);
            }
            "cancelTemporal" => {
                if let Some(session) = &self.temporal {
                    if Some(session.target) == args["target"].as_u64() {
                        session.cancel.cancel();
                    }
                }
            }
            "converge" => {
                ensure!(
                    self.export.is_none() && self.temporal.is_none(),
                    "Export already running"
                );
                let target = self.target(args)?;
                let mut settings = target.settings()?;
                settings.max_samples = args["samples"].as_u64().context("Samples")? as u32;
                target.set_settings(settings.clone())?;
                let camera = self.camera;
                if args["camera"].is_array() {
                    self.engine
                        .set_camera(Some(wire::camera(&args["camera"])?))?;
                }
                self.engine.update()?;
                self.export = Some(frame::Export {
                    request: request.clone(),
                    target: args["target"].as_u64().unwrap(),
                    samples: settings.max_samples,
                    completed: false,
                    camera,
                });
                return Ok(None);
            }
            "cancel" => {
                if let Some(job) = self.export.take() {
                    self.engine.set_camera(Some(job.camera))?;
                    self.send(json!({"id": job.request["id"], "error": "Export cancelled"}))?;
                }
            }
            "dropTarget" => {
                if let Some(id) = args["target"].as_u64() {
                    if self.temporal.as_ref().is_some_and(|s| s.target == id) {
                        self.temporal = None;
                    }
                    if self.export.as_ref().is_some_and(|job| job.target == id) {
                        let job = self.export.take().unwrap();
                        self.engine.set_camera(Some(job.camera))?;
                    }
                    self.sample_subscriptions.remove(&id);
                    self.targets.remove(&id);
                    self.target_configs.remove(&id);
                }
            }
            "frontendError" => bail!("Frontend: {}", args["message"]),
            name => bail!("Unknown Engine command: {name}"),
        }
        self.dirty = true;
        Ok(Some(Value::Null))
    }

    pub(crate) fn message(&mut self, message: Message) -> Result<()> {
        if let Some(path) = message.body.strip_prefix("@model-path:") {
            return self.event(
                "openModel",
                json!({"path": serde_json::from_str::<String>(path)?}),
            );
        }
        if let Some(reply) = message.body.strip_prefix("@worker-reply:") {
            let reply: Value = serde_json::from_str(reply)?;
            if reply["session"].as_u64() == Some(self.import_session) {
                return self.send(reply["reply"].clone());
            }
            return Ok(());
        }
        if message.body == "__content_process_terminated" {
            // A new document has fresh target/request IDs. Drop all session state
            // and incomplete uploads before it reconnects; never replay the import
            // that terminated the process from initialization scripts or cache.
            self.import_serial.fetch_add(1, Ordering::SeqCst);
            self.import_session += 1;
            self.ready = false;
            self.paused = false;
            self.orbit = input::Orbit::default();
            self.navigation_enabled = false;
            self.capture_pointer(false);
            #[cfg(target_os = "linux")]
            {
                self.down = None;
                self.navigation_dragging = false;
            }
            self.phase = "preparing".into();
            self.render_loop = None;
            self.timing = Default::default();
            self.temporal = None;
            self.export = None;
            self.sample_subscriptions.clear();
            self.targets.clear();
            self.target_configs.clear();
            self.upscale = None;
            self.engine.clear_scene()?;
            self.engine.update()?;
            self.descriptor = None;
            self.validated_descriptor = None;
            self.active_models.clear();
            self.models.lock().unwrap().clear();
            self.binary.lock().unwrap().clear();
            self.events.lock().unwrap().clear();
            self.webview
                .load_url("mutracer://localhost/index.html?recovered=1#model=spheres")?;
            self.dirty = true;
            return Ok(());
        }
        if message.body.starts_with('~') {
            if self.navigation_enabled || self.export.is_some() || self.temporal.is_some() {
                return Ok(());
            }
            if self.orbit.packet(&message.body, self.logical_height)? {
                self.camera = self.orbit.camera();
                self.engine.set_camera(Some(self.camera))?;
                self.event(
                    "camera",
                    json!({
                        "matrix": self.camera.world_matrix,
                        "target": self.orbit.target.to_array(),
                        "zoom": self.camera.zoom,
                        "revision": self.orbit.revision,
                        "words": wire::camera_words(&self.camera)
                    }),
                )?;
                self.dirty = true;
            }
            return Ok(());
        }
        let request: Value = serde_json::from_str(&message.body)?;
        match self.command(&request) {
            Ok(Some(result)) => self.send(json!({"id": request["id"], "result": result})),
            Ok(None) => Ok(()),
            Err(error) => {
                eprintln!("Engine command: {error:#}");
                self.send(json!({"id": request["id"], "error": format!("{error:#}")}))
            }
        }
    }
}
