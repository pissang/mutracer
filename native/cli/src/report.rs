//! Run reports for still, preview and render. The supervisor emits `start` and
//! `summary`; the render worker emits `device`, `traversal` and `progress`.
//! Each report is a JSON line on stdout and a readable line on stderr. A stdio
//! session sends its `device` and `traversal` records in protocol replies.
use crate::{
    error::Error,
    progress,
    run::{Renderer, Settings},
};
use mutracer_native::api;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// Shortest gap between progress reports, so short runs report none.
const PROGRESS_INTERVAL: Duration = Duration::from_secs(5);

fn emit(record: Value, text: &str) {
    progress(record);
    eprintln!("mutracer: {text}");
}

fn name(value: impl Serialize) -> String {
    match serde_json::to_value(value) {
        Ok(Value::String(name)) => name,
        other => other.map(|v| v.to_string()).unwrap_or_default(),
    }
}

/// Readable duration: `850 ms`, `12.3 s`, `4m 05s` or `1h 02m`.
pub fn duration(ms: f64) -> String {
    let seconds = (ms / 1000.).max(0.);
    if seconds < 1. {
        format!("{ms:.0} ms")
    } else if seconds < 60. {
        format!("{seconds:.1} s")
    } else if seconds < 3600. {
        let s = seconds.round() as u64;
        format!("{}m {:02}s", s / 60, s % 60)
    } else {
        let m = (seconds / 60.).round() as u64;
        format!("{}h {:02}m", m / 60, m % 60)
    }
}

fn count(n: u64, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// What the supervisor learns from its own and forwarded worker events.
struct Run {
    command: &'static str,
    output: PathBuf,
    started: Instant,
    frames: Option<u64>,
    rendered: u64,
    reused: u64,
    render_ms: f64,
    retries: u64,
    warnings: u64,
    adapter: Option<String>,
    traversal: Option<String>,
    /// The worker's error, which explains a generic supervisor error.
    error: Option<Value>,
}

static RUN: Mutex<Option<Run>> = Mutex::new(None);

/// Reports the command, its inputs and the host before any work starts.
pub fn start(command: &'static str, shot: &Path, output: &Path) {
    let cpus = std::thread::available_parallelism().map_or(0, |n| n.get());
    let env: serde_json::Map<String, Value> = std::env::vars()
        .filter(|(key, _)| key.starts_with("MUTRACER_") || key.starts_with("NVIDIA_"))
        .map(|(key, value)| (key, Value::String(value)))
        .collect();
    let (os, arch) = (std::env::consts::OS, std::env::consts::ARCH);
    let version = env!("CARGO_PKG_VERSION");
    emit(
        json!({"event":"start","command":command,"version":version,"shot":shot,"output":output,
            "host":{"os":os,"arch":arch,"cpus":cpus},"env":env}),
        &format!(
            "{command} {} -> {} (mutracer {version}, {os} {arch}, {cpus} CPUs)",
            shot.display(),
            output.display()
        ),
    );
    *RUN.lock().unwrap() = Some(Run {
        command,
        output: output.to_owned(),
        started: Instant::now(),
        frames: (command == "still").then_some(1),
        rendered: 0,
        reused: 0,
        render_ms: 0.,
        retries: 0,
        warnings: 0,
        adapter: None,
        traversal: None,
        error: None,
    });
}

/// Updates the run from an event this process prints.
pub fn observe(record: &Value) {
    let mut run = RUN.lock().unwrap();
    let Some(run) = run.as_mut() else { return };
    match record["event"].as_str() {
        Some("plan") => run.frames = record["cost"]["frames"].as_u64(),
        Some("frame") => {
            run.rendered += 1;
            run.render_ms += record["elapsedMs"].as_f64().unwrap_or(0.);
        }
        Some("reused") => run.reused += 1,
        Some("warning") => run.warnings += 1,
        Some("retry") => run.retries += 1,
        Some("device") => run.adapter = record["adapter"]["name"].as_str().map(Into::into),
        Some("traversal") => run.traversal = record["traversal"].as_str().map(Into::into),
        Some("encoded") => run.output = record["path"].as_str().unwrap_or_default().into(),
        Some("error") => {
            run.error = Some(json!({"code": record["code"], "message": record["message"]}))
        }
        Some("sequence") => run.output = record["path"].as_str().unwrap_or_default().into(),
        _ => {}
    }
}

/// Prints the worker's events in order and records them for the summary.
pub fn forward(stdout: impl Read) {
    for line in BufReader::new(stdout)
        .lines()
        .map_while(std::result::Result::ok)
    {
        match serde_json::from_str::<Value>(&line) {
            Ok(record) => progress(record),
            Err(_) => println!("{line}"),
        }
    }
}

/// Reports a worker error on stdout, where the supervisor reads it.
pub fn worker_error(error: &Error) {
    let mut record = json!(error);
    record["event"] = json!("error");
    progress(record);
}

/// Reports the outcome of a started run, with the error when it failed.
pub fn finish(result: &Result<(), Error>) {
    let Some(run) = RUN.lock().unwrap().take() else {
        return;
    };
    let elapsed = run.started.elapsed().as_secs_f64() * 1000.;
    let per_frame = (run.rendered > 0).then(|| run.render_ms / run.rendered as f64);
    let error = result.as_ref().err().map(|e| {
        run.error
            .clone()
            .unwrap_or_else(|| json!({"code": e.code, "message": e.message}))
    });
    let record = json!({
        "event": "summary", "ok": result.is_ok(), "command": run.command, "output": run.output,
        "elapsedMs": elapsed, "frames": {"total": run.frames, "rendered": run.rendered, "reused": run.reused},
        "renderMs": run.render_ms, "msPerFrame": per_frame, "adapter": run.adapter,
        "traversal": run.traversal, "retries": run.retries, "warnings": run.warnings,
        "error": error,
    });
    let total = run.frames.map_or_else(|| "?".into(), |n| n.to_string());
    let mut text = match &error {
        None => format!(
            "{} finished in {}: {}/{total} frames ({} rendered, {} reused)",
            run.command,
            duration(elapsed),
            run.rendered + run.reused,
            run.rendered,
            run.reused
        ),
        Some(e) => format!(
            "{} failed after {} with code {}: {}",
            run.command,
            duration(elapsed),
            e["code"],
            e["message"].as_str().unwrap_or_default()
        ),
    };
    if let Some(ms) = per_frame {
        text += &format!(", {} per frame", duration(ms));
    }
    if let Some(adapter) = &run.adapter {
        text += &format!(" on {adapter}");
    }
    if let Some(traversal) = &run.traversal {
        text += &format!(" ({traversal} traversal)");
    }
    if run.retries > 0 {
        text += &format!(", {}", count(run.retries, "retry", "retries"));
    }
    if run.warnings > 0 {
        text += &format!(", {}", count(run.warnings, "warning", "warnings"));
    }
    if error.is_none() {
        text += &format!(" -> {}", run.output.display());
    }
    emit(record, &text);
}

/// A renderer that reports its device and the progress of `tracker`.
pub fn renderer(settings: Settings, tracker: Tracker) -> crate::error::Result<Renderer> {
    let mut renderer = Renderer::new(settings)?;
    let (record, text) = device(&renderer.engine, &settings);
    emit(record, &text);
    renderer.tracker = Some(tracker);
    Ok(renderer)
}

/// Keeps the stdio session's renderer when its GPU settings match `settings`
/// and otherwise replaces it. Returns the new renderer's device record, which
/// the session sends in a protocol reply because stdout carries the protocol.
pub fn served(
    slot: &mut Option<(Settings, Renderer)>,
    settings: Settings,
) -> crate::error::Result<Option<Value>> {
    if slot.as_ref().is_some_and(|(old, _)| {
        (old.size, old.upscale, old.spp, old.denoise, old.tracer, &old.render)
            == (
                settings.size,
                settings.upscale,
                settings.spp,
                settings.denoise,
                settings.tracer,
                &settings.render,
            )
    }) {
        return Ok(None);
    }
    if slot.as_ref().is_some_and(|(_, r)| r.oidn3.is_some()) {
        return Err(crate::error::Error::validation("/settings", "An OIDN 3 sequence is active", "Flush before changing render settings."));
    }
    let renderer = Renderer::new(settings)?;
    let (record, text) = device(&renderer.engine, &settings);
    eprintln!("mutracer: {text}");
    *slot = Some((settings, renderer));
    Ok(Some(record))
}

/// The stdio session's traversal record for a new renderer's committed scene.
pub fn traversal(new: bool, render: &api::Render, settings: &Settings) -> Option<Value> {
    let (record, text) = traversal_record(render, settings).filter(|_| new)?;
    eprintln!("mutracer: {text}");
    Some(record)
}

/// The traversal the committed scene uses, with the reason for a fallback.
fn traversal_record(render: &api::Render, settings: &Settings) -> Option<(Value, String)> {
    let (backend, reason) = render.backend().ok()?;
    let traversal = match backend {
        api::Backend::Hardware => "hardware",
        api::Backend::Software => "software",
    };
    let mut text = format!("traversal {traversal}");
    if backend == api::Backend::Software && !reason.is_empty() {
        text += &format!(" ({reason})");
    }
    let record =
        json!({"event":"traversal","traversal":traversal,"tracer":settings.tracer,"reason":reason});
    Some((record, text))
}

/// The device record: the adapter, hardware ray-query support and the resolved settings.
fn device(engine: &api::Engine, settings: &Settings) -> (Value, String) {
    let info = engine.info();
    let adapter = &info.adapter;
    let adapters: Vec<Value> = api::Engine::adapters()
        .iter()
        .map(|a| {
            let a = a.get_info();
            json!({"name": a.name, "api": format!("{:?}", a.backend), "type": format!("{:?}", a.device_type)})
        })
        .collect();
    let api = format!("{:?}", adapter.backend);
    let kind = format!("{:?}", adapter.device_type);
    let driver = [adapter.driver.as_str(), adapter.driver_info.as_str()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let rt = if info.hardware_ray_query {
        "hardware ray queries available"
    } else {
        "no hardware ray queries"
    };
    let [width, height] = settings.size;
    (
        json!({"event":"device","pid":std::process::id(),
            "adapter":{"name":adapter.name,"api":api,"type":kind,"vendor":format!("{:#06x}",adapter.vendor),
                "device":format!("{:#06x}",adapter.device),"driver":adapter.driver,"driverInfo":adapter.driver_info},
            "hardwareRayQuery":info.hardware_ray_query,"tracer":settings.tracer,"adapters":adapters,"settings":settings}),
        format!(
            "GPU {} ({api}, {kind}{}), {rt}; tracer {}, {width}x{height}, {} spp, denoise {}",
            adapter.name,
            if driver.is_empty() {
                String::new()
            } else {
                format!(", driver {driver}")
            },
            name(settings.tracer),
            settings.spp,
            name(settings.denoise),
        ),
    )
}

struct Progress {
    started: Instant,
    last: Instant,
    total: u32,
    done: u32,
    frame: u32,
    traversal: bool,
}

/// Worker progress across the frames it renders. Reports at most every
/// [`PROGRESS_INTERVAL`], from sample batches and finished frames.
#[derive(Clone)]
pub struct Tracker(Arc<Mutex<Progress>>);

impl Tracker {
    pub fn new(total: u32) -> Self {
        let now = Instant::now();
        Self(Arc::new(Mutex::new(Progress {
            started: now,
            last: now,
            total,
            done: 0,
            frame: 0,
            traversal: false,
        })))
    }
    /// Sets the number of frames this worker renders.
    pub fn set_total(&self, total: u32) {
        self.0.lock().unwrap().total = total;
    }
    /// Removes a frame that was reused instead of rendered.
    pub fn skip(&self) {
        let mut state = self.0.lock().unwrap();
        state.total = state.total.saturating_sub(1);
    }
    /// Starts a frame and returns the sample callback for its convergence.
    pub fn begin(&self, frame: u32) -> Box<dyn FnMut(api::ConvergeProgress) + Send> {
        self.0.lock().unwrap().frame = frame;
        let tracker = self.clone();
        Box::new(move |p| tracker.report(Some((p.samples, p.target_samples.max(1)))))
    }
    /// Finishes a frame. The first one also reports the traversal in use.
    pub fn converged(&self, render: &api::Render, settings: &Settings) {
        let first = {
            let mut state = self.0.lock().unwrap();
            state.done += 1;
            !std::mem::replace(&mut state.traversal, true)
        };
        if first && let Some((record, text)) = traversal_record(render, settings) {
            emit(record, &text);
        }
        self.report(None);
    }
    fn report(&self, samples: Option<(u32, u32)>) {
        let mut state = self.0.lock().unwrap();
        let now = Instant::now();
        if now.duration_since(state.last) < PROGRESS_INTERVAL || state.total == 0 {
            return;
        }
        state.last = now;
        let elapsed = now.duration_since(state.started).as_secs_f64() * 1000.;
        let partial = samples.map_or(0., |(s, t)| f64::from(s) / f64::from(t));
        let fraction = ((f64::from(state.done) + partial) / f64::from(state.total)).min(1.);
        let eta = (fraction > 0.).then(|| elapsed * (1. - fraction) / fraction);
        let percent = (fraction * 1000.).round() / 10.;
        let mut text = format!(
            "{percent}%: {}/{} frames",
            state.done.min(state.total),
            state.total
        );
        if let Some((samples, target)) = samples {
            text += &format!(", frame {} at {samples}/{target} samples", state.frame);
        }
        text += &format!(", {} elapsed", duration(elapsed));
        if let Some(eta) = eta {
            text += &format!(", about {} left", duration(eta));
        }
        let record = json!({"event":"progress","percent":percent,"framesDone":state.done,"framesTotal":state.total,
            "frame":state.frame,"samples":samples.map(|s| s.0),"targetSamples":samples.map(|s| s.1),
            "elapsedMs":elapsed,"etaMs":eta});
        drop(state);
        emit(record, &text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations_read_at_every_scale() {
        assert_eq!(duration(850.), "850 ms");
        assert_eq!(duration(12_340.), "12.3 s");
        assert_eq!(duration(245_000.), "4m 05s");
        assert_eq!(duration(3_720_000.), "1h 02m");
    }
}
