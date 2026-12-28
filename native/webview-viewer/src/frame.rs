//! Render loop ticking, refill scheduling, surface presentation, export progress and evidence.
use super::*;

pub(crate) struct Export {
    pub(crate) request: Value,
    pub(crate) target: u64,
    pub(crate) samples: u32,
    pub(crate) completed: bool,
    pub(crate) camera: api::Camera,
}

const FRAME_INTERVAL: Duration = Duration::from_millis(16);
const POLL_INTERVAL: Duration = Duration::from_millis(1);

// A slow final sample outlives the refill lease. Repeated ticks in the
// meantime recompose the same image and queue more work behind that sample.
fn timer_delay(elapsed: Duration, stationary_final: bool, can_refill: bool) -> Duration {
    if stationary_final && !can_refill {
        FRAME_INTERVAL.saturating_sub(elapsed).max(POLL_INTERVAL)
    } else {
        POLL_INTERVAL
    }
}

impl Host {
    // Walk/fly motion is integrated by the UI. Stop topping up the old
    // camera while the first delta makes the round trip. Never extend the
    // deadline on repeated events if the UI doesn't produce a new pose.
    pub(crate) fn navigation_delta(&mut self, dx: f64, dy: f64) -> Result<()> {
        self.event("navigationInput", json!({"dx": dx, "dy": dy}))?;
        if dx != 0. || dy != 0. {
            self.orbit.navigation_motion();
            if self.stationary_final() {
                self.awaiting_camera.get_or_insert_with(Instant::now);
            }
        }
        Ok(())
    }

    fn waiting_for_camera(&mut self) -> bool {
        if let Some(since) = self.awaiting_camera {
            if self.stationary_final() && since.elapsed() < FRAME_INTERVAL * 2 {
                return true;
            }
            self.awaiting_camera = None;
        }
        false
    }

    fn stationary_final(&self) -> bool {
        !self.dirty
            && !self.paused
            && self.export.is_none()
            && self
                .render_loop
                .as_ref()
                .is_some_and(|l| l.status() == api::RenderLoopStatus::Converging)
    }

    pub(crate) fn tick_delay(&self) -> Duration {
        timer_delay(
            self.last_loop_frame.elapsed(),
            self.stationary_final(),
            self.render_loop
                .as_ref()
                .is_some_and(|l| l.needs_refill() || self.polling_sample),
        )
    }

    pub(crate) fn profile_samples(&mut self) {
        if !self.profile {
            return;
        }
        let Some(loop_) = self.render_loop.as_ref() else {
            return;
        };
        if !matches!(
            loop_.status(),
            api::RenderLoopStatus::Converging
                | api::RenderLoopStatus::Denoising
                | api::RenderLoopStatus::Finished
        ) {
            return;
        }
        let samples = loop_.final_render().samples();
        if samples == 0 {
            return;
        }
        let now = Instant::now();
        let first = self.sample_started.is_none();
        let start = *self.sample_started.get_or_insert(now);
        if first {
            eprintln!(
                "{}",
                json!({
                    "clientFirstSampleProfile": {
                        "commitMs": self.commit_started.map(|t| t.elapsed().as_secs_f64() * 1000.),
                        "fromImportMs": self.import_started.map(|t| t.elapsed().as_secs_f64() * 1000.),
                        "samples": samples
                    }
                })
            );
        }
        for target in [16, 256] {
            if samples >= target && self.sample_milestones.insert(target) {
                eprintln!(
                    "{}",
                    json!({
                        "clientSamplesProfile": {
                            "target": target,
                            "samples": samples,
                            "fromFirstMs": now.duration_since(start).as_secs_f64() * 1000.,
                            "size": [loop_.final_render().width(), loop_.final_render().height()],
                            "gpuMs": loop_.final_render().gpu_sample_time_ms(),
                            "retainedModels": self.active_models.len(),
                            "camera": self.camera.world_matrix,
                            "settings": format!("{:?}", loop_.final_render().settings())
                        }
                    })
                );
            }
        }
    }

    pub(crate) fn refill(&mut self) -> Result<bool> {
        if self.waiting_for_camera() {
            return Ok(true);
        }
        if self.stationary_final() && self.last_loop_frame.elapsed() < FRAME_INTERVAL {
            let render = self.render_loop.as_ref().unwrap().final_render();
            if mutracer_native::scene_api::viewer_support::service_flight(render)? {
                self.polling_sample = true;
                return Ok(true);
            }
        }
        self.polling_sample = false;
        // Stationary final batches do not need a FIFO surface acquisition. Input
        // and commits mark the host dirty or revoke the RenderLoop refill lease.
        if self.render_failure.is_none()
            && !self.paused
            && self.temporal.is_none()
            && self.export.is_none()
            && !self.dirty
            && self.last_loop_frame.elapsed() < FRAME_INTERVAL
            && self
                .render_loop
                .as_ref()
                .is_some_and(api::RenderLoop::needs_refill)
        {
            self.timing.run(
                &self.gpu,
                self.render_loop.as_mut().unwrap(),
                api::RenderLoop::refill,
            )?;
            if self.render_loop.as_ref().unwrap().status() == api::RenderLoopStatus::Error {
                if let Some(message) = self.execution_failure() {
                    self.fail_render(message)?;
                    return Ok(true);
                }
            }
            self.profile_samples();
            return Ok(true);
        }
        Ok(false)
    }

    pub(crate) fn frame(&mut self) -> Result<()> {
        if self.temporal.is_some() || self.render_failure.is_some() || self.waiting_for_camera() {
            return Ok(());
        }
        self.polling_sample = false;
        self.last_loop_frame = Instant::now();
        let mut presented = false;
        if let Some(job) = self.export.as_ref().filter(|job| !job.completed) {
            let target = &self.targets[&job.target];
            let status = target.refine()?;
            let samples = target.samples();
            self.event(
                "exportProgress",
                json!({
                    "target": job.target,
                    "stage": if target.denoising() { "denoising" } else { "final" },
                    "samples": samples,
                    "targetSamples": job.samples
                }),
            )?;
            if status == api::RenderStatus::Error {
                let job = self.export.take().unwrap();
                self.engine.set_camera(Some(job.camera))?;
                self.send(json!({"id": job.request["id"], "error": self.engine.last_error()}))?;
            } else if status == api::RenderStatus::Finished {
                let request_id = self.export.as_ref().unwrap().request["id"].clone();
                self.export.as_mut().unwrap().completed = true;
                self.send(json!({
                    "id": request_id,
                    "result": {
                        "samples": samples,
                        "averageSamplesPerPixel": samples,
                        "pilotSamples": 0,
                        "adaptiveSampling": false
                    }
                }))?;
            }
        } else if self.export.is_none() && !self.paused {
            if let Some(render_loop) = &mut self.render_loop {
                let before = render_loop.presentations();
                let status = self
                    .timing
                    .run(&self.gpu, render_loop, api::RenderLoop::tick)?;
                presented = render_loop.presentations() != before;
                self.phase = format!("{status:?}").to_lowercase();
            }
        }
        if self.phase == "error" {
            if let Some(message) = self.execution_failure() {
                return self.fail_render(message);
            }
        }
        self.profile_samples();
        for (id, config) in &self.target_configs {
            if config["denoiser"]["type"] == "jnlm" {
                wire::denoiser(&self.targets[id], &config["denoiser"])?;
            }
        }
        let events = self.events.lock().unwrap().drain(..).collect::<Vec<_>>();
        for event in events {
            self.send(event)?;
        }
        let hdr = self
            .gpu
            .set_hdr(self.engine.display().settings().hdr_output_enabled);
        let surface_key = (
            self.render_loop.as_ref().map_or(0, |l| l.presentations()),
            self.rect,
            [self.gpu.config.width, self.gpu.config.height],
            hdr,
        );
        // Acquiring a FIFO frame can block. Poll GPU completion without
        // acquiring another surface frame until the composed output changes.
        if self.last_surface != Some(surface_key) {
            let image = if hdr {
                if let Some(loop_) = &self.render_loop {
                    if let Some(render) = loop_.presented_render() {
                        self.engine.display().compose_hdr(render)?
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                self.engine.display().texture()
            };
            self.last_surface = self
                .gpu
                .present(&self.window, image, self.rect)?
                .then_some(surface_key);
        }
        self.publish_timing(presented)?;
        let first_sample = self.publish_first_sample
            && self.render_loop.as_ref().is_some_and(|l| {
                l.final_render().samples() > 0
                    && matches!(
                        l.status(),
                        api::RenderLoopStatus::Converging
                            | api::RenderLoopStatus::Denoising
                            | api::RenderLoopStatus::Finished
                    )
            });
        if self.ready
            && (first_sample
                || self.last_publish.elapsed() > Duration::from_millis(100)
                || !self.needs_tick())
        {
            let states = self
                .targets
                .iter()
                .map(|(id, r)| {
                    (
                        id.to_string(),
                        json!({
                            "samples": r.samples(),
                            "aovSamples": r.aov_samples_rendered(),
                            "width": r.width(),
                            "height": r.height(),
                            "status": format!("{:?}", r.status()).to_lowercase(),
                            "denoising": r.denoising(),
                            "frameTimeMs": r.gpu_sample_time_ms()
                        }),
                    )
                })
                .collect::<serde_json::Map<_, _>>();
            let d = self.engine.diagnostics();
            let graphs = json!({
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
            });
            self.event(
                "state",
                json!({
                    "phase": if self.paused { "paused" } else { &self.phase },
                    "targets": states,
                    "stationarySamples": self.render_loop.as_ref().and_then(api::RenderLoop::stationary_preview_samples),
                    "previewRevision": self.timing.preview_revision,
                    "viewportSize": self.engine.display().size(),
                    "diagnostics": {
                        "backend": "webgpu",
                        "adapterName": d.info.adapter_name,
                        "width": self.engine.display().size()[0],
                        "height": self.engine.display().size()[1],
                        "lastError": d.last_error,
                        "materialGraphs": graphs
                    }
                }),
            )?;
            self.last_publish = Instant::now();
            if first_sample {
                self.publish_first_sample = false;
            }
        }
        self.dirty = false;
        if self.stationary_final() {
            let render = self.render_loop.as_ref().unwrap().final_render();
            self.polling_sample =
                mutracer_native::scene_api::viewer_support::service_flight(render)?;
        }
        self.write_evidence()?;
        Ok(())
    }

    fn write_evidence(&self) -> Result<()> {
        if let (Some(dir), Some(loop_)) = (&self.evidence, &self.render_loop) {
            if loop_.status() == api::RenderLoopStatus::Finished
                && !dir.join("final.hdr.f32").exists()
            {
                std::fs::create_dir_all(dir)?;
                // A kept preview can finish before the final target has any samples.
                let render = loop_.presented_render().unwrap_or(loop_.final_render());
                let image = render.read_pixels(api::PixelKind::Hdr)?;
                std::fs::write(
                    dir.join("final.hdr.f32"),
                    image
                        .data
                        .iter()
                        .flat_map(|v| v.to_le_bytes())
                        .collect::<Vec<_>>(),
                )?;
                std::fs::write(
                    dir.join("final.png"),
                    self.engine.display().encode_png(render)?,
                )?;
                std::fs::write(
                    dir.join("run.json"),
                    serde_json::to_vec_pretty(&json!({
                        "width": image.width,
                        "height": image.height,
                        "samples": render.samples(),
                        "seed": render.settings()?.seed,
                        "presentations": self.gpu.presentations
                    }))?,
                )?;
            }
        }
        Ok(())
    }

    pub(crate) fn execution_failure(&self) -> Option<String> {
        self.engine.last_error().filter(|message| {
            message.starts_with("GPU execution failed") || message.starts_with("GPU device lost")
        })
    }

    pub(crate) fn fail_render(&mut self, message: String) -> Result<()> {
        if self.render_failure.is_some() {
            return Ok(());
        }
        eprintln!("Native rendering failed: {message}");
        self.render_failure = Some(message.clone());
        self.phase = "error".into();
        self.dirty = false;
        if let Some(job) = self.export.take() {
            self.send(json!({"id": job.request["id"], "error": message}))?;
        }
        // Keep the WebView alive so its device command can restart the process
        // with a fresh device. Never compose or credit another failed GPU frame.
        let targets = self
            .targets
            .iter()
            .map(|(id, r)| {
                (
                    id.to_string(),
                    json!({
                        "samples": r.samples(),
                        "aovSamples": r.aov_samples_rendered(),
                        "width": r.width(),
                        "height": r.height(),
                        "status": "error",
                        "denoising": false
                    }),
                )
            })
            .collect::<serde_json::Map<_, _>>();
        self.event(
            "state",
            json!({
                "phase": "error",
                "targets": targets,
                "diagnostics": {
                    "backend": "webgpu",
                    "adapterName": self.engine.info().adapter_name,
                    "width": self.gpu.config.width,
                    "height": self.gpu.config.height,
                    "lastError": message
                }
            }),
        )?;
        self.event("error", json!(message))
    }

    pub(crate) fn needs_tick(&self) -> bool {
        if self.temporal.is_some() || self.render_failure.is_some() {
            return false;
        }
        self.dirty
            || self.timing.pending()
            || self.last_surface.is_none()
            || self.export.as_ref().is_some_and(|job| !job.completed)
            || !self.paused
                && self
                    .render_loop
                    .as_ref()
                    .is_some_and(api::RenderLoop::needs_tick)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_stationary_frames_without_refill_wait_for_the_frame_boundary() {
        let elapsed = Duration::from_millis(3);
        assert_eq!(timer_delay(elapsed, true, false) + elapsed, FRAME_INTERVAL);
        assert_eq!(timer_delay(elapsed, true, true), POLL_INTERVAL);
        assert_eq!(timer_delay(elapsed, false, false), POLL_INTERVAL);
        assert_eq!(timer_delay(FRAME_INTERVAL, true, false), POLL_INTERVAL);
    }
}
