use crate::{
    error::{Error, Result},
    lifetime,
    render_settings::{self, RenderOptions, SampleSequence},
    run::{Format, Input, Renderer, Settings},
    shot::{self, Denoise, Seed, Tracer},
    warnings::{self, Warning},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    io::{self, BufRead, Read, Write},
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
    time::Instant,
};

const SCENE_ABI: u32 = mutracer_native::layout::version::SCENE as u32;
const MAX_HEADER: usize = 1024 * 1024;
const MAX_PAYLOAD: usize = 512 * 1024 * 1024;

fn invalid(pointer: &str, message: impl Into<String>) -> Error {
    Error::validation(pointer, message, "See the version 1 stdio protocol.")
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum SceneFormat {
    ShotJson,
    DescriptorV9,
    DescriptorDelta,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum AssetFormat {
    Gltf,
    Image,
    Hdr,
    Exr,
}

/// Experimental supplemental sampling of pixels with weak history.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Supplement {
    /// Effective base-count frames each pixel should reach.
    goal: f32,
    /// Extra samples of one pixel at most.
    cap: u32,
    mode: SupplementMode,
    /// Dispatch over a compact pixel list instead of image-sized passes.
    #[serde(default)]
    compact: bool,
    /// Select by the mean support within this many pixels.
    #[serde(default)]
    radius: u32,
    /// Fraction of the previous frame's extra samples that a surface keeps.
    #[serde(default)]
    hold: f32,
    /// Estimate the past half on every second pixel in each direction.
    #[serde(default)]
    sparse: bool,
}
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum SupplementMode {
    /// Select from the frame's past half-window after it is pushed.
    Past,
    /// Use the payload's per-pixel extra samples, center only.
    Center,
    /// Render the payload's extra samples as ordinary history (control).
    History,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Overrides {
    fps: Option<u32>,
    size: Option<[u32; 2]>,
    region: Option<[u32; 4]>,
    spp: Option<u32>,
    upscale: Option<f32>,
    denoise: Option<Denoise>,
    temporal: Option<crate::temporal::Config>,
    seed: Option<Seed>,
    seed_value: Option<u32>,
    sample_sequence_offset: Option<u32>,
    sample_sequence: Option<SampleSequence>,
    experimental_sequence_stride: Option<u32>,
    #[serde(default)]
    experimental_capture: bool,
    #[serde(default)]
    experimental_scan: bool,
    #[serde(default)]
    experimental_planar: bool,
    #[serde(default)]
    experimental_geometry: bool,
    experimental_supplement: Option<Supplement>,
    render: Option<RenderOptions>,
    display: Option<shot::Display>,
    format: Option<Format>,
    png_compression: Option<mutracer_native::api::PngCompression>,
    tracer: Option<Tracer>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    path: String,
    value: Value,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Camera {
        id: u32,
        bytes: u32,
    },
    Capture {
        id: u32,
        #[serde(default)]
        scan: bool,
    },
    Flush {
        id: u32,
    },
    Cut {
        id: u32,
    },
    Hello {
        id: u32,
        protocol: u32,
    },
    Scene {
        id: u32,
        format: SceneFormat,
        bytes: u32,
        #[serde(rename = "baseDir")]
        base_dir: Option<PathBuf>,
        #[serde(default, rename = "skipSceneHash")]
        skip_scene_hash: bool,
    },
    Asset {
        id: u32,
        name: String,
        format: AssetFormat,
        path: Option<PathBuf>,
        bytes: Option<u32>,
    },
    Decode {
        id: u32,
        format: AssetFormat,
        bytes: u32,
    },
    Edit {
        id: u32,
        changes: Vec<Edit>,
    },
    Render {
        id: u32,
        frame: u32,
        t: Option<f64>,
        settings: Option<Value>,
        bytes: Option<u32>,
    },
    Check {
        id: u32,
        frame: u32,
        t: Option<f64>,
        settings: Option<Value>,
        bytes: Option<u32>,
    },
}

mod packet;
mod scene;
use packet::*;

enum Scene {
    Shot { input: Box<Input>, raw: Value },
    Descriptor(mutracer_native::scene_api::descriptor_transport::ValidatedDescriptor),
}

#[derive(Default)]
struct Session {
    hello: bool,
    png: png_queue::PngQueue,
    temporal: Option<Stream>,
    capture_ready: bool,
    scan_ready: bool,
    fallback_reported: bool,
    scene: Option<Scene>,
    renderer: Option<(Settings, Renderer)>,
    /// Replaces the descriptor's camera record until the next scene.
    camera: Option<mutracer_native::api::Camera>,
    registered: BTreeMap<String, PathBuf>,
    directory: Option<tempfile::TempDir>,
}

struct Stream {
    filter: mutracer_native::api::TemporalSequence,
    config: crate::temporal::Config,
    png_compression: Option<mutracer_native::api::PngCompression>,
    region: Option<mutracer_native::api::RenderRegion>,
    settings: Settings,
    last: u32,
    last_time: f64,
    flushing: bool,
    planar: bool,
    sample_tiles: bool,
    supplement: Option<Supplement>,
    supplement_render: Option<mutracer_native::api::Render>,
}
mod frames;
mod png_queue;
use frames::temporal_reply;

/// Selects, traces and attaches the supplemental samples of the frame just pushed.
fn supplement_frame(
    stream: &mut Stream,
    renderer: &crate::run::Renderer,
    settings: Settings,
    frame: u32,
    need_map: Option<&[u8]>,
    supplement: Supplement,
    base_max: u32,
) -> Result<Value> {
    let started = Instant::now();
    let (mut pixels, past_frames) = match need_map {
        Some(map) => {
            let width = settings.size[0] as usize;
            let pixels = map
                .iter()
                .enumerate()
                .filter(|&(_, &n)| n > 0)
                .map(|(i, &n)| (i % width) as u32 | ((i / width) as u32) << 12 | u32::from(n) << 24)
                .collect();
            (pixels, None)
        }
        None => {
            let need = crate::temporal::watched_gpu("supplement estimate", || {
                stream.filter.experimental_supplement_need()
            })?;
            (need.pixels, Some(need.past_frames))
        }
    };
    let need_ms = started.elapsed().as_secs_f64() * 1000.;
    let listed = Instant::now();
    // The GPU appends in arbitrary order. Sorting keeps the trace deterministic.
    pixels.sort_unstable_by_key(|packed| (std::cmp::Reverse(packed >> 24), packed & 0xff_ffff));
    let samples: u64 = pixels.iter().map(|p| u64::from(p >> 24)).sum();
    let mut targets = Vec::new();
    if !pixels.is_empty() {
        let width = settings.size[0] as usize;
        targets = vec![0; width * settings.size[1] as usize];
        for p in &pixels {
            targets[((p >> 12) & 4095) as usize * width + (p & 4095) as usize] = p >> 24;
        }
    }
    let list_ms = listed.elapsed().as_secs_f64() * 1000.;
    let traced = Instant::now();
    if !pixels.is_empty() {
        if stream.supplement_render.is_none() {
            let reflections = stream.filter.options().reflection_motion;
            stream.supplement_render = Some(renderer.supplement_render(settings, reflections)?);
        }
        let render = stream.supplement_render.as_ref().unwrap();
        renderer.converge_supplement(
            render,
            settings,
            frame,
            base_max,
            targets,
            supplement.compact,
            stream.filter.experimental_sampling(),
        )?;
    }
    let trace_ms = traced.elapsed().as_secs_f64() * 1000.;
    let gathered = Instant::now();
    if let Some(render) = stream.supplement_render.as_ref().filter(|_| !pixels.is_empty()) {
        crate::temporal::watched_gpu("supplement gather", || {
            stream.filter.experimental_supplement_attach(&pixels, render)
        })?;
    }
    let gather_ms = gathered.elapsed().as_secs_f64() * 1000.;
    Ok(json!({"pixels":pixels.len(),"samples":samples,"pastFrames":past_frames,
        "needMs":need_ms,"listMs":list_ms,"traceMs":trace_ms,"gatherMs":gather_ms,
        "maxSamples":pixels.first().map_or(0, |p| p >> 24),"mode":format!("{:?}", supplement.mode)}))
}

fn editable(pointer: &str) -> bool {
    let parts: Vec<_> = pointer.split('/').collect();
    match parts.as_slice() {
        ["", "output", "display", field] => shot::Display::editable(field),
        ["", "camera", "fov" | "target" | "position" | "fStop" | "focusDistance" | "sensorHeight"]
        | ["", "camera", "orbit", "azimuth" | "elevation" | "distance"]
        | ["", "environment", "color" | "intensity" | "rotation"] => true,
        ["", "objects", n, "position" | "rotation" | "scale"]
        | ["", "objects", n, "animation", "time"]
        | ["", "objects", n, "material", "inputs", _]
        | ["", "lights", n, "position" | "target" | "color" | "intensity" | "size" | "radius" | "length" | "angle"] => {
            n.parse::<usize>().is_ok()
        }
        ["", "objects", n, "material", key] => {
            n.parse::<usize>().is_ok() && crate::material::editable(key)
        }
        _ => false,
    }
}

fn edits(raw: &Value, changes: Vec<Edit>) -> Result<(Value, shot::Shot)> {
    let mut candidate = raw.clone();
    for change in changes {
        if !editable(&change.path) {
            return Err(invalid(
                &change.path,
                "Path must identify an animatable channel",
            ));
        }
        let channel = candidate
            .pointer_mut(&change.path)
            .ok_or_else(|| invalid(&change.path, "Path must identify an existing channel"))?;
        *channel = change.value;
    }
    let shot = shot::parse(&serde_json::to_vec(&candidate).expect("serializable shot"))?;
    Ok((candidate, shot))
}

impl Session {
    fn handle(
        &mut self,
        request: Request,
        payload: Vec<u8>,
        writer: &mut impl Write,
    ) -> Result<()> {
        if !self.hello && !matches!(request, Request::Hello { .. }) {
            return Err(invalid("/type", "Send hello first"));
        }
        let check_only = matches!(request, Request::Check { .. });
        if !matches!(request, Request::Capture { .. }) {
            self.capture_ready = false;
        }
        match request {
            Request::Capture { id, scan } => {
                if !self.capture_ready || (scan && !self.scan_ready) {
                    return Err(invalid(
                        "/type",
                        "Render an experimental capture frame first",
                    ));
                }
                self.capture_ready = false;
                let renderer = &self.renderer.as_ref().unwrap().1;
                let (size, bytes) = crate::temporal::capture_inputs(&renderer.render, scan)?;
                if bytes.len() > MAX_PAYLOAD {
                    return Err(Error::budget("Capture exceeds the stdio payload limit"));
                }
                reply(
                    writer,
                    json!({"type":"capture","id":id,"size":size,"bytes":bytes.len()}),
                    Some(&bytes),
                )
            }
            Request::Cut { id } => {
                if let Some(sequence) = self.renderer.as_mut().and_then(|(_, r)| r.oidn3.as_mut()) {
                    sequence.reset().map_err(crate::temporal::gpu)?;
                    return reply(writer, json!({"type":"ok","id":id}), None);
                }
                let stream = self
                    .temporal
                    .as_mut()
                    .ok_or_else(|| invalid("/type", "Start a temporal render before cutting"))?;
                if stream.flushing {
                    return Err(invalid("/type", "Finish flushing the current stream"));
                }
                stream.filter.reset();
                reply(writer, json!({"type":"ok","id":id}), None)
            }
            Request::Camera { id, bytes } => {
                if !matches!(self.scene, Some(Scene::Descriptor(_))) {
                    return Err(invalid("/type", "Send a descriptor scene before its camera"));
                }
                let camera = (bytes as usize == payload.len())
                    .then(|| mutracer_native::api::Camera::from_bytes(&payload))
                    .flatten()
                    .ok_or_else(|| invalid("/bytes", "Expected a 128-byte camera record"))?;
                self.camera = Some(camera);
                reply(writer, json!({"type":"ok","id":id}), None)
            }
            Request::Flush { id } => {
                if let Some(stream) = self.temporal.as_mut() { stream.flushing = true; }
                if !self.png.is_empty() {
                    let latency = self.temporal.as_ref().map_or(0, |s| s.filter.latency());
                    return self.png.respond(writer, png_queue::batch(id, latency), true);
                }
                if let Some((_, renderer)) = self.renderer.as_mut() {
                    renderer.oidn3 = None;
                    renderer.last_time = None;
                }
                let Some(stream) = self.temporal.as_mut() else {
                    return temporal_reply(writer, id, None, Format::Png, true, 0, None, None, None);
                };
                stream.flushing = true;
                let latency = stream.filter.latency();
                let frame = crate::temporal::flush(&mut stream.filter)?;
                let done = frame.is_none();
                let format = stream.settings.format;
                if let (Some(compression), Some(frame)) = (stream.png_compression, frame.as_ref()) {
                    let job = crate::temporal::encode_png_async(frame, compression)?;
                    self.png.enqueue(job, json!({"frame":frame.index,"actualExposure":frame.actual_exposure}));
                    return self.png.respond(writer, png_queue::batch(id, latency), false);
                }
                if done {
                    self.temporal = None;
                }
                temporal_reply(writer, id, frame, format, done, latency, None, None, None)
            }
            Request::Hello { id, protocol } => {
                if protocol != 1 || self.hello {
                    return Err(invalid(
                        "/protocol",
                        "Expected one hello request using protocol 1",
                    ));
                }
                self.hello = true;
                reply(
                    writer,
                    json!({"type":"ok","id":id,"protocol":1,"shotVersion":1,"descriptorVersions":[SCENE_ABI],
                    "capabilities":["shot-json","descriptor-v9","asset-path","asset-bytes","shot-edit","png","oidn","image-decode","exr","render-settings","display-settings","frame-sample-sequence","check-settings","settings-fps","oidn-clean-aux-large","structured-warnings","temporal-offline","oidn3-temporal","descriptor-camera","optional-scene-hash","descriptor-delta","async-png","experimental-capture","capture-region","experimental-sample-tiles","experimental-artifact-scan"],
                    "maxHeaderBytes":MAX_HEADER,"maxPayloadBytes":MAX_PAYLOAD,"build":env!("MUTRACER_CLI_BUILD_ID")}),
                    None,
                )
            }
            Request::Scene { id, format, bytes, base_dir, skip_scene_hash } =>
                self.set_scene(id, format, bytes, base_dir, skip_scene_hash, payload, writer),
            Request::Asset {
                id,
                name,
                format,
                path,
                bytes,
            } => {
                if name.is_empty() || name.len() > 128 || name.chars().any(|c| c.is_control()) {
                    return Err(invalid(
                        "/name",
                        "Expected a nonempty asset name of at most 128 bytes",
                    ));
                }
                let registered = match (path, bytes) {
                    (Some(path), None) => {
                        let path = path
                            .canonicalize()
                            .map_err(|e| Error::asset("/path", e.to_string()))?;
                        if !path.is_file() {
                            return Err(Error::asset("/path", "Expected a regular file"));
                        }
                        path
                    }
                    (None, Some(n)) if n > 0 && n as usize == payload.len() => {
                        if self.directory.is_none() {
                            self.directory = Some(
                                tempfile::tempdir()
                                    .map_err(|e| Error::asset("/bytes", e.to_string()))?,
                            );
                        }
                        let suffix = match format {
                            AssetFormat::Gltf if payload.starts_with(b"glTF") => ".glb",
                            AssetFormat::Gltf => ".gltf",
                            AssetFormat::Hdr => ".hdr",
                            AssetFormat::Exr => ".exr",
                            _ => ".image",
                        };
                        let mut file = tempfile::Builder::new()
                            .suffix(suffix)
                            .tempfile_in(self.directory.as_ref().unwrap().path())
                            .map_err(|e| Error::asset("/bytes", e.to_string()))?;
                        file.write_all(&payload)
                            .map_err(|e| Error::asset("/bytes", e.to_string()))?;
                        file.keep()
                            .map_err(|e| Error::asset("/bytes", e.to_string()))?
                            .1
                    }
                    _ => {
                        return Err(invalid(
                            "/path",
                            "Specify exactly one local path or a nonempty payload",
                        ));
                    }
                };
                self.registered.insert(name, registered);
                reply(writer, json!({"type":"ok","id":id}), None)
            }
            Request::Decode { id, format, bytes } => {
                let hdr = matches!(format, AssetFormat::Hdr | AssetFormat::Exr);
                if !matches!(
                    format,
                    AssetFormat::Image | AssetFormat::Hdr | AssetFormat::Exr
                ) || bytes == 0
                {
                    return Err(invalid("/format", "Decode requires image or HDR bytes"));
                }
                let image = crate::assets::decode_image_bytes(&payload, hdr)?;
                let w = image.width();
                let h = image.height();
                let pixels: Vec<u8> = if hdr {
                    image
                        .into_rgba32f()
                        .into_raw()
                        .into_iter()
                        .flat_map(f32::to_le_bytes)
                        .collect()
                } else {
                    image.into_rgba8().into_raw()
                };
                if pixels.len() > MAX_PAYLOAD {
                    return Err(Error::budget("Decoded image exceeds stream payload limit"));
                }
                reply(
                    writer,
                    json!({"type":"ok","id":id,"width":w,"height":h,"bytes":pixels.len()}),
                    Some(&pixels),
                )
            }
            Request::Edit { id, changes } => {
                let Some(Scene::Shot { input, raw }) = self.scene.as_mut() else {
                    return Err(invalid("/type", "Edits require a shot JSON scene"));
                };
                let (candidate, shot) = edits(raw, changes)?;
                *raw = candidate;
                input.shot = shot;
                reply(writer, json!({"type":"ok","id":id}), None)
            }
            Request::Render {
                id,
                frame,
                t,
                settings,
                bytes,
            }
            | Request::Check {
                id,
                frame,
                t,
                settings,
                bytes,
            } => {
                let tick = Instant::now();
                let scene = self
                    .scene
                    .as_mut()
                    .ok_or_else(|| invalid("/type", "Submit a scene before rendering"))?;
                let explicit_settings = settings.is_some();
                let overrides: Overrides = match settings {
                    Some(settings) => {
                        shot::reject_null(&settings, "/settings")?;
                        serde_path_to_error::deserialize(settings)
                            .map_err(|e| shot::decode_error("/settings", e))?
                    }
                    None => Overrides::default(),
                };
                let defaults = if let Scene::Shot { input, .. } = scene {
                    Some(&input.shot.output)
                } else {
                    None
                };
                if defaults.is_none() && (!explicit_settings || t.is_none()) {
                    return Err(invalid(
                        "/settings",
                        "Descriptor input requires explicit time and settings",
                    ));
                }
                let fps = overrides.fps.unwrap_or_else(|| defaults.map_or(24, |out| out.fps));
                let t = t.unwrap_or(f64::from(frame) / f64::from(fps));
                if !t.is_finite() || t < 0. || defaults.is_some_and(|out| t > out.duration) {
                    return Err(invalid("/t", "Time is outside the shot"));
                }
                let denoise = overrides.denoise.or_else(|| defaults.map(|o| o.denoise)).unwrap_or_default();
                let settings = Settings {
                    size: overrides
                        .size
                        .unwrap_or_else(|| defaults.map_or([1280, 720], |o| o.size)),
                    spp: overrides
                        .spp
                        .unwrap_or_else(|| defaults.map_or(32, |o| o.spp)),
                    upscale: overrides.upscale.or_else(|| defaults.and_then(|o| o.upscale)),
                    denoise,
                    seed: overrides
                        .seed
                        .unwrap_or_else(|| defaults.map_or(Seed::Fixed, |o| o.seed)),
                    seed_value: overrides
                        .seed_value
                        .unwrap_or_else(|| defaults.map_or(12345, |o| o.seed_value)),
                    sample_sequence_offset: overrides
                        .sample_sequence_offset
                        .unwrap_or_else(|| defaults.map_or(0, |o| o.sample_sequence_offset)),
                    sample_sequence: SampleSequence::resolve(
                        overrides.sample_sequence.or_else(|| defaults.and_then(|o| o.sample_sequence)),
                        denoise,
                    ),
                    sequence_stride: overrides.experimental_sequence_stride,
                    render: overrides.render.unwrap_or_else(|| {
                        defaults.map_or_else(RenderOptions::default, |o| o.render)
                    }),
                    format: overrides.format.unwrap_or(Format::Png),
                    aovs: false,
                    tracer: overrides
                        .tracer
                        .unwrap_or_else(|| defaults.map_or(Tracer::Hardware, |o| o.tracer)),
                    fps,
                    stride: 1,
                    gpu: None,
                };
                if settings.sequence_stride.is_some_and(|stride| {
                    stride < settings.spp || settings.sample_sequence != SampleSequence::Frame
                }) {
                    return Err(invalid(
                        "/settings/experimentalSequenceStride",
                        "Use frame sampling and a stride at least as large as spp",
                    ));
                }
                settings.validate(defaults.map_or(1., |o| o.duration), "/settings")?;
                let config = overrides
                    .temporal
                    .or_else(|| defaults.map(|o| o.temporal.clone()))
                    .unwrap_or_default();
                config.validate("/settings/temporal", defaults.map(|o| o.duration), fps)?;
                config.check_offset(settings, frame, "/settings")?;
                if overrides.region.is_none() {
                    config.check_budget(settings, 0, "/settings/temporal")?;
                }
                if overrides.experimental_planar
                    && (settings.denoise != Denoise::Temporal || !config.explicit_reflections())
                {
                    return Err(invalid(
                        "/settings/experimentalPlanar",
                        "Planar reflections require temporal reflection motion",
                    ));
                }
                let supplement = overrides.experimental_supplement;
                let region = overrides.region.map(|[x, y, width, height]| {
                    mutracer_native::api::RenderRegion {
                        x,
                        y,
                        width,
                        height,
                    }
                });
                if let Some(region) = region {
                    let [width, height] = settings.size;
                    if !overrides.experimental_capture
                        || bytes.is_some()
                        || supplement.is_some()
                        || overrides.experimental_geometry
                    {
                        return Err(invalid(
                            "/settings/region",
                            "A region requires capture without adaptive or supplemental sampling",
                        ));
                    }
                    settings
                        .render
                        .apply(mutracer_native::api::RenderSettings {
                            size: mutracer_native::api::RenderSize::Fixed { width, height },
                            region: Some(region),
                            ..Default::default()
                        })
                        .validate()
                        .map_err(|e| invalid("/settings/region", &e.message))?;
                }
                // Geometry-planned base tiles may precede past-half selection.
                let tiled_base =
                    bytes.is_some() && supplement.is_none_or(|s| s.mode == SupplementMode::Past);
                let base_max = if tiled_base {
                    settings.spp.max(8)
                } else {
                    settings.spp
                };
                if let Some(s) = supplement {
                    if !overrides.experimental_capture
                        || overrides.experimental_geometry
                        || settings.denoise != Denoise::Temporal
                        || settings.tracer != Tracer::Hardware
                        || config.options().accumulate_guides
                        || !(s.goal.is_finite() && s.goal >= 1.)
                        || !(1..=64).contains(&s.cap)
                        || !(0. ..1.).contains(&s.hold)
                        || settings.sequence_stride.unwrap_or(settings.spp) < base_max + s.cap
                        || !check_only && s.mode != SupplementMode::Past && bytes.is_none()
                    {
                        return Err(invalid(
                            "/settings/experimentalSupplement",
                            "Supplemental samples need hardware temporal capture, current-frame guides, a hold in [0, 1), a stride covering the base samples plus cap and a need map unless selecting from the past",
                        ));
                    }
                }
                let need_map = if !check_only && supplement.is_some_and(|s| s.mode != SupplementMode::Past) {
                    let cap = supplement.unwrap().cap;
                    if payload.len() != (settings.size[0] * settings.size[1]) as usize
                        || payload.iter().any(|&n| u32::from(n) > cap)
                    {
                        return Err(invalid(
                            "/bytes",
                            "Supplement maps hold one byte of at most cap samples per pixel",
                        ));
                    }
                    Some(payload.clone())
                } else {
                    None
                };
                let sample_tiles =
                    tiled_base || supplement.is_some_and(|s| s.mode == SupplementMode::History);
                if tiled_base
                    && (check_only
                        || !overrides.experimental_capture
                        || overrides.experimental_geometry
                        || settings.denoise != Denoise::Temporal
                        || settings.tracer != Tracer::Hardware
                        || config.options().accumulate_guides
                        || settings.sequence_stride.unwrap_or(settings.spp) < settings.spp.max(8))
                {
                    return Err(invalid(
                        "/bytes",
                        "Sample tiles require experimental offline capture, current-frame guides and a stride covering every tile sample",
                    ));
                }
                let tiles = if tiled_base {
                    let [columns, rows] = settings.size.map(|n| n.div_ceil(4));
                    if payload.len() != (columns * rows) as usize * 4 {
                        return Err(invalid(
                            "/bytes",
                            "Sample tile grid does not match the image size",
                        ));
                    }
                    let tiles = payload
                        .chunks_exact(4)
                        .map(|word| u32::from_le_bytes(word.try_into().unwrap()))
                        .collect::<Vec<_>>();
                    if tiles
                        .iter()
                        .any(|n| !(settings.spp..=settings.spp.max(8)).contains(n))
                    {
                        return Err(invalid(
                            "/bytes",
                            "Sample tile counts must be between base spp and max(base spp, 8)",
                        ));
                    }
                    Some(tiles)
                } else {
                    None
                };
                if overrides.experimental_geometry {
                    if self.temporal.is_some()
                        || settings.denoise != Denoise::Temporal
                        || settings.tracer != Tracer::Hardware
                    {
                        return Err(invalid(
                            "/settings/experimentalGeometry",
                            "Trace hardware geometry before opening an offline stream",
                        ));
                    }
                    let bytes_per_pixel = if config.explicit_reflections() { 112 } else { 80 };
                    if settings.size[0] as usize * settings.size[1] as usize * bytes_per_pixel
                        > MAX_PAYLOAD
                    {
                        return Err(Error::budget("Geometry exceeds the stdio payload limit"));
                    }
                }
                if !check_only
                    && self.temporal.as_ref().is_some_and(|s| {
                        s.flushing
                            || s.settings != settings
                            || s.config != config
                            || s.png_compression != overrides.png_compression
                            || s.region != region
                            || s.planar != overrides.experimental_planar
                            || s.sample_tiles != sample_tiles
                            || s.supplement != supplement
                            || s.last.checked_add(1) != Some(frame)
                    })
                {
                    return Err(invalid(
                        "/frame",
                        "Submit consecutive frames with the same settings or finish flushing first",
                    ));
                }
                let display = overrides
                    .display
                    .map(|display| {
                        display.check(
                            defaults.map_or(f64::MAX, |o| o.duration),
                            "/settings/display",
                        )?;
                        Ok(display.at(t))
                    })
                    .transpose()?;
                let graph_targets = match scene {
                    Scene::Shot { input, .. } => input.prepared.material_graph_targets(&input.shot),
                    Scene::Descriptor(bytes) => warnings::descriptor_material_graph_targets(bytes),
                };
                let mut seen_warnings = HashSet::new();
                let mut request_warnings = Vec::new();
                if warnings::caustics_enabled(settings.render) {
                    for warning in warnings::predicted_caustic_graph_warnings(&graph_targets) {
                        if seen_warnings.insert(warning.clone()) {
                            reply_warning(writer, id, frame, settings.spp, &warning)?;
                            request_warnings.push(warning);
                        }
                    }
                }
                if let Some(warning) =
                    crate::temporal::fallback(settings.denoise, "/settings/denoise")
                {
                    if !self.fallback_reported {
                        reply_warning(writer, id, frame, settings.spp, &warning)?;
                        self.fallback_reported = true;
                    }
                    request_warnings.push(warning);
                }
                if overrides.png_compression.is_some() && settings.format != Format::Png {
                    return Err(invalid("/settings/pngCompression", "Asynchronous PNG requires PNG output"));
                }
                if check_only {
                    if let Some(warning) = warnings::preview_risk(settings, "/settings") {
                        reply_warning(writer, id, frame, settings.spp, &warning)?;
                        request_warnings.push(warning);
                    }
                    let mut estimate = json!({});
                    if settings.denoise == Denoise::Temporal {
                        config.estimate(settings, 0, &mut estimate);
                    }
                    let weights =
                        render_settings::denoiser_identity(settings.denoise, "/settings/denoise")?;
                    return reply(
                        writer,
                        json!({"type":"ok","id":id,"estimate":estimate,"directLightCandidates":settings.render.direct_light_candidates(),"denoiserWeights":weights,"warmupFrames":config.warmup_count(settings.denoise),"warnings":request_warnings}),
                        None,
                    );
                }
                if !self.png.is_empty() && overrides.png_compression.is_none() {
                    return Err(invalid("/settings/pngCompression", "Flush pending PNG frames first"));
                }
                let device = crate::report::served(&mut self.renderer, settings)?;
                let renderer = &mut self.renderer.as_mut().unwrap().1;
                let mut options = renderer.render.settings().map_err(crate::temporal::gpu)?;
                let mask = crate::quality::aov_mask(
                    &settings,
                    overrides.experimental_capture,
                    overrides.experimental_scan,
                );
                let capture = self.temporal.as_ref().map_or_else(
                    || overrides.experimental_geometry && config.explicit_reflections(),
                    |stream| stream.filter.options().reflection_motion,
                );
                let changed = options.aovs != mask || options.region != region;
                if changed || options.capture_reflections != capture {
                    options.capture_reflections = capture;
                    options.aovs = mask;
                    options.region = region;
                    renderer.render.set_settings(options).map_err(crate::temporal::gpu)?;
                }
                reply(
                    writer,
                    json!({"type":"progress","id":id,"frame":frame,"samples":0,"targetSamples":settings.spp,"device":device}),
                    None,
                )?;
                let prepare_started = Instant::now();
                match scene {
                    Scene::Shot { input, .. } => {
                        renderer.prepare_shot(input, settings, t, display)?
                    }
                    Scene::Descriptor(bytes) => {
                        renderer.camera = None;
                        bytes.publish(&renderer.engine).map_err(crate::temporal::gpu)?;
                        renderer
                            .engine
                            .set_camera(self.camera)
                            .map_err(|e| Error::gpu(e.to_string()))?;
                        renderer
                            .engine
                            .display()
                            .set_settings(display.unwrap_or_default())
                            .map_err(|e| Error::gpu(e.to_string()))?;
                        renderer
                            .engine
                            .update()
                            .map_err(|e| Error::gpu(e.to_string()))?;
                    }
                };
                if overrides.experimental_geometry {
                    let geometry = crate::temporal::geometry(&renderer.render)?;
                    let mut payload = geometry.records;
                    let record_bytes = payload.len();
                    payload.extend(geometry.material.iter().flat_map(|word| word.to_le_bytes()));
                    return reply(
                        writer,
                        json!({"type":"geometry","id":id,"size":geometry.size,
                        "records":record_bytes,"eye":geometry.eye,"direction":geometry.direction,
                        "focalLength":geometry.focal_length,"apertureRadius":geometry.aperture_radius,
                        "sceneKey":geometry.scene_key.to_string(),"bytes":payload.len()}),
                        Some(&payload),
                    );
                }
                let prepare_ms = prepare_started.elapsed().as_secs_f64() * 1000.;
                let mut supplement_report = None;
                let mut plan = None;
                let mut ready = None;
                let image = if settings.denoise == Denoise::Temporal {
                    let base_started = Instant::now();
                    if self.temporal.is_none() {
                        let mut filter = config.start(renderer, overrides.experimental_planar)?;
                        if let Some(s) = supplement.filter(|s| s.mode != SupplementMode::History) {
                            filter
                                .experimental_supplement(s.goal, s.cap, s.radius)
                                .map_err(crate::temporal::gpu)?;
                            filter
                                .experimental_supplement_hold(s.hold)
                                .map_err(crate::temporal::gpu)?;
                            filter.experimental_supplement_sparse(s.sparse);
                        }
                        self.temporal = Some(Stream {
                            filter: filter.begin_at(&renderer.render, frame).map_err(crate::temporal::gpu)?,
                            config: config.clone(),
                            png_compression: overrides.png_compression,
                            region,
                            settings,
                            last: frame,
                            last_time: f64::NEG_INFINITY,
                            flushing: false,
                            planar: overrides.experimental_planar,
                            sample_tiles,
                            supplement,
                            supplement_render: None,
                        });
                    }
                    let stream = self.temporal.as_mut().unwrap();
                    match (supplement, &need_map) {
                        (Some(s), Some(map)) if s.mode == SupplementMode::History => {
                            let counts = map.iter().map(|&n| settings.spp + u32::from(n)).collect();
                            renderer.converge_pixels(settings, frame, counts, stream.filter.experimental_sampling())?;
                        }
                        _ => renderer.converge_with_tiles(settings, frame, tiles)?,
                    }
                    if config.cuts_at(frame, stream.last_time, t) {
                        stream.filter.reset();
                    }
                    let base_ms = base_started.elapsed().as_secs_f64() * 1000.;
                    let push_started = Instant::now();
                    let first = stream.filter.plan().is_none();
                    ready = crate::temporal::push(&mut stream.filter)?;
                    if first {
                        plan = Some(config.device_plan(&stream.filter, &renderer.render));
                    }
                    let push_ms = push_started.elapsed().as_secs_f64() * 1000.;
                    if supplement.is_some() {
                        supplement_report =
                            Some(json!({"baseMs":base_ms,"pushMs":push_ms,"prepareMs":prepare_ms}));
                    }
                    if let Some(s) = supplement.filter(|s| s.mode != SupplementMode::History) {
                        let mut report = supplement_frame(
                            stream,
                            renderer,
                            settings,
                            frame,
                            need_map.as_deref(),
                            s,
                            base_max,
                        )?;
                        report["baseMs"] = json!(base_ms);
                        report["pushMs"] = json!(push_ms);
                        report["prepareMs"] = json!(prepare_ms);
                        supplement_report = Some(report);
                    }
                    stream.last = frame;
                    stream.last_time = t;
                    None
                } else {
                    renderer.prepare_oidn3(settings, &config, frame, t)?;
                    Some(renderer.timed_capture(settings, frame, prepare_ms, overrides.png_compression)?)
                };
                if let Some(traversal) =
                    crate::report::traversal(device.is_some(), &renderer.render, &settings)
                {
                    let header =
                        json!({"type":"progress","id":id,"frame":frame,"traversal":traversal});
                    reply(writer, header, None)?;
                }
                self.capture_ready = overrides.experimental_capture;
                self.scan_ready = overrides.experimental_scan;
                let render_warnings = renderer.graph_warnings(&graph_targets);
                for warning in render_warnings {
                    if seen_warnings.insert(warning.clone()) {
                        reply_warning(writer, id, frame, settings.spp, &warning)?;
                        request_warnings.push(warning);
                    }
                }
                let Some(capture) = image else {
                    let stream = self.temporal.as_mut().unwrap();
                    if let Some(compression) = overrides.png_compression {
                        if let Some(frame) = ready {
                            let job = crate::temporal::encode_png_async(&frame, compression)?;
                            self.png.enqueue(job, json!({"frame":frame.index,"actualExposure":frame.actual_exposure}));
                        }
                        let mut header = png_queue::batch(id, stream.filter.latency());
                        if let Some(plan) = plan { header["plan"] = plan; }
                        if let Some(supplement) = supplement_report { header["supplement"] = supplement; }
                        if overrides.experimental_capture { header["elapsedMs"] = json!(tick.elapsed().as_secs_f64()*1000.); }
                        return self.png.respond(writer, header, false);
                    }
                    return temporal_reply(
                        writer,
                        id,
                        ready,
                        settings.format,
                        false,
                        stream.filter.latency(),
                        overrides
                            .experimental_capture
                            .then(|| tick.elapsed().as_secs_f64() * 1000.),
                        supplement_report,
                        plan,
                    );
                };
                let (image, timing) = match capture {
                    crate::frame_timing::Capture::Ready(image, timing) => (image, timing),
                    crate::frame_timing::Capture::Encoding(job, timing) => {
                        self.png.enqueue(job, json!({"frame":frame,"timing":timing}));
                        return self.png.respond(writer, png_queue::batch(id, 0), false);
                    }
                };
                let [width, height] = region.map_or(settings.size, |r| [r.width, r.height]);
                reply(
                    writer,
                    json!({"type":"frame","id":id,"frame":frame,"format":settings.format,
                    "width":width,"height":height,"bytes":image.len(),
                    "elapsedMs":tick.elapsed().as_secs_f64()*1000.,"timing":timing}),
                    Some(&image),
                )
            }
        }
    }
}

fn run(mut next: impl FnMut() -> Result<Option<Packet>>, writer: &mut impl Write) -> Result<()> {
    let mut session = Session::default();
    while let Some(Packet { header, bytes }) = next()? {
        let id = header
            .get("id")
            .and_then(Value::as_u64)
            .and_then(|x| u32::try_from(x).ok())
            .ok_or_else(|| invalid("/id", "Expected a u32 request id"))?;
        let result = serde_json::from_value(header)
            .map_err(|e| invalid("", e.to_string()))
            .and_then(|request| session.handle(request, bytes, writer));
        if let Err(error) = result {
            let mut header = serde_json::to_value(&error).expect("serializable error");
            header["type"] = json!("error");
            header["id"] = json!(id);
            reply(writer, header, None)?;
            if error.code == 5 {
                return Err(error);
            }
        }
    }
    Ok(())
}

pub fn serve() -> Result<()> {
    // Clients keep stdin open until the final render reply. Read ahead so
    // EOF stops a render even while the main thread is in the GPU.
    let (send, receive) = mpsc::sync_channel(0);
    thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut last_was_render = false;
        loop {
            match read_packet(&mut stdin) {
                Ok(None) if last_was_render => lifetime::parent_closed(),
                Ok(None) => break,
                Ok(Some(packet)) => {
                    last_was_render = packet.header["type"] == "render";
                    if send.send(Ok(Some(packet))).is_err() {
                        break;
                    }
                }
                Err(error) => {
                    let _ = send.send(Err(error));
                    break;
                }
            }
        }
    });
    run(|| receive.recv().unwrap_or(Ok(None)), &mut io::stdout())
}

#[cfg(test)]
mod tests;
