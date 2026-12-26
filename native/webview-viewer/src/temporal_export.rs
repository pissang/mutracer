//! Keep the offline filter on one thread for the entire shot. Each reply
//! releases the engine for the next scene commit from the WebView.
use super::*;
use std::sync::mpsc;

struct Job {
    id: Value,
    input: Option<(u32, api::Camera)>,
}

pub(crate) struct Session {
    pub target: u64,
    pub cancel: api::CancelToken,
    sender: Option<mpsc::Sender<Job>>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.sender.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn export_options(
    engine: &api::Engine,
    request: api::TemporalRequest,
) -> Result<api::TemporalOptions> {
    // The viewport pump is paused. Commit the first pose before inspecting its materials.
    engine.update()?;
    Ok(request.resolve_for(engine)?)
}

fn export_plan(plan: api::TemporalPlan, options: api::TemporalOptions) -> Value {
    json!({
        "historyRadius": {"min":plan.min, "max":plan.max},
        "postRadius":plan.post_radius, "stabilizationRadius":plan.stabilization_radius,
        "reflectionMotion":plan.reflection_motion, "bytes":plan.bytes,
        "strength":plan.strength(), "reduced":plan.is_reduced(options)
    })
}

impl Host {
    pub(crate) fn temporal_request(&mut self, request: &Value) -> Result<()> {
        let args = &request["args"];
        let target = args["target"].as_u64().context("Missing export target")?;
        let input = if args["index"].is_null() {
            None
        } else {
            Some((
                serde_json::from_value(args["index"].clone())?,
                wire::camera(&args["camera"])?,
            ))
        };
        if !args["settings"].is_null() {
            ensure!(
                self.temporal.is_none() && self.export.is_none(),
                "Export already running"
            );
            let request: api::TemporalRequest = serde_json::from_value(args["settings"].clone())?;
            let options = export_options(&self.engine, request)?;
            let render = self.target(args)?.clone();
            let mut settings = render.settings()?;
            settings.aovs = api::TemporalDenoiser::AOVS;
            settings.aov_resolution = api::AovResolution::Render;
            settings.capture_reflections = options.reflection_motion;
            let samples = settings.max_samples;
            render.set_settings(settings)?;
            // The worker reports progress directly. Avoid queuing sample events
            // for the viewport while its frame pump is suspended.
            self.sample_subscriptions.remove(&target);
            let (sender, receiver) = mpsc::channel();
            let cancel = api::CancelToken::new();
            let shot = Shot {
                target,
                render,
                samples,
                engine: self.engine.clone(),
                binary: self.binary.clone(),
                cancel: cancel.clone(),
                proxy: self.proxy.clone(),
                session: self.import_session,
            };
            let worker = std::thread::Builder::new()
                .name("temporal-export".into())
                .spawn(move || shot.run(receiver, options))?;
            self.temporal = Some(Session {
                target,
                cancel,
                sender: Some(sender),
                worker: Some(worker),
            });
        }
        let session = self
            .temporal
            .as_ref()
            .filter(|s| s.target == target)
            .context("Missing temporal session")?;
        session
            .sender
            .as_ref()
            .unwrap()
            .send(Job {
                id: request["id"].clone(),
                input,
            })
            .map_err(|_| anyhow::anyhow!("Temporal worker stopped"))
    }
}

struct Shot {
    engine: api::Engine,
    render: Arc<api::Render>,
    samples: u32,
    target: u64,
    binary: binary::Shared,
    cancel: api::CancelToken,
    proxy: EventLoopProxy<Message>,
    session: u64,
}

type FilterResult<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn reply(proxy: &EventLoopProxy<Message>, session: u64, payload: Value) {
    let _ = proxy.send_event(Message {
        body: format!(
            "@worker-reply:{}",
            json!({"session":session,"reply":payload})
        ),
    });
}

impl Shot {
    fn run(self, receiver: mpsc::Receiver<Job>, options: api::TemporalOptions) {
        let spatial = api::TemporalSpatial::Oidn(Some(wire::weight_path(wire::CLEAN_AUX_LARGE)));
        let mut filter = api::TemporalDenoiser::new(&self.engine, options, spatial)
            .and_then(|filter| filter.begin(&self.render));
        for job in receiver {
            let result = match filter.as_mut() {
                Ok(filter) => {
                    let first = filter.plan().is_none();
                    self.process(filter, job.input).map(|mut result| {
                        if first && let Some(plan) = filter.plan() {
                            result["plan"] = export_plan(plan, options);
                        }
                        result
                    })
                }
                Err(e) => Err(e.to_string().into()),
            };
            let payload = match result {
                Ok(result) => json!({"id":job.id,"result":result}),
                Err(e) => json!({"id":job.id,"error":e.to_string()}),
            };
            reply(&self.proxy, self.session, payload);
        }
    }

    fn process(
        &self,
        filter: &mut api::TemporalSequence,
        input: Option<(u32, api::Camera)>,
    ) -> FilterResult<Value> {
        let mut outputs = Vec::new();
        if let Some((_, camera)) = input {
            self.engine.update()?;
            let mut config = api::ConvergeOptions::new(self.samples);
            config.camera = Some(camera);
            config.cancel = Some(self.cancel.clone());
            let (proxy, session, target) = (self.proxy.clone(), self.session, self.target);
            config.on_progress = Some(Box::new(move |p| {
                reply(
                    &proxy,
                    session,
                    json!({"event":"exportProgress","value":{
                        "target":target,"stage":"final","samples":p.samples,"targetSamples":p.target_samples
                    }}),
                );
            }));
            self.render.converge(config)?;
            if let Some(frame) = filter.push()? {
                outputs.push(self.encode(frame)?);
            }
        } else if let Some(frame) = filter.flush()? {
            outputs.push(self.encode(frame)?);
        }
        Ok(json!({"outputs":outputs,"latency":filter.latency()}))
    }

    fn encode(&self, frame: api::OfflineFrame) -> FilterResult<Value> {
        let image = frame.read_pixels(false)?;
        let png = mutracer_native::scene_api::viewer_support::encode_temporal_png(image)?;
        let blob = self.binary.lock().unwrap().put(png);
        Ok(json!({"index":frame.index,"blob":blob}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_reduced_windows_even_when_strength_is_already_zero() -> Result<()> {
        let options = api::TemporalRequest {
            strength: Some(0.),
            memory_budget: Some(4 << 30),
            ..Default::default()
        }
        .resolve(false)
        .unwrap();
        let small = export_plan(options.estimate([128, 96], 1).unwrap(), options);
        let large = export_plan(options.estimate([3840, 2160], 1).unwrap(), options);
        assert_eq!(small["reduced"], false);
        assert_eq!(large["reduced"], true);
        assert_eq!(large["strength"], 0.);
        assert_eq!(large["historyRadius"], json!({"min":1,"max":1}));
        assert_eq!(large["postRadius"], 0);
        Ok(())
    }

    #[test]
    #[ignore = "requires a real GPU"]
    fn auto_reflection_uses_staged_materials_without_a_viewport_tick() -> Result<()> {
        use mutracer_native::scene_api as scene;
        let engine = api::Engine::new(Default::default())?;
        for (roughness, expected) in [(0.8, false), (0.01, true), (0.8, false)] {
            let mut s = scene::Scene::new();
            let g = s.add_geometry(scene::Geometry::new(
                vec![-1., -1., 0., 1., -1., 0., 0., 1., 0.],
                vec![0, 1, 2],
            ))?;
            let mut material = scene::OpenPbrMaterial::default();
            material.values.roughness = roughness;
            let m = s.add_material(material)?;
            s.add_mesh(scene::Mesh::new(g, m))?;
            engine.set_scene_object(&s)?;
            let options = export_options(&engine, api::TemporalRequest::default())?;
            assert_eq!(options.reflection_motion, expected);
            let plan = options.estimate([768, 432], 1).unwrap();
            assert_eq!(plan.stabilization_radius, if expected { 4 } else { 0 });
            assert_eq!(plan.latency(), if expected { 23 } else { 19 });
            let report = export_plan(plan, options);
            assert_eq!(report["strength"], if expected { 0.5 } else { 0.15 });
            assert_eq!(report["reduced"], false);
        }
        Ok(())
    }
}
