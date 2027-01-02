use crate::{
    error::{Error, Result},
    render_settings::{self, SampleSequence},
    run::{Format, Settings},
    shot::Denoise,
    warnings::Warning,
};
use mutracer_native::api;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{sync::mpsc, thread, time::Duration};

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub mode: Option<String>,
    pub cuts: Vec<Cut>,
    /// OIDN 3 initial warmup; the SDK supplies the default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warmup_frames: Option<u32>,
    /// History to trust, 0 through 1. Default 0.5.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strength: Option<f64>,
    /// Defaults to "auto", using the first scene and available GPU budget.
    pub reflection_motion: api::ReflectionMotionRequest,
    /// Centered vector shutter for offline temporal output. Default off.
    #[serde(
        deserialize_with = "motion_blur",
        skip_serializing_if = "api::MotionBlur::disabled"
    )]
    pub motion_blur: api::MotionBlur,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_invalidation: Option<api::HistoryInvalidation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_budget: Option<u64>,
    /// Explicit windows for capture experiments; rejected in shot files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub experimental_windows: Option<api::TemporalWindows>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(untagged, deny_unknown_fields)]
pub enum Cut {
    Frame(u32),
    Time { time: f64 },
}
// Serde also decodes structs from positional arrays. Shot and stream JSON
// require the named shutterAngle field, just like the Node API.
fn motion_blur<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<api::MotionBlur, D::Error> {
    let fields = serde_json::Map::deserialize(d)?;
    serde_json::from_value(Value::Object(fields)).map_err(serde::de::Error::custom)
}

impl Config {
    pub fn warmup_count(&self, denoise: Denoise) -> u32 {
        if denoise == Denoise::Oidn3Temporal {
            self.warmup_frames
                .unwrap_or(api::DEFAULT_OIDN3_WARMUP_FRAMES)
        } else {
            0
        }
    }
    pub fn check_frame(&self, settings: Settings, frame: u32, pointer: &str) -> Result<()> {
        // Preview uses a larger stride and skips temporal reconstruction.
        if settings.stride == 1
            && self.motion_blur.enabled()
            && settings.denoise != Denoise::Temporal
        {
            return Err(Error::validation(
                format!("{pointer}/temporal/motionBlur"),
                "Vector motion blur requires offline temporal denoising",
                "Set denoise to temporal or remove motionBlur.",
            ));
        }
        let offset = settings.offset(frame, pointer)?;
        if settings.denoise == Denoise::Oidn3Temporal {
            reserved_oidn3_offset(
                offset,
                self.warmup_count(settings.denoise),
                settings.spp,
                pointer,
            )?;
        }
        Ok(())
    }
    fn request(&self) -> api::TemporalRequest {
        api::TemporalRequest {
            strength: self.strength,
            reflection_motion: self.reflection_motion,
            motion_blur: self.motion_blur,
            history_invalidation: self.history_invalidation,
            memory_budget: self.memory_budget,
        }
    }
    fn resolve(&self) -> std::result::Result<api::TemporalOptions, String> {
        self.request()
            .resolve_with_windows(true, self.experimental_windows.unwrap_or_default())
    }
    /// Budget for smooth reflectors until the first scene resolves auto selection.
    pub fn options(&self) -> api::TemporalOptions {
        self.resolve().unwrap_or_default()
    }
    fn report(&self, options: api::TemporalOptions, plan: api::TemporalPlan) -> Value {
        let history = match options.history_radius {
            api::HistoryRadius::Fixed(_) => api::HistoryRadius::Fixed(plan.max),
            api::HistoryRadius::Adaptive { .. } => api::HistoryRadius::Adaptive {
                min: plan.min,
                max: plan.max,
            },
        };
        let mut report = json!({
            "requested": {
                "strength": self.strength.unwrap_or(api::DEFAULT_TEMPORAL_STRENGTH),
                "historyRadius": options.history_radius,
                "reflectionMotion": self.reflection_motion,
                "stabilizationRadius": options.stabilization_radius,
                "postRadius": options.post_radius,
                "stabilizeSparkle": options.stabilize_sparkle,
            },
            "selected": {
                "strength": plan.strength(),
                "historyRadius": history,
                "reflectionMotion": plan.reflection_motion,
                "stabilizationRadius": plan.stabilization_radius,
                "postRadius": plan.post_radius,
                "stabilizeSparkle": options.stabilize_sparkle && plan.post_radius > 0,
            },
            "reduced": plan.is_reduced(options),
        });
        if self.motion_blur.enabled() {
            report["requested"]["motionBlur"] = json!(self.motion_blur);
            report["selected"]["motionBlur"] = json!(plan.motion_blur);
        }
        report
    }

    pub fn estimate(&self, settings: Settings, objects: usize, cost: &mut Value) {
        if let Ok(plan) = self
            .options()
            .estimate_scene(settings.size, objects, objects)
        {
            cost["temporalGpuBytes"] = json!(plan.bytes);
            cost["latency"] = json!(plan.latency());
            cost["temporal"] = self.report(self.options(), plan);
        }
    }

    pub fn device_plan(&self, stream: &api::TemporalSequence, render: &api::Render) -> Value {
        let plan = stream.plan().expect("first temporal push produced a plan");
        json!({
            "event": "temporal",
            "traversal": render.backend().ok().map(|(backend, _)| format!("{backend:?}")),
            "latency": plan.latency(),
            "gpuBytes": plan.bytes,
            "temporal": self.report(stream.options(), plan),
        })
    }

    pub fn validate(&self, pointer: &str, duration: Option<f64>, fps: u32) -> Result<()> {
        if self.warmup_frames.is_some_and(|frames| frames > 64) {
            return Err(Error::validation(
                format!("{pointer}/warmupFrames"),
                "OIDN 3 warmup frames must be 0–64",
                "Choose an integer from 0 through 64.",
            ));
        }
        if self.mode.as_deref().is_some_and(|m| m != "offline") {
            return Err(Error::validation(
                format!("{pointer}/mode"),
                "Only offline temporal reconstruction is available",
                "Set mode to offline.",
            ));
        }
        self.resolve().map_err(|e| {
            Error::validation(
                pointer,
                e,
                "Check strength, shutter angle, history invalidation and byte budget.",
            )
        })?;
        for (i, cut) in self.cuts.iter().enumerate() {
            let t = match cut {
                Cut::Frame(frame) => f64::from(*frame) / f64::from(fps),
                Cut::Time { time } => *time,
            };
            if !t.is_finite() || t < 0. || duration.is_some_and(|end| t >= end) {
                return Err(Error::validation(
                    format!("{pointer}/cuts/{i}"),
                    "Cut is outside the shot",
                    "Choose a frame index or time inside the shot.",
                ));
            }
        }
        Ok(())
    }
    /// Validates a shot file, where experimental windows are not accepted.
    pub fn validate_shot(&self, pointer: &str, duration: f64, fps: u32) -> Result<()> {
        if self.experimental_windows.is_some() {
            return Err(Error::validation(
                format!("{pointer}/experimentalWindows"),
                "Experimental windows are available only to the capture command",
                "Set strength instead.",
            ));
        }
        self.validate(pointer, Some(duration), fps)
    }
    pub fn check_budget(&self, settings: Settings, objects: usize, pointer: &str) -> Result<()> {
        if settings.denoise == Denoise::Temporal && self.memory_budget.is_some() {
            self.options()
                .estimate_scene(settings.size, objects, objects)
                .map_err(|e| {
                    Error::validation(
                        format!("{pointer}/memoryBudget"),
                        e.to_string(),
                        "Increase the byte budget or reduce the output size.",
                    )
                })?;
        }
        Ok(())
    }
    pub fn cuts_at(&self, frame: u32, previous_time: f64, current_time: f64) -> bool {
        self.cuts.iter().any(|cut| match cut {
            Cut::Frame(index) => *index == frame,
            Cut::Time { time } => previous_time < *time && *time <= current_time,
        })
    }
    pub fn explicit_reflections(&self) -> bool {
        self.reflection_motion == api::ReflectionMotionRequest::On
    }

    pub fn start(
        &self,
        renderer: &crate::run::Renderer,
        planar: bool,
    ) -> Result<api::TemporalDenoiser> {
        let engine = &renderer.engine;
        let options = self
            .request()
            .resolve_for_with_windows(engine, self.experimental_windows.unwrap_or_default())
            .map_err(gpu)?;
        let mut settings = renderer.render.settings().map_err(gpu)?;
        if settings.capture_reflections != options.reflection_motion {
            settings.capture_reflections = options.reflection_motion;
            renderer.render.set_settings(settings).map_err(gpu)?;
        }
        let library = render_settings::denoiser_library(Denoise::Temporal, "/output/denoise")?;
        let mut denoiser =
            api::TemporalDenoiser::new(engine, options, api::TemporalSpatial::Oidn(library))
                .map_err(gpu)?;
        denoiser
            .experimental_planar_reflections(planar)
            .map_err(gpu)?;
        Ok(denoiser)
    }
}

pub(crate) struct Oidn3Export {
    sequence: api::Oidn3Sequence,
    // Keep a single active history resident across camera updates. Alternating
    // two large scenes every frame can stall even an eight-row dispatch.
    _permit: Option<std::fs::File>,
    warmup_frames: u32,
    published: bool,
}

impl Oidn3Export {
    pub fn render_frame(&mut self, options: api::ConvergeOptions) -> api::Result<u32> {
        let index = self.sequence.render_frame(options)?;
        self.published = true;
        Ok(index)
    }

    pub fn render_frame_png(
        &mut self,
        options: api::ConvergeOptions,
        compression: api::PngCompression,
    ) -> api::Result<api::PngEncoding> {
        let (_, job) = self.sequence.render_frame_png(options, compression)?;
        self.published = true;
        Ok(job)
    }

    pub fn reset(&mut self) -> api::Result<()> {
        self.sequence.reset()
    }
}

pub(crate) fn oidn3_sample_offset(
    settings: Settings,
    frame: u32,
    stream: Option<&Oidn3Export>,
) -> Result<u32> {
    let offset = settings.offset(frame, "/output")?;
    let Some(stream) = stream else {
        return Ok(offset);
    };
    let reserved = reserved_oidn3_offset(offset, stream.warmup_frames, settings.spp, "/output")?;
    Ok(
        if stream.published && settings.sample_sequence == SampleSequence::Frame {
            reserved
        } else {
            offset
        },
    )
}

fn reserved_oidn3_offset(offset: u32, warmup_frames: u32, spp: u32, pointer: &str) -> Result<u32> {
    warmup_frames
        .checked_mul(spp)
        .and_then(|warmup| offset.checked_add(warmup))
        .filter(|&value| value < u32::MAX && value.checked_add(spp).is_some())
        .ok_or_else(|| {
            Error::validation(
                format!("{pointer}/sampleSequenceOffset"),
                "OIDN 3 warmup exceeds the sample sequence range",
                "Reduce the offset or warmupFrames.",
            )
        })
}
pub fn validate_settings(settings: Settings, pointer: &str) -> Result<()> {
    if settings.denoise == Denoise::Temporal {
        if settings.stride != 1 {
            return Err(Error::validation(
                format!("{pointer}/stride"),
                "Temporal rendering requires stride 1",
                "Use the sequence command at full frame rate.",
            ));
        }
        if settings.sample_sequence != SampleSequence::Frame {
            return Err(Error::validation(
                format!("{pointer}/sampleSequence"),
                "Temporal rendering needs consecutive sample ranges",
                "Set sampleSequence to frame.",
            ));
        }
    }
    Ok(())
}
pub fn fallback(model: Denoise, pointer: &str) -> Option<Warning> {
    if model != Denoise::Temporal
        || render_settings::denoiser_library(model, pointer)
            .ok()?
            .is_some()
    {
        return None;
    }
    Some(Warning {
        code: "W3".into(),
        pointer: pointer.into(),
        message: "Temporal reconstruction is using bundled OIDN weights.".into(),
        hint: "Set MUTRACER_OIDN_WEIGHTS to the directory containing all three cleanAuxLarge weights for the reference spatial filter.".into(),
    })
}
pub fn gpu(e: impl std::fmt::Display) -> Error {
    Error::gpu(e.to_string())
}
// Metal can block inside command-buffer creation before a device poll or
// deadline check is possible. This guard runs only in the render worker, and
// only during a temporal GPU operation. Sampling and disk I/O are outside it.
fn watched<T>(timeout: Duration, stage: &str, operation: impl FnOnce() -> T) -> T {
    thread::scope(|scope| {
        let (done, completed) = mpsc::channel::<()>();
        scope.spawn(move || {
            if completed.recv_timeout(timeout) == Err(mpsc::RecvTimeoutError::Timeout) {
                eprintln!(
                    "GPU timeout during {stage} after {} seconds",
                    timeout.as_secs_f64()
                );
                std::process::exit(5);
            }
        });
        let result = operation();
        drop(done);
        result
    })
}

// Match the convergence budget for a single operation, including cold pipelines.
const TEMPORAL_TIMEOUT: Duration = Duration::from_secs(600);

pub fn push(filter: &mut api::TemporalSequence) -> Result<Option<api::OfflineFrame>> {
    let _permit = crate::run::gpu_permit()?;
    watched_gpu("temporal input", || filter.push())
}

/// Runs one temporal GPU operation under the same deadline as a push.
pub fn watched_gpu<T, E: std::fmt::Display>(
    stage: &str,
    operation: impl FnOnce() -> std::result::Result<T, E>,
) -> Result<T> {
    watched(TEMPORAL_TIMEOUT, stage, operation).map_err(gpu)
}

pub fn flush(filter: &mut api::TemporalSequence) -> Result<Option<api::OfflineFrame>> {
    let _permit = crate::run::gpu_permit()?;
    watched(TEMPORAL_TIMEOUT, "temporal flush", || filter.flush()).map_err(gpu)
}

pub fn geometry(render: &api::Render) -> Result<api::OfflineGeometry> {
    watched(TEMPORAL_TIMEOUT, "offline geometry", || {
        render.experimental_offline_geometry()
    })
    .map_err(gpu)
}

pub fn capture_inputs(render: &api::Render, scan: bool) -> Result<([u32; 2], Vec<u8>)> {
    watched(TEMPORAL_TIMEOUT, "capture input readback", || {
        if scan {
            let motion = render.read_pixels(api::PixelKind::Motion).map_err(gpu)?;
            let ids = render.read_pixels(api::PixelKind::Id).map_err(gpu)?;
            let ids = ids.id_data.ok_or_else(|| gpu("Missing input IDs"))?;
            let mut bytes = Vec::with_capacity((motion.data.len() + ids.len()) * 4);
            bytes.extend(motion.data.iter().flat_map(|word| word.to_le_bytes()));
            bytes.extend(ids.iter().flat_map(|word| word.to_le_bytes()));
            return Ok(([motion.width, motion.height], bytes));
        }
        let hdr = render.read_pixels(api::PixelKind::Hdr).map_err(gpu)?;
        let ids = render.read_pixels(api::PixelKind::Id).map_err(gpu)?;
        let ids = ids.id_data.ok_or_else(|| gpu("Missing input IDs"))?;
        let mut bytes = Vec::with_capacity(hdr.data.len() * 4 + ids.len() * 4);
        bytes.extend(hdr.data.iter().flat_map(|word| word.to_le_bytes()));
        bytes.extend(ids.iter().flat_map(|word| word.to_le_bytes()));
        Ok(([hdr.width, hdr.height], bytes))
    })
}

pub fn encode_png_async(
    frame: &api::OfflineFrame,
    compression: api::PngCompression,
) -> Result<api::PngEncoding> {
    let image = watched(TEMPORAL_TIMEOUT, "temporal readback", || {
        frame.read_pixels(false)
    })
    .map_err(gpu)?;
    api::PngEncoding::from_linear_image(image, compression).map_err(gpu)
}

pub fn encode(frame: &api::OfflineFrame, format: Format) -> Result<Vec<u8>> {
    let image = watched(TEMPORAL_TIMEOUT, "temporal readback", || {
        frame.read_pixels(false)
    })
    .map_err(gpu)?;
    if format == Format::Exr {
        return crate::quality::encode_hdr(image);
    }
    mutracer_native::scene_api::viewer_support::encode_temporal_png(image).map_err(gpu)
}

impl crate::run::Renderer {
    pub fn prepare_oidn3(
        &mut self,
        settings: Settings,
        config: &Config,
        frame: u32,
        time: f64,
    ) -> Result<()> {
        if settings.denoise != Denoise::Oidn3Temporal {
            return Ok(());
        }
        let warmup_frames = config.warmup_count(settings.denoise);
        if self.oidn3.is_none() {
            let options = api::Oidn3TemporalOptions {
                weights: None,
                upscale: if settings.upscale.unwrap_or(1.) > 1. {
                    api::Oidn3Upscale::Size(settings.size)
                } else {
                    api::Oidn3Upscale::Input
                },
            };
            let permit = crate::run::gpu_permit()?;
            self.oidn3 = Some(Oidn3Export {
                _permit: permit,
                sequence: options
                    .begin_with_warmup(&self.render, warmup_frames)
                    .map_err(gpu)?,
                warmup_frames,
                published: false,
            });
        } else if self.oidn3.as_ref().unwrap().warmup_frames != warmup_frames {
            return Err(Error::validation(
                "/output/temporal/warmupFrames",
                "An OIDN 3 sequence is active",
                "Finish the sequence before changing warmupFrames.",
            ));
        } else if self
            .last_time
            .is_some_and(|previous| config.cuts_at(frame, previous, time))
        {
            self.oidn3.as_mut().unwrap().reset().map_err(gpu)?;
        }
        self.last_time = Some(time);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_the_window_that_fits_the_budget() {
        let mut config = Config {
            strength: Some(1.),
            ..Default::default()
        };
        let size = [320, 180];
        let minimum = api::TemporalOptions {
            history_radius: api::HistoryRadius::Fixed(1),
            post_radius: 0,
            stabilize_sparkle: false,
            ..Default::default()
        };
        config.memory_budget = Some(minimum.estimate(size, 1).unwrap().bytes);
        let plan = config.options().estimate(size, 1).unwrap();
        let report = config.report(config.options(), plan);
        assert_eq!(report["reduced"], true);
        assert_eq!(report["requested"]["historyRadius"]["max"], 16);
        assert_eq!(report["selected"]["historyRadius"]["max"], 1);
        assert_eq!(report["requested"]["stabilizationRadius"], 16);
        assert_eq!(report["selected"]["stabilizationRadius"], 0);
        assert_eq!(report["selected"]["postRadius"], 0);
        assert_eq!(report["selected"]["stabilizeSparkle"], false);
    }

    #[test]
    fn automatic_reflections_can_yield_to_the_budget_without_changing_the_request() {
        let size = [320, 180];
        let base = Config::default()
            .request()
            .resolve(false)
            .unwrap()
            .estimate(size, 1)
            .unwrap();
        let config = Config {
            memory_budget: Some(base.bytes),
            ..Default::default()
        };
        for smooth in [true, false] {
            let options = config.request().resolve(smooth).unwrap();
            let plan = options.estimate(size, 1).unwrap();
            let report = config.report(options, plan);
            assert_eq!(report["requested"]["reflectionMotion"], "auto");
            assert_eq!(report["selected"]["reflectionMotion"], false);
            assert_eq!(report["reduced"], smooth);
            assert_eq!(plan.latency(), base.latency());
        }
    }

    #[test]
    fn omitted_reflection_motion_follows_the_scene_unless_overridden() {
        let defaults: Config = serde_json::from_str("{}").unwrap();
        let auto: Config = serde_json::from_str(r#"{"reflectionMotion":"auto"}"#).unwrap();
        assert_eq!(defaults, auto);
        assert_eq!(
            serde_json::to_value(&defaults).unwrap()["reflectionMotion"],
            "auto"
        );
        assert!(defaults.request().resolve(true).unwrap().reflection_motion);
        assert!(!defaults.request().resolve(false).unwrap().reflection_motion);
        let off: Config = serde_json::from_str(r#"{"reflectionMotion":false}"#).unwrap();
        assert!(!off.request().resolve(true).unwrap().reflection_motion);
        let on: Config = serde_json::from_str(r#"{"reflectionMotion":true}"#).unwrap();
        assert!(on.request().resolve(false).unwrap().reflection_motion);
        assert!(serde_json::from_str::<Config>(r#"{"reflectionMotion":"on"}"#).is_err());
        assert!(serde_json::from_str::<Config>(r#"{"reflectionMotion":null}"#).is_err());
    }

    #[test]
    fn strength_selects_windows_and_experiments_may_override_them() {
        let defaults: Config = serde_json::from_str("{}").unwrap();
        assert_eq!(
            defaults.options().estimate([64, 64], 1).unwrap().latency(),
            23
        );
        let strong: Config = serde_json::from_str(r#"{"strength":0}"#).unwrap();
        assert_eq!(strong.options().estimate([64, 64], 1).unwrap().latency(), 7);
        let experiment: Config = serde_json::from_str(
            r#"{"experimentalWindows":{"historyRadius":2,"accumulateGuides":true}}"#,
        )
        .unwrap();
        assert!(experiment.options().accumulate_guides);
        assert_eq!(experiment.options().estimate([64, 64], 1).unwrap().max, 2);
        for key in [
            "historyRadius",
            "postRadius",
            "stabilizationRadius",
            "accumulateGuides",
        ] {
            assert!(serde_json::from_str::<Config>(&format!(r#"{{"{key}":1}}"#)).is_err());
        }
        let invalid: Config = serde_json::from_str(r#"{"strength":2}"#).unwrap();
        assert!(invalid.validate("/t", None, 24).is_err());
    }

    #[test]
    fn oidn3_warmup_reserves_complete_sample_ranges() {
        assert_eq!(reserved_oidn3_offset(20, 8, 4, "/output").unwrap(), 52);
        assert_eq!(reserved_oidn3_offset(20, 8, 1, "/output").unwrap(), 28);
        assert_eq!(reserved_oidn3_offset(20, 0, 4, "/output").unwrap(), 20);
        assert_eq!(
            reserved_oidn3_offset(u32::MAX - 36, 8, 4, "/output").unwrap(),
            u32::MAX - 4
        );
        assert!(reserved_oidn3_offset(u32::MAX - 35, 8, 4, "/output").is_err());
    }

    #[test]
    fn stalled_temporal_operation_exits_with_retryable_gpu_status() {
        const CHILD: &str = "MT_TEST_STALLED_TEMPORAL_OPERATION";
        if std::env::var_os(CHILD).is_some() {
            watched(Duration::from_millis(20), "test temporal operation", || {
                // Finite fallback bounds the parent test if the guard regresses.
                thread::sleep(Duration::from_secs(2));
            });
            return;
        }
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "temporal::tests::stalled_temporal_operation_exits_with_retryable_gpu_status",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .output()
            .unwrap();
        assert_eq!(result.status.code(), Some(5));
        assert!(
            String::from_utf8_lossy(&result.stderr)
                .contains("GPU timeout during test temporal operation")
        );
        assert_eq!(
            watched(Duration::from_secs(1), "healthy operation", || 42),
            42
        );
    }
}
