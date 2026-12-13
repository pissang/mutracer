use crate::{
    assets::{self, Assets},
    encode::{self, Rate},
    error::{Error, Result},
    lifetime, progress, quality,
    render_settings::{self, RenderOptions, SampleSequence},
    scene::{MaterialGraphTarget, Prepared},
    shot::{self, Denoise, Seed, Shot, Tracer},
    warnings::{self, Warning},
};
use clap::{Args, ValueEnum};
use mutracer_native::api;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::HashSet,
    ffi::OsString,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, ValueEnum, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Png,
    Exr,
}

impl Format {
    fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Exr => "exr",
        }
    }
}

#[derive(Args, Debug)]
pub struct Overrides {
    #[arg(long, value_name = "WxH", value_parser = parse_size)]
    /// Frame size, 1–8192 per edge and at most 16,777,216 pixels. MP4 needs even edges. Defaults to shot size or 384x216 for preview.
    pub size: Option<[u32; 2]>,
    #[arg(long)]
    /// Samples per pixel, 1–16,384 within the shot's sample sequence range. Defaults to shot spp or 8 for preview.
    pub spp: Option<u32>,
    #[arg(long, value_enum)]
    /// Use the shot seed for every frame (fixed) or add the frame index (frame). Defaults to the shot's seed mode.
    pub seed: Option<Seed>,
    #[arg(long, value_enum)]
    /// Select the same sample indices each frame or advance by one frame's spp.
    pub sample_sequence: Option<SampleSequence>,
    #[arg(long)]
    /// Scattering depth from 1 to 20. Defaults to shot render settings or 6.
    pub bounces: Option<u32>,
    #[arg(long, value_enum)]
    /// Use oidn, cleanAuxLarge, temporal or none. Defaults to the shot setting or none for preview.
    pub denoise: Option<Denoise>,
    #[arg(long, value_enum, default_value = "png")]
    /// Write display PNG or linear HDR EXR frames. Sequences also keep display PNGs.
    pub format: Format,
    #[arg(long)]
    /// Write temporal-filter surface guides with EXR frames. Disabled by default.
    pub aovs: bool,
    #[arg(long, value_enum)]
    /// Ray traversal: hardware ray queries when available, or software. Software can be slower but avoids an intermittent Metal hardware miss that can change single frames. Defaults to the shot setting.
    pub tracer: Option<Tracer>,
    #[arg(long)]
    /// Zero-based GPU adapter index. Omit for automatic selection.
    pub gpu: Option<usize>,
}

#[derive(Args, Debug)]
pub struct Still {
    /// Path to a v1 shot JSON file.
    pub file: PathBuf,
    #[arg(short, long)]
    /// Required image path with the extension selected by --format.
    pub output: PathBuf,
    #[arg(long, value_name = "SECONDS", default_value_t = 0.)]
    /// Time in seconds from 0 through the shot duration.
    pub t: f64,
    #[command(flatten)]
    pub options: Overrides,
}

#[derive(Args, Debug)]
pub struct Sequence {
    /// Path to a v1 shot JSON file.
    pub file: PathBuf,
    #[arg(short, long)]
    /// Required destination ending in .mp4.
    pub output: PathBuf,
    #[arg(long)]
    /// Source rate from 1 to 240 fps. Defaults to shot fps. Preview plays at half this rate.
    pub fps: Option<u32>,
    #[arg(long, value_name = "N|A-B", value_parser = parse_range)]
    /// One zero-based frame index or an inclusive range at the effective fps. Defaults to the whole shot.
    pub frames: Option<[u32; 2]>,
    #[arg(long, value_name = "DIR")]
    /// Directory for completed and resumable frames. Defaults to <output>.frames.
    pub keep_frames: Option<PathBuf>,
    #[arg(long)]
    /// Positive render time budget in minutes, before encoding. Default is unlimited.
    pub max_minutes: Option<f64>,
    #[arg(long, value_name = "FILE.png")]
    /// Write a PNG contact sheet of up to 16 selected frames. Omit to skip.
    pub contact_sheet: Option<PathBuf>,
    #[command(flatten)]
    pub options: Overrides,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
pub struct Settings {
    pub size: [u32; 2],
    pub spp: u32,
    pub fps: u32,
    pub stride: u32,
    pub seed: Seed,
    pub seed_value: u32,
    pub sample_sequence_offset: u32,
    pub sample_sequence: SampleSequence,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sequence_stride: Option<u32>,
    pub render: RenderOptions,
    pub denoise: Denoise,
    pub format: Format,
    pub aovs: bool,
    pub tracer: Tracer,
    pub gpu: Option<usize>,
}

impl Settings {
    pub fn resolve(
        shot: &Shot,
        overrides: &Overrides,
        fps: Option<u32>,
        preview: bool,
    ) -> Result<Self> {
        let output = &shot.output;
        let defaults = if preview {
            ([384, 216], 8, Denoise::None, 2)
        } else {
            (output.size, output.spp, output.denoise, 1)
        };
        let mut render = output.render;
        render.bounces = overrides.bounces.or(render.bounces);
        let this = Self {
            size: overrides.size.unwrap_or(defaults.0),
            spp: overrides.spp.unwrap_or(defaults.1),
            fps: fps.unwrap_or(output.fps),
            stride: defaults.3,
            seed: overrides.seed.unwrap_or(output.seed),
            seed_value: output.seed_value,
            sample_sequence_offset: output.sample_sequence_offset,
            sample_sequence: overrides.sample_sequence.unwrap_or(output.sample_sequence),
            sequence_stride: None,
            render,
            denoise: overrides.denoise.unwrap_or(defaults.2),
            format: overrides.format,
            aovs: overrides.aovs,
            tracer: overrides.tracer.unwrap_or(output.tracer),
            gpu: overrides.gpu,
        };
        this.validate(shot.output.duration, "/output")?;
        shot.output
            .temporal
            .check_budget(this, "/output/temporal")?;
        this.offset(
            shot::frame_count(shot.output.duration, this.fps)? - 1,
            "/output",
        )?;
        Ok(this)
    }
    pub fn validate(self, duration: f64, pointer: &str) -> Result<()> {
        let relocate = |mut error: Error| {
            if let Some(path) = error
                .pointer
                .as_deref()
                .and_then(|path| path.strip_prefix("/output"))
            {
                error.pointer = Some(format!("{pointer}{path}"));
            }
            error
        };
        crate::temporal::validate_settings(self, pointer)?;
        shot::check_size(self.size).map_err(relocate)?;
        shot::check_samples(self.spp, self.sample_sequence_offset).map_err(relocate)?;
        self.render.check(&format!("{pointer}/render"))?;
        render_settings::denoiser_library(self.denoise, &format!("{pointer}/denoise"))?;
        shot::frame_count(duration, self.fps)?;
        if self.aovs && self.format != Format::Exr {
            return Err(Error::validation(
                "/aovs",
                "Surface guides require EXR frames",
                "Use --format exr --aovs.",
            ));
        }
        Ok(())
    }
    pub fn offset(self, frame: u32, pointer: &str) -> Result<u32> {
        self.sample_sequence.offset(
            self.sample_sequence_offset,
            self.sequence_stride.unwrap_or(self.spp),
            frame,
            &format!("{pointer}/sampleSequenceOffset"),
        )
    }
    pub fn seed(self, frame: u32) -> u32 {
        match self.seed {
            Seed::Fixed => self.seed_value,
            Seed::Frame => self.seed_value.wrapping_add(frame),
        }
    }
}
fn parse_size(value: &str) -> std::result::Result<[u32; 2], String> {
    let (w, h) = value.split_once(['x', 'X']).ok_or("expected WxH")?;
    Ok([
        w.parse().map_err(|_| "invalid width")?,
        h.parse().map_err(|_| "invalid height")?,
    ])
}
fn parse_range(value: &str) -> std::result::Result<[u32; 2], String> {
    let (a, b) = value.split_once('-').unwrap_or((value, value));
    Ok([
        a.parse().map_err(|_| "invalid first frame")?,
        b.parse().map_err(|_| "invalid last frame")?,
    ])
}

pub struct Input {
    pub shot: Shot,
    pub prepared: Prepared,
    assets: Assets,
    hash: String,
}

impl Input {
    pub fn load(file: &Path) -> Result<Self> {
        let base = file
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let input =
            File::open(file).map_err(|e| Error::asset("", format!("{}: {e}", file.display())))?;
        let mut bytes = vec![];
        input
            .take(shot::MAX_SHOT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| Error::asset("", e.to_string()))?;
        if bytes.len() as u64 > shot::MAX_SHOT_BYTES {
            return Err(Error::budget(
                "Shot JSON exceeds 32 MiB. Move large arrays to binary sidecars.",
            ));
        }
        Self::from_bytes(&bytes, base)
    }

    pub fn from_bytes(bytes: &[u8], base: &Path) -> Result<Self> {
        if bytes.len() as u64 > shot::MAX_SHOT_BYTES {
            return Err(Error::budget("Shot JSON exceeds 32 MiB."));
        }
        let shot = shot::parse(bytes)?;
        let mut assets = Assets::load(&shot, base)?;
        let prepared = Prepared::new(&shot, &mut assets)?;
        Ok(Self {
            shot,
            prepared,
            assets,
            hash: assets::digest(bytes),
        })
    }

    fn write_credits(&self, path: &Path) -> Result<()> {
        if self.assets.credits.is_empty() {
            return Ok(());
        }
        encode::atomic_bytes(path, |file| {
            for line in &self.assets.credits {
                writeln!(file, "{line}")?;
            }
            Ok(())
        })
        .map_err(|error| encode::failure(error.to_string()))
    }

    pub fn scene_identity(&self) -> serde_json::Value {
        json!({
            "build": env!("MUTRACER_CLI_BUILD_ID"),
            "shotSha256": self.hash,
            "assets": self.assets.fingerprints().collect::<Vec<_>>(),
        })
    }

    fn manifest(&self, settings: Settings) -> Result<serde_json::Value> {
        let mut manifest = self.scene_identity();
        manifest["version"] = json!(1);
        manifest["settings"] = json!(settings);
        if let Some(weights) =
            render_settings::denoiser_identity(settings.denoise, "/output/denoise")?
        {
            manifest["denoiserWeights"] = json!(weights);
        }
        if settings.denoise == Denoise::Temporal {
            manifest["temporal"] = json!(self.shot.output.temporal);
        }
        Ok(manifest)
    }

    fn estimate(&self, settings: Settings, frames: u32) -> serde_json::Value {
        let pixels = u64::from(settings.size[0]) * u64::from(settings.size[1]);
        let workload = pixels * u64::from(settings.spp) * u64::from(frames);
        let complex = self
            .shot
            .objects
            .iter()
            .filter(|obj| {
                obj.asset.is_some()
                    || obj
                        .material
                        .as_ref()
                        .is_some_and(crate::material::Material::has_layered_shading)
            })
            .count();
        let material_factor = 1. + 0.75 * complex as f64 / self.shot.objects.len() as f64;
        let mut cost = json!({
            "frames": frames, "pixelsPerFrame": pixels, "spp": settings.spp,
            "pixelSamples": workload, "materialFactor": material_factor,
            "weightedPixelSamples": workload as f64 * material_factor
        });
        if settings.denoise == Denoise::Temporal {
            if let Ok(plan) = self
                .shot
                .output
                .temporal
                .options
                .estimate(settings.size, self.shot.objects.len())
            {
                cost["temporalGpuBytes"] = json!(plan.bytes);
                cost["latency"] = json!(plan.latency());
            }
        }
        cost
    }
}

pub fn validate(file: &Path) -> Result<()> {
    let input = Input::load(file)?;
    let settings = Settings::resolve(
        &input.shot,
        &Overrides {
            size: None,
            spp: None,
            seed: None,
            sample_sequence: None,
            bounces: None,
            denoise: None,
            format: Format::Png,
            aovs: false,
            tracer: None,
            gpu: None,
        },
        None,
        false,
    )?;
    if warnings::caustics_enabled(settings.render) {
        let targets = input.prepared.material_graph_targets(&input.shot);
        warnings::emit_file(
            warnings::predicted_caustic_graph_warnings(&targets),
            &mut HashSet::new(),
        );
    }
    warnings::emit_file(
        crate::temporal::fallback(settings.denoise, "/output/denoise"),
        &mut HashSet::new(),
    );
    for (pointer, replacement) in &input.shot.deprecated_fields {
        eprintln!("Warning {pointer}: Deprecated field. {replacement}");
        warnings::emit_file(
            [warnings::deprecated_field(pointer, replacement)],
            &mut HashSet::new(),
        );
    }
    let frames = shot::frame_count(input.shot.output.duration, settings.fps)?;
    progress(
        json!({"event":"validated","shot":file,"directLightCandidates":settings.render.direct_light_candidates(),"assets":input.assets.fingerprints().count(),"cost":input.estimate(settings,frames)}),
    );
    Ok(())
}

pub struct Renderer {
    pub engine: api::Engine,
    pub render: api::Render,
    camera: Option<api::Camera>,
}
impl Renderer {
    pub fn new(settings: Settings) -> Result<Self> {
        let options = api::EngineOptions {
            backend: settings.tracer.into(),
        };
        let engine = if let Some(index) = settings.gpu {
            let adapters = api::Engine::adapters();
            let adapter = adapters.get(index).ok_or_else(|| {
                Error::gpu(format!(
                    "GPU index {index} out of range. Available adapters: {}",
                    adapters
                        .iter()
                        .enumerate()
                        .map(|(i, a)| format!("{i}: {}", a.get_info().name))
                        .collect::<Vec<_>>()
                        .join(", ")
                ))
            })?;
            api::Engine::on_adapter(adapter, options)
        } else {
            api::Engine::new(options)
        }
        .map_err(|e| Error::gpu(e.to_string()))?;
        let [width, height] = settings.size;
        let render = api::Render::new(
            &engine,
            settings.render.apply(api::RenderSettings {
                size: api::RenderSize::Fixed { width, height },
                max_samples: settings.spp,
                aovs: (if settings.aovs { quality::AOV_MASK } else { 0 })
                    | (if settings.denoise == Denoise::Temporal {
                        api::TemporalDenoiser::AOVS
                    } else {
                        0
                    }),
                seed: settings.seed_value,
                ..Default::default()
            }),
        )
        .map_err(|e| Error::gpu(e.to_string()))?;
        if settings.render.direct_light_candidates() == render_settings::DirectLightCandidates::Auto
        {
            render
                .set_auto_direct_light_candidates(true)
                .map_err(|e| Error::gpu(e.to_string()))?;
        }
        if matches!(settings.denoise, Denoise::Oidn | Denoise::CleanAuxLarge) {
            render
                .set_denoiser(Some(api::DenoiserOptions {
                    backend: api::DENOISE_OIDN_WEBGPU,
                    library: render_settings::denoiser_library(
                        settings.denoise,
                        "/output/denoise",
                    )?,
                    ..Default::default()
                }))
                .map_err(|e| Error::gpu(e.to_string()))?;
        }
        Ok(Self {
            engine,
            render,
            camera: None,
        })
    }

    pub fn shot_frame(
        &mut self,
        input: &mut Input,
        settings: Settings,
        frame: u32,
        t: f64,
    ) -> Result<Vec<u8>> {
        self.shot_frame_with_display(input, settings, frame, t, None)
    }

    pub fn shot_frame_with_display(
        &mut self,
        input: &mut Input,
        settings: Settings,
        frame: u32,
        t: f64,
        display: Option<api::DisplaySettings>,
    ) -> Result<Vec<u8>> {
        self.prepare_shot(input, settings, t, display)?;
        self.capture(settings, frame)
    }
    pub fn prepare_shot(
        &mut self,
        input: &mut Input,
        settings: Settings,
        t: f64,
        display: Option<api::DisplaySettings>,
    ) -> Result<()> {
        let (camera, shot_display) = input.prepared.evaluate(&input.shot, t, settings.size)?;
        self.engine
            .set_scene_object(&input.prepared.scene)
            .map_err(|e| Error::gpu(e.to_string()))?;
        if self.camera != Some(camera) {
            self.engine
                .set_camera(Some(camera))
                .map_err(|e| Error::gpu(e.to_string()))?;
            self.camera = Some(camera);
        }
        self.engine
            .display()
            .set_settings(display.unwrap_or(shot_display))
            .map_err(|e| Error::gpu(e.to_string()))?;
        self.engine
            .update()
            .map_err(|e| Error::gpu(e.to_string()))?;
        Ok(())
    }

    pub fn capture(&self, settings: Settings, frame: u32) -> Result<Vec<u8>> {
        self.converge(settings, frame)?;
        match settings.format {
            Format::Exr => quality::hdr(&self.render),
            Format::Png => self.png(),
        }
    }
    pub fn converge(&self, settings: Settings, frame: u32) -> Result<()> {
        self.converge_with_tiles(settings, frame, None, None)
    }
    pub fn converge_with_tiles(
        &self,
        settings: Settings,
        frame: u32,
        tiles: Option<Vec<u32>>,
        temporal: Option<&api::TemporalDenoiser>,
    ) -> Result<()> {
        let mut options = self
            .render
            .settings()
            .map_err(|e| Error::gpu(e.to_string()))?;
        let seed = settings.seed(frame);
        if options.seed != seed {
            options.seed = seed;
            self.render
                .set_settings(options)
                .map_err(|e| Error::gpu(e.to_string()))?;
        }
        let mut converge = api::ConvergeOptions::new(settings.spp);
        converge.sample_sequence_offset = settings.offset(frame, "/output")?;
        match (temporal, tiles) {
            (Some(filter), Some(tiles)) => {
                filter.experimental_converge_tiles(&self.render, converge, tiles)
            }
            (Some(filter), None) => filter.converge(&self.render, converge),
            (None, Some(tiles)) => self.render.experimental_converge_tiles(converge, tiles),
            (None, None) => self.render.converge(converge),
        }
        .map_err(|e| Error::gpu(e.to_string()))?;
        if matches!(settings.denoise, Denoise::Oidn | Denoise::CleanAuxLarge) {
            match self.render.denoise_report() {
                Some(report) if report.samples == settings.spp && report.error.is_none() => {}
                Some(report) => {
                    return Err(Error::gpu(report.error.unwrap_or_else(|| {
                        "OIDN did not finish the requested samples".into()
                    })));
                }
                None => return Err(Error::gpu("OIDN did not return a result")),
            }
        }
        Ok(())
    }

    /// Converges the main render to per-pixel targets, top row first. `extra`
    /// shifts the sample sequence past samples traced elsewhere for this frame.
    pub fn converge_pixels(
        &self,
        settings: Settings,
        frame: u32,
        targets: Vec<u32>,
        temporal: &api::TemporalDenoiser,
    ) -> Result<()> {
        converge_pixels(&self.render, settings, frame, 0, targets, false, temporal)
    }

    /// A render on this engine for experimental supplemental samples. It keeps
    /// its own accumulation and traces no AOVs.
    pub fn supplement_render(
        &self,
        settings: Settings,
        config: &crate::temporal::Config,
    ) -> Result<api::Render> {
        let [width, height] = settings.size;
        let render = api::Render::new(
            &self.engine,
            settings.render.apply(api::RenderSettings {
                size: api::RenderSize::Fixed { width, height },
                max_samples: 64,
                aovs: 0,
                seed: settings.seed_value,
                ..Default::default()
            }),
        )
        .map_err(|e| Error::gpu(e.to_string()))?;
        if settings.render.direct_light_candidates() == render_settings::DirectLightCandidates::Auto
        {
            render
                .set_auto_direct_light_candidates(true)
                .map_err(|e| Error::gpu(e.to_string()))?;
        }
        config.configure_capture(&render, settings.denoise)?;
        Ok(render)
    }

    /// Traces supplemental samples in the frame's sequence after `offset`, the
    /// largest base count of any pixel.
    pub fn converge_supplement(
        &self,
        render: &api::Render,
        settings: Settings,
        frame: u32,
        offset: u32,
        targets: Vec<u32>,
        compact: bool,
        temporal: &api::TemporalDenoiser,
    ) -> Result<()> {
        converge_pixels(render, settings, frame, offset, targets, compact, temporal)
    }

    pub(crate) fn graph_warnings(&self, targets: &[MaterialGraphTarget]) -> Vec<Warning> {
        let diagnostics = self.engine.diagnostics();
        let all = diagnostics
            .renders
            .into_iter()
            .flat_map(|render| render.material_graphs)
            .chain(diagnostics.material_graphs)
            .collect::<Vec<_>>();
        warnings::material_graph_warnings(&all, targets)
    }

    fn png(&self) -> Result<Vec<u8>> {
        self.engine
            .display()
            .encode_png(&self.render)
            .map_err(|e| Error::gpu(e.to_string()))
    }
}

fn converge_pixels(
    render: &api::Render,
    settings: Settings,
    frame: u32,
    extra: u32,
    targets: Vec<u32>,
    compact: bool,
    temporal: &api::TemporalDenoiser,
) -> Result<()> {
    let mut options = render.settings().map_err(|e| Error::gpu(e.to_string()))?;
    let seed = settings.seed(frame);
    if options.seed != seed {
        options.seed = seed;
        render
            .set_settings(options)
            .map_err(|e| Error::gpu(e.to_string()))?;
    }
    let mut converge = api::ConvergeOptions::new(settings.spp);
    converge.sample_sequence_offset = settings
        .offset(frame, "/output")?
        .checked_add(extra)
        .ok_or_else(|| Error::validation("/output", "Sample sequence offset overflows", ""))?;
    temporal
        .experimental_converge_pixels(render, converge, settings.spp, targets, compact)
        .map_err(|e| Error::gpu(e.to_string()))?;
    Ok(())
}

pub fn still(args: Still, worker: bool) -> Result<()> {
    if !worker {
        return run_worker(None);
    }
    let started = Instant::now();
    let mut input = Input::load(&args.file)?;
    let settings = Settings::resolve(&input.shot, &args.options, None, false)?;
    if !args.t.is_finite() || !(0. ..=input.shot.output.duration).contains(&args.t) {
        return Err(Error::validation(
            "/t",
            "Still time must be inside the shot",
            "Use --t between 0 and duration.",
        ));
    }
    let frame = (args.t * f64::from(settings.fps)).floor() as u32;
    if args
        .output
        .extension()
        .is_none_or(|ext| !ext.eq_ignore_ascii_case(settings.format.extension()))
    {
        return Err(Error::validation(
            "/output",
            format!("Expected a .{} output path", settings.format.extension()),
            "Match the file extension to --format.",
        ));
    }
    let graph_targets = input.prepared.material_graph_targets(&input.shot);
    let mut seen_warnings = HashSet::new();
    if warnings::caustics_enabled(settings.render) {
        warnings::emit_file(
            warnings::predicted_caustic_graph_warnings(&graph_targets),
            &mut seen_warnings,
        );
    }
    let mut renderer = Renderer::new(settings)?;
    let image = if settings.denoise == Denoise::Temporal {
        warnings::emit_file(
            crate::temporal::fallback(settings.denoise, "/output/denoise"),
            &mut seen_warnings,
        );
        input
            .shot
            .output
            .temporal
            .configure_capture(&renderer.render, settings.denoise)?;
        let mut stream = input.shot.output.temporal.start(&renderer.engine)?;
        renderer.prepare_shot(&mut input, settings, args.t, None)?;
        renderer.converge_with_tiles(settings, frame, None, Some(&stream))?;
        crate::temporal::push(&mut stream, frame, &renderer.render)?;
        let finished = crate::temporal::flush(&mut stream)?
            .ok_or_else(|| Error::gpu("Missing still frame"))?;
        crate::temporal::encode(&finished, settings.format)?
    } else {
        renderer.shot_frame(&mut input, settings, frame, args.t)?
    };
    warnings::emit_file(renderer.graph_warnings(&graph_targets), &mut seen_warnings);
    let guide = settings
        .aovs
        .then(|| quality::capture_guide(&renderer.render))
        .transpose()?;
    lifetime::publish(|| {
        if let Some(write_guide) = guide {
            write_guide(&args.output.with_extension("aov"))?;
        }
        input.write_credits(&args.output.with_extension("credits.txt"))?;
        encode::atomic_bytes(&args.output, |file| file.write_all(&image))
            .map_err(|e| encode::failure(e.to_string()))
    })?;
    progress(
        json!({"event":"frame","frame":frame,"t":args.t,"path":args.output,"samples":settings.spp,"elapsedMs":ms(started)}),
    );
    Ok(())
}

fn cache_dir(args: &Sequence) -> PathBuf {
    args.keep_frames.clone().unwrap_or_else(|| {
        let mut name = args.output.file_name().unwrap_or_default().to_os_string();
        name.push(".frames");
        args.output.with_file_name(name)
    })
}

fn lock(path: &Path, wait: bool) -> Result<File> {
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|e| encode::failure(e.to_string()))?;
    let locked = if wait {
        file.lock()
    } else {
        file.try_lock().map_err(io::Error::from)
    };
    locked.map_err(|e| encode::failure(format!("Cannot lock {}: {e}", path.display())))?;
    Ok(file)
}

fn verify_manifest(directory: &Path, manifest: &serde_json::Value, create: bool) -> Result<()> {
    let path = directory.join("manifest.json");
    match fs::read(&path) {
        Ok(bytes) => {
            if serde_json::from_slice::<serde_json::Value>(&bytes)
                .ok()
                .as_ref()
                != Some(manifest)
            {
                return Err(Error::validation(
                    "/output/manifest",
                    format!("{} describes a different render job", path.display()),
                    "Use a new frame directory for changed shots, assets or render settings.",
                ));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound && create => {
            if fs::read_dir(directory)
                .map_err(|e| encode::failure(e.to_string()))?
                .any(|entry| {
                    entry.map_or(true, |entry| {
                        entry
                            .path()
                            .extension()
                            .is_some_and(|ext| ext == "png" || ext == "exr")
                    })
                })
            {
                return Err(Error::validation(
                    "/output/manifest",
                    "Frame directory contains images without a manifest",
                    "Use a fresh frame directory.",
                ));
            }
            let mut bytes = serde_json::to_vec_pretty(manifest).unwrap();
            bytes.push(b'\n');
            encode::atomic_bytes(&path, |file| file.write_all(&bytes))
                .map_err(|e| encode::failure(e.to_string()))?;
        }
        Err(error) => return Err(encode::failure(format!("{}: {error}", path.display()))),
    }
    Ok(())
}

fn frame_path(directory: &Path, index: u32) -> PathBuf {
    directory.join(format!("frame_{index:06}.png"))
}

fn reusable(path: &Path, size: [u32; 2]) -> bool {
    image::ImageReader::open(path)
        .ok()
        .and_then(|file| file.decode().ok())
        .is_some_and(|image| [image.width(), image.height()] == size)
}

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.
}

pub fn sequence(args: Sequence, preview: bool, worker: bool) -> Result<()> {
    let started = Instant::now();
    let mut input = Input::load(&args.file)?;
    let settings = Settings::resolve(&input.shot, &args.options, args.fps, preview)?;
    let count = shot::frame_count(input.shot.output.duration, settings.fps)?;
    let [first, last] = args.frames.unwrap_or([0, count - 1]);
    if first > last || last >= count {
        return Err(Error::validation(
            "/frames",
            format!("Expected an inclusive frame range inside 0-{}", count - 1),
            "Check the shot duration and effective fps.",
        ));
    }
    if args
        .output
        .extension()
        .is_none_or(|ext| !ext.eq_ignore_ascii_case("mp4"))
    {
        return Err(Error::validation(
            "/output",
            "Expected an .mp4 output path",
            "Use -o FILE.mp4. Rendered PNGs remain in the frame directory.",
        ));
    }
    if settings.size.iter().any(|&edge| edge < 2 || edge % 2 != 0) {
        return Err(Error::validation(
            "/output/size",
            "MP4 encoding requires even dimensions of at least 2",
            "Use an even size.",
        ));
    }
    let deadline = if let Some(minutes) = args.max_minutes {
        let span = Duration::try_from_secs_f64(minutes * 60.)
            .ok()
            .filter(|d| !d.is_zero())
            .ok_or_else(|| {
                Error::validation(
                    "/max-minutes",
                    "Expected a positive time budget",
                    "Specify the maximum render time in minutes.",
                )
            })?;
        Some(
            started
                .checked_add(span)
                .ok_or_else(|| Error::budget("Time budget is too large"))?,
        )
    } else {
        None
    };
    let directory = cache_dir(&args);
    let indices: Vec<u32> = (first..=last).step_by(settings.stride as usize).collect();
    let files: Vec<_> = indices.iter().map(|&i| frame_path(&directory, i)).collect();
    let manifest = input.manifest(settings)?;
    let graph_targets = input.prepared.material_graph_targets(&input.shot);
    let mut seen_warnings = HashSet::new();
    if warnings::caustics_enabled(settings.render) {
        warnings::emit_file(
            warnings::predicted_caustic_graph_warnings(&graph_targets),
            &mut seen_warnings,
        );
    }

    if worker {
        // A replaced supervisor can start before the previous worker has
        // finished publishing its last frame and released this lock.
        let _worker_lock = lock(&directory.join("worker.lock"), true)?;
        verify_manifest(&directory, &manifest, false)?;
        if settings.denoise == Denoise::Temporal {
            return temporal_sequence(&mut input, settings, &directory, first, last, count);
        }
        let mut renderer = None;
        let mut seen = 0u32;
        let mut render_ms = 0.;
        for (&frame, path) in indices.iter().zip(&files) {
            let t = f64::from(frame) / f64::from(settings.fps);
            let exr = path.with_extension("exr");
            let guide = path.with_extension("aov");
            if reusable(path, settings.size)
                && (settings.format != Format::Exr || reusable(&exr, settings.size))
                && (!settings.aovs || quality::guide_valid(&guide, settings.size))
            {
                progress(json!({"event":"reused","frame":frame,"t":t,"path":path}));
                continue;
            }
            if renderer.is_none() {
                progress(json!({"event":"worker","pid":std::process::id()}));
                renderer = Some(Renderer::new(settings)?);
            }
            let tick = Instant::now();
            let renderer = renderer.as_mut().unwrap();
            let image = renderer.shot_frame(&mut input, settings, frame, t)?;
            warnings::emit_file(renderer.graph_warnings(&graph_targets), &mut seen_warnings);
            let write_guide = settings
                .aovs
                .then(|| quality::capture_guide(&renderer.render))
                .transpose()?;
            let display = (settings.format == Format::Exr)
                .then(|| renderer.png())
                .transpose()?;
            lifetime::publish(|| {
                if let Some(write_guide) = write_guide {
                    write_guide(&guide)?;
                }
                if display.is_some() {
                    encode::atomic_bytes(&exr, |file| file.write_all(&image))
                        .map_err(|e| encode::failure(e.to_string()))?;
                }
                encode::atomic_bytes(path, |file| {
                    file.write_all(display.as_deref().unwrap_or(&image))
                })
                .map_err(|e| encode::failure(e.to_string()))
            })?;
            let elapsed = ms(tick);
            seen += 1;
            render_ms += elapsed;
            progress(
                json!({"event":"frame","frame":frame,"t":t,"path":path,"samples":settings.spp,"elapsedMs":elapsed}),
            );
            if seen == 2 {
                progress(
                    json!({"event":"calibrated","steadyMsPerFrame":elapsed,"observedMeanMs":render_ms/2.,
                    "estimatedRemainingMs": elapsed * f64::from((last-frame)/settings.stride)}),
                );
            }
        }
        return Ok(());
    }

    fs::create_dir_all(&directory).map_err(|e| encode::failure(e.to_string()))?;
    let _lock = lock(&directory.join("supervisor.lock"), false)?;
    lifetime::publish(|| {
        verify_manifest(&directory, &manifest, true)?;
        input.write_credits(&directory.join("credits.txt"))
    })?;
    progress(
        json!({"event":"plan","frames":directory,"cost":input.estimate(settings, indices.len() as u32)}),
    );
    warnings::emit_file(
        crate::temporal::fallback(settings.denoise, "/output/denoise"),
        &mut seen_warnings,
    );
    drop(input);
    run_worker(deadline)?;
    if let Some(path) = &args.contact_sheet {
        encode::contact_sheet(&files, path)?;
        progress(json!({"event":"contactSheet","path":path}));
    }
    if encode::encode(
        &files,
        &args.output,
        Rate {
            fps: settings.fps,
            stride: settings.stride,
        },
    )? {
        progress(
            json!({"event":"encoded","path":args.output,"frames":files.len(),"elapsedMs":ms(started)}),
        );
    } else {
        let message = "ffmpeg was unavailable. PNG frames are ready to encode.";
        eprintln!("{message}");
        progress(json!({"event":"sequence","path":directory,"message":message}));
    }
    Ok(())
}

fn temporal_sequence(
    input: &mut Input,
    settings: Settings,
    directory: &Path,
    first: u32,
    last: u32,
    count: u32,
) -> Result<()> {
    let mut missing = std::collections::BTreeSet::new();
    for i in first..=last {
        let path = frame_path(directory, i);
        if reusable(&path, settings.size)
            && (settings.format != Format::Exr
                || reusable(&path.with_extension("exr"), settings.size))
            && (!settings.aovs || quality::guide_valid(&path.with_extension("aov"), settings.size))
        {
            progress(json!({"event":"reused","frame":i,"path":path}));
        } else {
            missing.insert(i);
        }
    }
    let Some(&start) = missing.first() else {
        return Ok(());
    };
    progress(json!({"event":"worker","pid":std::process::id()}));
    let mut renderer = Renderer::new(settings)?;
    let config = input.shot.output.temporal.clone();
    config.configure_capture(&renderer.render, settings.denoise)?;
    let mut stream = config.start(&renderer.engine)?;
    let latency = stream.latency();
    let end = missing
        .last()
        .unwrap()
        .saturating_add(latency)
        .min(count - 1);
    let targets = input.prepared.material_graph_targets(&input.shot);
    let mut seen = HashSet::new();
    let publish = |frame: api::OfflineFrame| -> Result<()> {
        if !missing.contains(&frame.index) {
            return Ok(());
        }
        let path = frame_path(directory, frame.index);
        let png = crate::temporal::encode(&frame, Format::Png)?;
        let exr = (settings.format == Format::Exr)
            .then(|| crate::temporal::encode(&frame, Format::Exr))
            .transpose()?;
        lifetime::publish(|| {
            if let Some(bytes) = exr {
                encode::atomic_bytes(&path.with_extension("exr"), |f| f.write_all(&bytes))
                    .map_err(|e| encode::failure(e.to_string()))?;
            }
            encode::atomic_bytes(&path, |f| f.write_all(&png))
                .map_err(|e| encode::failure(e.to_string()))
        })?;
        progress(
            json!({"event":"frame","frame":frame.index,"t":f64::from(frame.index)/f64::from(settings.fps),"path":path,"samples":settings.spp}),
        );
        Ok(())
    };
    // One preceding camera primes the motion field at the edge of the history window.
    let begin = start.saturating_sub(latency + 1);
    for i in begin..=end {
        renderer.prepare_shot(
            input,
            settings,
            f64::from(i) / f64::from(settings.fps),
            None,
        )?;
        renderer.converge_with_tiles(settings, i, None, Some(&stream))?;
        if config.cuts_at(
            i,
            (f64::from(i) - 1.) / f64::from(settings.fps),
            f64::from(i) / f64::from(settings.fps),
        ) {
            stream.cut();
        }
        crate::temporal::push(&mut stream, i, &renderer.render)?;
        if i == begin {
            progress(
                json!({"event":"temporal","traversal":renderer.render.backend().ok().map(|(backend, _)| format!("{backend:?}")),"latency":stream.latency(),"gpuBytes":stream.plan().unwrap().bytes}),
            );
        }
        warnings::emit_file(renderer.graph_warnings(&targets), &mut seen);
        if settings.aovs && missing.contains(&i) {
            let guide = quality::capture_guide(&renderer.render)?;
            lifetime::publish(|| guide(&frame_path(directory, i).with_extension("aov")))?;
        }
        while let Some(frame) = stream.drain() {
            publish(frame)?;
        }
    }
    while let Some(frame) = crate::temporal::flush(&mut stream)? {
        publish(frame)?;
    }
    Ok(())
}

fn run_worker(deadline: Option<Instant>) -> Result<()> {
    let exe = std::env::current_exe().map_err(|e| Error::gpu(e.to_string()))?;
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let configured = std::env::var("MUTRACER_GPU_RETRIES")
        .ok()
        .and_then(|n| n.parse::<u32>().ok())
        .unwrap_or(2)
        .min(10);
    for attempt in 0..=configured {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            return Err(Error::budget("Render time budget reached"));
        }
        let mut child = Command::new(&exe)
            .arg("--worker")
            .args(&args)
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|e| Error::gpu(format!("Cannot start render worker: {e}")))?;
        let parent_pipe = child.stdin.take();
        let status = loop {
            if let Some(status) = child.try_wait().map_err(|e| Error::gpu(e.to_string()))? {
                break status;
            }
            if deadline.is_some_and(|d| Instant::now() >= d) {
                drop(parent_pipe);
                let _ = child.wait();
                return Err(Error::budget(
                    "Render time budget reached. Completed frames were saved.",
                ));
            }
            thread::sleep(Duration::from_millis(20));
        };
        match status.code() {
            Some(0) => return Ok(()),
            Some(code @ 2..=4) => {
                return Err(Error {
                    code: code as u8,
                    pointer: None,
                    message: "Render worker stopped. See the preceding error.".into(),
                    hint: "Correct the reported error before retrying.".into(),
                });
            }
            _ if attempt < configured => {
                progress(json!({"event":"retry","attempt":attempt+1,"status":status.to_string()}))
            }
            _ => {
                return Err(Error::gpu(format!(
                    "Render worker stopped after {} attempt(s): {status}",
                    attempt + 1
                )));
            }
        }
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_reuses_exact_job_and_rejects_changed_settings() {
        let root =
            std::env::temp_dir().join(format!("mutracer-manifest-test-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let original = json!({"version":1,"settings":{"spp":32}});
        let changed = json!({"version":1,"settings":{"spp":8}});
        verify_manifest(&root, &original, true).unwrap();
        verify_manifest(&root, &original, false).unwrap();
        assert_eq!(verify_manifest(&root, &changed, true).unwrap_err().code, 2);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(
                &fs::read(root.join("manifest.json")).unwrap()
            )
            .unwrap(),
            original
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn tracer_comes_from_the_shot_unless_overridden_and_keys_the_job() {
        let shot = |output: &str| {
            shot::parse(
                format!(
                    r#"{{"version":1,"output":{{"duration":1{output}}},
                    "objects":[{{"name":"ball","shape":"sphere"}}],
                    "camera":{{"position":[0,0,3],"target":[0,0,0]}}}}"#
                )
                .as_bytes(),
            )
            .unwrap()
        };
        let overrides = |tracer| Overrides {
            size: None,
            spp: None,
            seed: None,
            sample_sequence: None,
            bounces: None,
            denoise: None,
            format: Format::Png,
            aovs: false,
            tracer,
            gpu: None,
        };
        let resolve = |shot: &Shot, tracer| {
            Settings::resolve(shot, &overrides(tracer), None, false)
                .unwrap()
                .tracer
        };
        let default = shot("");
        let software = shot(r#","tracer":"software""#);
        assert_eq!(resolve(&default, None), Tracer::Hardware);
        assert_eq!(resolve(&software, None), Tracer::Software);
        assert_eq!(resolve(&software, Some(Tracer::Hardware)), Tracer::Hardware);
        assert_eq!(resolve(&default, Some(Tracer::Software)), Tracer::Software);
        let hardware = Settings::resolve(&default, &overrides(None), None, false).unwrap();
        let switched =
            Settings::resolve(&default, &overrides(Some(Tracer::Software)), None, false).unwrap();
        assert_ne!(json!(hardware), json!(switched));
        let invalid = shot::parse(
            br#"{"version":1,"output":{"duration":1,"tracer":"rtx"},
            "objects":[{"name":"ball","shape":"sphere"}],
            "camera":{"position":[0,0,3],"target":[0,0,0]}}"#,
        );
        assert!(invalid.is_err());
    }
}
