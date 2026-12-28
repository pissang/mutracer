//! Independent frames for resident temporal filters.
use super::*;
use crate::denoiser_inputs as frame;
pub use crate::denoiser_inputs::{
    CameraSnapshot as TemporalCamera, FrameMetadata as TemporalMetadata,
    GlassCapabilities as TemporalGlassCapabilities, GlassCapability as TemporalGlassCapability,
    GlassKind as TemporalGlassKind, GlassMotion as TemporalGlassMotion, Guide as TemporalGuide,
    InputCapabilities as TemporalCapabilities, Projection as TemporalProjection,
    ResetReason as TemporalResetReason, Support as TemporalSupport,
};
use std::sync::Arc;
use std::time::Instant;

/// Immutable independent frame. Guide textures are top row first; raw pixel
/// records and stable RGBA32UI IDs are bottom row first. Keep this object alive
/// until submitted work completes; never destroy or write its borrowed resources.
#[derive(Clone)]
pub struct TemporalFrame {
    pub(crate) frame: Arc<frame::GpuFrame>,
    display_metadata: crate::display::Metadata,
}
impl TemporalFrame {
    /// Current unjittered camera, jitter, sequence and capability declarations.
    pub fn metadata(&self) -> &TemporalMetadata {
        &self.frame.current.metadata
    }
    /// Last accepted frame metadata; None after a reset or before acceptance.
    pub fn previous_metadata(&self) -> Option<&TemporalMetadata> {
        self.frame.previous.as_ref().map(|p| &p.metadata)
    }
    /// Reasons the consumer must discard its temporal history. Empty when reusable.
    pub fn reset_reasons(&self) -> &[TemporalResetReason] {
        &self.frame.reset_reasons
    }
    /// Borrowed immutable texture, top row first, with the format declared by
    /// `TemporalGuide::format`. Unsupported guides return None.
    pub fn guide(&self, kind: TemporalGuide) -> Option<&wgpu::Texture> {
        self.frame.current.resources.guide(kind).map(|g| &g.texture)
    }
    /// Object, local instance, material, source triangle; UINT32_MAX for background.
    pub fn stable_ids(&self) -> &wgpu::Buffer {
        self.frame.current.resources.stable_ids.as_ref().unwrap()
    }
    /// First-surface, optical and RNG records; each pixel occupies 240 bytes.
    pub fn pixel_records(&self) -> &wgpu::Buffer {
        self.frame.current.resources.pixel_records.as_ref().unwrap()
    }
    pub(super) fn raw_buffers(&self) -> super::DenoiseBuffers {
        let [color, normal, albedo] = self.frame.current.resources.independent_sums();
        super::DenoiseBuffers {
            color: color.clone(),
            normal: normal.clone(),
            albedo: albedo.clone(),
        }
    }
    pub(super) fn capture_display(&self, display: &mut crate::display::Display) {
        let resources = &self.frame.current.resources;
        let [color, normal, albedo] = resources.independent_sums();
        display.capture(
            color,
            normal,
            albedo,
            &resources.producer_buffers[5],
            self.display_metadata,
            self.metadata().sample_count,
        );
    }
}
pub(crate) struct Request<'a> {
    pub reproject_edits: bool,
    pub viewport: bool,
    pub recovering: bool,
    pub samples: u32,
    pub aov_samples: u32,
    pub sequence_offset: Option<u32>,
    pub context: u64,
    pub size: [u32; 2],
    pub camera: &'a [u8],
    pub window: Option<RenderWindow>,
    pub settings: &'a crate::settings::RenderSettings,
    pub quality: u32,
    pub alpha: u32,
    pub scene_revision: u64,
    pub camera_revision: u64,
}
pub(super) enum Preview {
    Warm([u32; 2]),
    Capture([u32; 2]),
}

pub(crate) struct State {
    history: frame::GpuFrameHistory,
    pending: Option<frame::FrameSubmission<frame::GpuFrameResources>>,
    pub(super) prepared: Option<TemporalFrame>,
    producer: Option<frame::FrameProducer>,
    continuation: crate::continuation::Viewport,
    viewport: bool,
    source: String,
    sequence: u32,
    next_sample: u32,
    last_start: (u32, u32),
    last_dispatch: Option<(u64, u32, u32, bool)>,
    last: Option<Instant>,
    projection: Option<(Camera, [u32; 2], glam::Mat4)>,
}
impl State {
    pub fn new(gpu: &crate::GpuDevice, size: [u32; 2]) -> Self {
        Self {
            history: frame::GpuFrameHistory::new(gpu.frame_device, size),
            pending: None,
            prepared: None,
            producer: None,
            continuation: Default::default(),
            viewport: false,
            source: String::new(),
            sequence: 0,
            next_sample: 0,
            last_start: (0, 0),
            last_dispatch: None,
            last: None,
            projection: None,
        }
    }
    pub(super) fn observe_completed(
        &self,
        gpu: &crate::GpuDevice,
        beauty_peak_ms: Option<f64>,
        aov_peak_ms: Option<f64>,
    ) {
        let Some((scene_id, beauty_strip_rays, aov_strip_rays, paired_beauty)) = self.last_dispatch
        else {
            return;
        };
        if !paired_beauty
            && beauty_strip_rays > 0
            && let Some(ms) = beauty_peak_ms
        {
            gpu.schedule.observe(
                crate::gpu_schedule::WorkloadKind::Beauty,
                scene_id,
                u64::from(beauty_strip_rays),
                Some(ms),
            );
        }
        if self.viewport
            && aov_strip_rays > 0
            && let Some(ms) = aov_peak_ms
        {
            gpu.schedule.observe(
                crate::gpu_schedule::WorkloadKind::SurfaceAov,
                scene_id,
                u64::from(aov_strip_rays),
                Some(ms),
            );
        }
    }
    pub(super) fn record_hang_and_reset(&mut self, gpu: &crate::GpuDevice) {
        if let Some((scene_id, beauty_strip_rays, aov_strip_rays, paired_beauty)) =
            self.last_dispatch
        {
            if !paired_beauty && beauty_strip_rays > 0 {
                gpu.schedule.record_hang(
                    crate::gpu_schedule::WorkloadKind::Beauty,
                    scene_id,
                    beauty_strip_rays,
                );
            }
            if self.viewport && aov_strip_rays > 0 {
                gpu.schedule.record_hang(
                    crate::gpu_schedule::WorkloadKind::SurfaceAov,
                    scene_id,
                    aov_strip_rays,
                );
            }
        }
        // The producer advanced both the jitter and the path sequence when it
        // submitted the frame. Replay that exact input with fresh GPU storage.
        (self.sequence, self.next_sample) = self.last_start;
        self.reset();
    }
    pub(super) fn has_viewport_history(&self, scene_revision: u64) -> bool {
        self.viewport
            && self
                .history
                .previous_snapshot()
                .is_some_and(|frame| frame.metadata.scene_revision == scene_revision)
    }
    pub fn reject(&mut self) {
        self.prepared = None;
        if let Some(receipt) = self.pending.take() {
            let _ = self.history.reject(receipt.key());
        }
    }
    pub fn accept(&mut self) -> crate::Result<()> {
        if let Some(receipt) = self.pending.take() {
            self.history.accept_gpu(&receipt)?;
            self.continuation.accept();
        }
        Ok(())
    }
    pub fn reset(&mut self) {
        self.reject();
        self.history.invalidate(frame::ResetReason::Explicit);
        self.continuation = Default::default();
    }
    pub fn produce(
        &mut self,
        request: Request<'_>,
        mut preview: Option<(&mut Oidn3, Preview)>,
    ) -> crate::Result<Option<TemporalFrame>> {
        if let Some((preview, _)) = &mut preview
            && !preview.poll(self)?
        {
            return Ok(None);
        }
        let (mut snapshot, retained) =
            crate::context::temporal_query(request.context, request.viewport)?;
        let plan = if request.viewport
            && snapshot.beauty.is_none()
            && snapshot.can_queue
            && request.window.is_none()
        {
            self.continuation
                .request(&snapshot.gpu, request.size, request.camera.try_into()?)
        } else {
            Default::default()
        };
        let packet = plan.packet(|mode| {
            retained.target_with_reflections(
                request.settings,
                request.size,
                request.quality,
                request.alpha,
                snapshot.hwrt_shader,
                request.camera,
                &snapshot.gpu.loss,
                if request.viewport {
                    crate::scene::TargetInputs::ViewportFrame
                } else {
                    crate::scene::TargetInputs::Independent
                },
                false,
                false,
                request.window,
                mode,
            )
        })?;
        snapshot.continuation = crate::continuation::prepare(packet.volume, packet.scratch)?;
        let source = packet.shader.ok_or("Missing temporal frame shader")?;
        let compile =
            self.producer.is_none() || self.source != source || self.viewport != request.viewport;
        snapshot.recovering = request.recovering;
        if let Some((preview, mode)) = preview {
            let (Preview::Warm(display) | Preview::Capture(display)) = mode;
            let key = (request.context, request.size, display);
            preview.requested = Some((request.scene_revision, key));
            if compile || preview.ready != Some(key) {
                preview.start(snapshot, source, compile, key)?;
                return Ok(None);
            }
            if matches!(mode, Preview::Warm(_)) {
                return Ok(None);
            }
            snapshot.preview = true;
        } else if compile {
            self.producer = Some(frame::FrameProducer::new_snapshot(
                &snapshot,
                source.clone(),
                request.viewport,
            )?);
            self.source = source;
            self.viewport = request.viewport;
        }
        self.history.resize(request.size);
        self.history.reproject_edits = request.reproject_edits;
        let camera_values: Vec<_> = bytemuck::pod_collect_to_vec::<u8, f32>(&packet.camera);
        let raw = Camera::from_bytes(request.camera).ok_or("Invalid temporal camera")?;
        let world = glam::Mat4::from_cols_slice(&camera_values[16..32]);
        let view = world.inverse();
        // Removing a translated view from the already rounded FP32 inverse VP
        // loses precision, especially with small near planes. Pack the same
        // lens with an identity view through the shared camera implementation.
        // Cache it across ordinary camera movement; do not duplicate TS math.
        let full_size = request
            .window
            .map_or(request.size, |window| [window.raster[2], window.raster[3]]);
        let mut lens = raw;
        lens.world_matrix = glam::Mat4::IDENTITY.to_cols_array();
        if self
            .projection
            .as_ref()
            .is_none_or(|(camera, size, _)| *camera != lens || *size != full_size)
        {
            let packed =
                crate::scene::prepare_camera(&lens.to_bytes(), full_size[0], full_size[1])?;
            let values: Vec<_> = bytemuck::pod_collect_to_vec::<u8, f32>(&packed[..64]);
            self.projection = Some((lens, full_size, glam::Mat4::from_cols_slice(&values)));
        }
        let mut projection_inverse = self.projection.as_ref().unwrap().2;
        if let Some(window) = request.window {
            projection_inverse *= window.local_to_full_clip();
        }
        let camera = frame::CameraSnapshot {
            view: view.to_cols_array(),
            projection: projection_inverse.inverse().to_cols_array(),
            view_inverse: world.to_cols_array(),
            projection_inverse: projection_inverse.to_cols_array(),
            near: raw.near_clip,
            far: raw.far_clip,
            kind: if raw.projection == 0 {
                frame::Projection::Perspective
            } else {
                frame::Projection::Orthographic
            },
            aperture_radius: camera_values[32],
        };
        let sample_index = if snapshot.beauty.is_some() {
            request.settings.sample_sequence_offset
        } else {
            request.sequence_offset.unwrap_or(self.next_sample)
        };
        let next_sample = sample_index
            .checked_add(request.samples)
            .ok_or("Temporal sample sequence exhausted")?;
        let jitter_pixels = if snapshot.beauty.is_some() {
            // The main raster already samples within each pixel. There is no
            // additional frame-wide offset to undo in motion or reconstruction.
            [0.; 2]
        } else if request.samples == 1 {
            [
                halton(self.sequence + 1, 2) - 0.5,
                halton(self.sequence + 1, 3) - 0.5,
            ]
        } else {
            let policy = crate::postprocess::sources()?;
            if request.samples <= policy.viewport_jitter_max_samples {
                let jitter =
                    policy.viewport_jitter[self.sequence as usize % policy.viewport_jitter.len()];
                [jitter[0], -jitter[1]]
            } else {
                [0.; 2]
            }
        };
        let metadata = frame::FrameMetadata {
            scene_revision: request.scene_revision,
            camera_revision: request.camera_revision,
            seed: request.settings.seed,
            sample_index,
            sample_count: request.samples,
            jitter_pixels,
            input_extent: request.size,
            output_extent: request.size,
            camera,
            delta_seconds: self
                .last
                .map_or(1. / 60., |t| t.elapsed().as_secs_f32().max(1e-6)),
            pre_exposure: 1.,
            capabilities: Default::default(),
        };
        let words = retained
            .aov_metadata_for(
                request.camera,
                request.size,
                // The OIDN viewport reprojects deformed triangles with the previous
                // vertices. The independent custom filter path uses rigid motion.
                request.viewport,
                request.window,
                Default::default(),
            )?
            .into_full_words()?;
        // Reprojection already excludes objects whose topology no longer matches.
        if !request.reproject_edits
            && let Some(previous) = self.history.previous_snapshot()
        {
            let old = &previous.geometry.aov_words;
            let mut topology = std::collections::HashMap::new();
            if old.len() >= 52 {
                for o in (52..old[16] as usize).step_by(24) {
                    topology.insert((old[o], old[o + 1]), (old[o + 20], old[o + 22]));
                }
            }
            if (52..words[16] as usize).step_by(24).any(|o| {
                topology
                    .get(&(words[o], words[o + 1]))
                    .is_some_and(|v| *v != (words[o + 20], words[o + 22]))
            }) {
                self.history.invalidate(frame::ResetReason::TopologyChanged);
            }
        }
        let geometry = frame::GeometrySnapshot {
            aov_words: words,
            ..Default::default()
        };
        let (frame, dependency) = self.producer.as_ref().unwrap().produce_snapshot(
            &snapshot,
            &mut self.history,
            metadata,
            geometry,
            &packet.camera,
            &packet.trace,
            request.window,
            request.aov_samples,
        )?;
        let receipt = self
            .history
            .submit_pending(&snapshot.gpu, dependency, |_| {
                Ok(frame::EvaluatedCommands {
                    native: vec![],
                    consumer: vec![],
                })
            })?;
        let raster = crate::sampling_batch::dispatch::Raster::new(
            snapshot.gpu.info.backend,
            request.size,
            crate::layout::continuation::EDGE as u32,
        );
        let beauty_sweep = snapshot.gpu.schedule.raster_sweep(
            crate::gpu_schedule::WorkloadKind::Beauty,
            snapshot.scene_id,
            snapshot.recovering,
            snapshot.preview,
        );
        let aov_sweep = snapshot.gpu.schedule.raster_sweep(
            crate::gpu_schedule::WorkloadKind::SurfaceAov,
            snapshot.scene_id,
            snapshot.recovering,
            snapshot.preview,
        );
        self.last_start = (self.sequence, self.next_sample);
        self.last_dispatch = Some((
            snapshot.scene_id,
            raster.max_strip_rays(beauty_sweep),
            raster.max_strip_rays(aov_sweep),
            snapshot.beauty.is_some(),
        ));
        self.continuation
            .submitted(plan, snapshot.continuation.take());
        self.pending = Some(receipt);
        self.sequence = self
            .sequence
            .checked_add(1)
            .ok_or("Temporal sample sequence exhausted")?;
        self.next_sample = next_sample;
        self.last = Some(Instant::now());
        Ok(Some(TemporalFrame {
            frame,
            display_metadata: crate::display::Metadata::from_trace(&packet.trace),
        }))
    }
}
fn halton(mut index: u32, base: u32) -> f32 {
    let mut value = 0.;
    let mut scale = 1.;
    while index > 0 {
        scale /= base as f32;
        value += scale * (index % base) as f32;
        index /= base;
    }
    value
}

pub use crate::denoiser_inputs::FramePixelRecord as TemporalPixelRecord;
pub use crate::denoiser_inputs::validity as temporal_validity;

// Interactive renders can keep tracing ordinary previews while the first
// jittered pipeline and OIDN workspace compile. Only one preparation per
// filter may own the workspace, even across rapid camera and resize events.
type PreviewKey = (u64, [u32; 2], [u32; 2]);
struct Prepared {
    key: PreviewKey,
    producer: Option<(String, frame::FrameProducer)>,
}

pub(super) struct Oidn3 {
    pub repeats: u32,
    pub last_preview: Option<(u64, u64)>,
    pub cut: u64,
    pub filter: Arc<Oidn3TemporalDenoiser>,
    gpu: crate::GpuDevice,
    pub started: Option<Instant>,
    ready: Option<PreviewKey>,
    requested: Option<(u64, PreviewKey)>,
    pending: Option<std::sync::mpsc::Receiver<std::result::Result<Prepared, String>>>,
}
impl Oidn3 {
    pub fn new(filter: Arc<Oidn3TemporalDenoiser>, gpu: crate::GpuDevice, cut: u64) -> Box<Self> {
        Box::new(Self {
            cut,
            repeats: 0,
            last_preview: None,
            filter,
            gpu,
            ready: None,
            requested: None,
            pending: None,
            started: None,
        })
    }

    pub fn cancel(&mut self, status: Option<&DenoiseFrameStatus>) {
        // No further render ticks are guaranteed after cancellation or shutdown.
        if self.started.take().is_some()
            && let Some(status) = status
            && !status.is_retired()
        {
            let status = status.clone();
            let gpu = self.gpu.clone();
            std::thread::spawn(move || status.maintain_retirement(&gpu));
        }
    }

    pub(super) fn cold(&self, scene: u64, context: u64, size: [u32; 2], display: [u32; 2]) -> bool {
        self.requested != Some((scene, (context, size, display)))
    }

    pub(super) fn poll(&mut self, state: &mut State) -> crate::Result<bool> {
        use std::sync::mpsc::TryRecvError;
        let Some(rx) = &self.pending else {
            return Ok(true);
        };
        let result = match rx.try_recv() {
            Err(TryRecvError::Empty) => return Ok(false),
            Err(TryRecvError::Disconnected) => Err("Temporal preparation stopped".to_string()),
            Ok(result) => result,
        };
        self.pending = None;
        let prepared = result?;
        if let Some((source, producer)) = prepared.producer {
            state.source = source;
            state.producer = Some(producer);
            state.viewport = true;
        }
        self.ready = Some(prepared.key);
        Ok(true)
    }

    fn start(
        &mut self,
        scene: frame::ProducerScene,
        source: String,
        compile: bool,
        key: PreviewKey,
    ) -> crate::Result<()> {
        let (tx, rx) = std::sync::mpsc::channel();
        let filter = self.filter.clone();
        std::thread::Builder::new()
            .name("MuTracer temporal preview".into())
            .spawn(move || {
                let prepare = || -> crate::Result<Prepared> {
                    let producer = if compile {
                        let pipeline =
                            frame::FrameProducer::new_snapshot(&scene, source.clone(), true)?;
                        Some((source, pipeline))
                    } else {
                        None
                    };
                    filter.prepare_preview(&scene.gpu, key.0, key.1, key.2)?;
                    Ok(Prepared { key, producer })
                };
                let _ = tx.send(prepare().map_err(|e| e.to_string()));
            })?;
        self.pending = Some(rx);
        Ok(())
    }
}
