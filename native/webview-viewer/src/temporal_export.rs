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
            let options = request.resolve_for(&self.engine)?;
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
        let mut filter = api::TemporalDenoiser::new(&self.engine, options, spatial);
        for job in receiver {
            let result = match filter.as_mut() {
                Ok(filter) => self.process(filter, job.input),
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
        filter: &mut api::TemporalDenoiser,
        input: Option<(u32, api::Camera)>,
    ) -> FilterResult<Value> {
        let mut outputs = Vec::new();
        if let Some((index, camera)) = input {
            self.engine.update()?;
            let mut config = api::ConvergeOptions::new(self.samples);
            config.camera = Some(camera);
            config.sample_sequence_offset = index
                .checked_mul(self.samples)
                .ok_or("Sample offset overflow")?;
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
            filter.converge(&self.render, config)?;
            filter.push(index, &self.render)?;
            while let Some(frame) = filter.drain() {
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
