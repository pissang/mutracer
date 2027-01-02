//! Symmetric offline temporal reconstruction.
mod gpu;
mod lighting;
mod plan;
mod prepare;
mod request;
mod revisions;
mod stability;
mod storage;
use storage::Storage;
mod supplement;
mod window;
use self::gpu::{Passes, Resource};
pub use self::plan::{
    HistoryInvalidation, HistoryRadius, MotionBlur, TemporalOptions, TemporalPlan,
};
pub use self::request::{
    DEFAULT_TEMPORAL_STRENGTH, REFLECTION_MOTION_ROUGHNESS, ReflectionMotionRequest,
    TemporalRequest, TemporalWindows,
};
pub(super) use self::revisions::{Metadata, has_emission_step, scene_emissions, scene_revisions};
use super::{ConvergeOptions, ConvergeResult, DisplaySettings, Engine, Image, Render, Status};
use crate::{GpuDevice, Result};
use std::{
    collections::{BTreeMap, VecDeque},
    path::PathBuf,
    sync::Arc,
};
use window::replay_compute;

/// Optional GPU spatial filter for the windowed scene-linear color and current-frame guides.
/// All buffers are top row first, RGBA32F. Write the result before returning.
pub trait OfflineSpatialFilter {
    fn denoise(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        size: [u32; 2],
        color: &wgpu::Buffer,
        albedo: &wgpu::Buffer,
        normal: &wgpu::Buffer,
        output: &wgpu::Buffer,
    ) -> Result<()>;
}
/// Filter run after the history window. OIDN accepts the path to the HDR TZA file.
pub enum TemporalSpatial {
    Oidn(Option<PathBuf>),
    Custom(Box<dyn OfflineSpatialFilter>),
    None,
}
/// Finished frame. Pixels and GPU buffers remain valid until the frame is dropped.
pub struct OfflineFrame {
    pub index: u32,
    /// Linear multiplier applied during OIDN display composition.
    pub actual_exposure: f32,
    size: [u32; 2],
    region: Option<super::RenderRegion>,
    gpu: GpuDevice,
    accumulated: Resource,
    denoised: Resource,
    codes: bool,
}
impl OfflineFrame {
    /// Reads top-row-first linear RGBA32F. Select accumulated for pre-spatial HDR.
    pub fn read_pixels(&self, accumulated: bool) -> Result<Image> {
        let buffer = if accumulated {
            &self.accumulated
        } else {
            &self.denoised
        };
        let bytes = super::checked_gpu(&self.gpu, "temporal frame readback", || {
            self.gpu
                .queue
                .read_buffer(&self.gpu.device, buffer.buffer().slice(..))
        })?;
        let mut data: Vec<f32> = bytemuck::pod_collect_to_vec(&bytes);
        if !accumulated && self.codes {
            for pixel in data.chunks_exact_mut(4) {
                for v in &mut pixel[..3] {
                    // Scene-linear snapshots use the signed, extended sRGB transfer.
                    let s = v.abs() / 255.;
                    *v = if s <= 0.04045 {
                        *v / 255. / 12.92
                    } else {
                        v.signum() * ((s + 0.055) / 1.055).powf(2.4)
                    };
                }
                pixel[3] /= 255.;
            }
        }
        Ok(Image {
            width: self.size[0],
            height: self.size[1],
            data,
            id_data: None,
        }
        .crop(self.region))
    }
}
pub(super) struct Capture {
    pub metadata: Metadata,
    pub raw: bool,
    pub reflections: Option<(wgpu::Buffer, wgpu::Buffer)>,
    pub check_camera: bool,
    pub size: [u32; 2],
    pub window: Option<super::RenderWindow>,
    pub samples: u32,
    pub sample_tiles: Option<super::render::OfflineSampleTiles>,
    pub camera: [f32; 20],
    pub display: DisplaySettings,
    pub guides: [wgpu::Buffer; 9],
}
enum PostInput<'a> {
    Display,
    Scene,
    BottomUpHdr(&'a Resource, u32),
}
struct State {
    camera: Option<stability::Camera>,
    intervals: Vec<[u32; 2]>,
    frame: u32,
    epoch: u64,
    continuous_motion: bool,
    post_distance: f64,
    background: crate::display::Metadata,
    lighting_revision: u64,
    samples: u32,
    /// Base count that sample tiles and supplements are relative to.
    base: u32,
    display: DisplaySettings,
    revisions: Vec<[u32; 2]>,
    custom: Option<[Resource; 2]>,
    accumulated: Option<Resource>,
    spatial: Option<Resource>,
    /// Center-only supplement entries and their count.
    supplement: Option<(Resource, u32)>,
}

impl State {
    fn display_step(&self, mut next: DisplaySettings) -> f64 {
        let a = self.display.tone_mapping_exposure;
        let b = next.tone_mapping_exposure;
        next.tone_mapping_exposure = a;
        if self.display != next {
            1.
        } else if a == b {
            0.
        } else if a > 0. && b > 0. {
            (f64::from(a) - f64::from(b)).abs() / f64::from(a.max(b))
        } else {
            1.
        }
    }

    // Match FrameHistory.canReusePost, including exposure reversals.
    fn can_reuse_post(&self, other: &Self) -> bool {
        (self.post_distance - other.post_distance).abs() < 1. / 255.
    }
}
/// Pixels selected for supplemental samples in the newest pushed frame.
#[doc(hidden)]
pub struct SupplementNeed {
    /// Packed `x | y << 12 | samples << 24`, in an order without meaning.
    pub pixels: Vec<u32>,
    /// Past frames of the same history epoch that the estimate used.
    pub past_frames: u32,
}
/// Builtin temporal window. Call [Self::begin] before rendering the first input.
pub struct TemporalDenoiser {
    engine: Engine,
    options: TemporalOptions,
    spatial: TemporalSpatial,
    pub(super) frame_count: Option<u32>,
    planar_reflections: bool,
    supplement: bool,
    supplement_goal: f32,
    supplement_cap: u32,
    supplement_radius: u32,
    /// Fraction of the previous frame's counts that a surface keeps.
    supplement_hold: f32,
    /// Newest frame whose counts the hold buffers store.
    supplement_held: Option<u32>,
    /// Estimate the past half on every second pixel in each direction.
    supplement_sparse: bool,
    passes: Option<Passes>,
    raster_window: Option<super::RenderWindow>,
    oidn: Option<crate::oidn_webgpu::Denoiser>,
    meter: super::exposure::Meter,
    display: Option<crate::display::Display>,
    frames: BTreeMap<u32, State>,
    finished: VecDeque<OfflineFrame>,
    count: u32,
    window: u32,
    post: u32,
    surfaces: stability::Surfaces,
    lights: lighting::LightPath,
    output: u32,
    epoch: u64,
    previous: Option<(u32, u64, u64)>,
    previous_lighting: Option<u64>,
    previous_emissions: BTreeMap<u32, [f32; 3]>,
    lighting_revision: u64,
    flushing: bool,
    failed: bool,
}
impl TemporalDenoiser {
    /// Surface outputs required on every converged input render.
    pub const AOVS: u32 = 4 | 32 | 64 | 512 | 1024 | 2048;
    /// Creates an empty shot. Resources are allocated on the first push.
    pub fn new(
        engine: &Engine,
        options: TemporalOptions,
        spatial: TemporalSpatial,
    ) -> Result<Self> {
        options.validate()?;
        let mut options = options;
        if options.stabilization_radius > 0 && !matches!(spatial, TemporalSpatial::Oidn(_)) {
            // Explicit research radii still require OIDN. A public strength
            // request can always keep its main and short windows instead.
            if options.requested_strength.is_none() {
                return Err("stabilizationRadius requires offline OIDN".into());
            }
            options.stabilization_radius = 0;
        }
        Ok(Self {
            engine: engine.clone(),
            options,
            spatial,
            frame_count: None,
            planar_reflections: false,
            supplement: false,
            supplement_goal: 0.,
            supplement_cap: 0,
            supplement_radius: 0,
            supplement_hold: 0.,
            supplement_held: None,
            supplement_sparse: false,
            passes: None,
            raster_window: None,
            oidn: None,
            meter: Default::default(),
            display: None,
            frames: Default::default(),
            finished: Default::default(),
            count: 0,
            window: 0,
            post: 0,
            surfaces: Default::default(),
            lights: Default::default(),
            output: 0,
            epoch: 0,
            previous: None,
            previous_lighting: None,
            previous_emissions: BTreeMap::new(),
            lighting_revision: 0,
            flushing: false,
            failed: false,
        })
    }
    /// Select tangent-plane reflection reprojection for a controlled comparison.
    #[doc(hidden)]
    pub fn experimental_planar_reflections(&mut self, enabled: bool) -> Result<()> {
        if self.passes.is_some() {
            return Err("Set reflection projection before pushing frames".into());
        }
        self.planar_reflections = enabled;
        Ok(())
    }
    /// Resolved options before budget and device limits. Use [Self::plan] for
    /// the effective windows after the first push.
    pub fn options(&self) -> TemporalOptions {
        self.options
    }
    /// Effective plan after the first push.
    pub fn plan(&self) -> Option<TemporalPlan> {
        self.passes.as_ref().map(|p| p.plan)
    }
    /// Required future frames. Before first push this uses the requested radii.
    pub fn latency(&self) -> u32 {
        self.plan()
            .unwrap_or_else(|| self.options.requested())
            .latency()
    }
    /// Marks a boundary before the next input, preserving pending output.
    pub(super) fn cut(&mut self) {
        self.epoch += 1;
    }
    #[cfg(test)]
    pub(super) fn converge(
        &self,
        render: &Render,
        options: ConvergeOptions,
    ) -> super::Result<ConvergeResult> {
        let oidn = self.guide_rule(render)?;
        render.converge_inner(options, None, Some(oidn), false)
    }

    #[doc(hidden)]
    pub fn experimental_converge_tiles(
        &self,
        render: &Render,
        options: ConvergeOptions,
        tiles: Vec<u32>,
    ) -> super::Result<ConvergeResult> {
        let oidn = self.guide_rule(render)?;
        render.converge_tiles(options, tiles, Some(oidn))
    }

    #[doc(hidden)]
    pub fn experimental_converge_pixels(
        &self,
        render: &Render,
        options: ConvergeOptions,
        base: u32,
        targets: Vec<u32>,
        compact: bool,
    ) -> super::Result<ConvergeResult> {
        let oidn = self.guide_rule(render)?;
        render.converge_pixels(options, base, targets, compact, Some(oidn))
    }

    pub(super) fn guide_rule(&self, render: &Render) -> super::Result<bool> {
        if !Arc::ptr_eq(&self.engine.inner, &render.engine().inner) {
            return Err(super::error(
                Status::InvalidArgument,
                "Temporal convergence needs a render on the same engine",
            ));
        }
        Ok(matches!(self.spatial, TemporalSpatial::Oidn(_)))
    }

    pub(super) fn push(&mut self, index: u32, render: &Render) -> Result<()> {
        self.check_push()?;
        let capture = super::checked_gpu(&self.engine.inner.gpu, "temporal input capture", || {
            render.offline_capture(
                &self.engine,
                self.options.history_invalidation == HistoryInvalidation::Auto,
                self.options.reflection_motion,
                self.plan().map_or(self.options.stabilization_radius, |p| {
                    p.stabilization_radius
                }) > 0,
            )
        })?;
        self.push_capture(index, capture)
    }
    fn check_push(&self) -> Result<()> {
        if self.failed {
            return Err("Recreate the temporal denoiser after a failed frame".into());
        }
        if self.flushing {
            return Err("Finish flushing before pushing".into());
        }
        if self.frame_count.is_some_and(|n| self.count >= n) {
            return Err("Temporal input exceeds the declared frame count".into());
        }
        if self.finished.len() >= 4 {
            return Err("Drain temporal output before pushing another frame".into());
        }
        Ok(())
    }
    pub(super) fn push_capture(&mut self, index: u32, capture: Capture) -> Result<()> {
        self.check_push()?;
        let gpu = self.engine.inner.gpu.clone();
        let ready = self.finished.len();
        let result = super::checked_gpu(&gpu, "temporal window", || {
            self.insert_capture(index, capture)
        });
        if result.is_err() {
            self.finished.truncate(ready);
        } else {
            self.failed = false;
        }
        result
    }

    fn insert_capture(&mut self, index: u32, capture: Capture) -> Result<()> {
        if self.count > 0 && self.raster_window != capture.window {
            return Err("Temporal frame region changed within a shot".into());
        }
        if capture.window.is_some() && self.supplement {
            return Err("Supplemental sampling requires full-frame temporal capture".into());
        }
        let off_axis = capture
            .window
            .is_some_and(|w| w.size != [w.raster[2], w.raster[3]]);
        let metadata = capture.metadata;
        self.prepare(
            capture.size,
            metadata.bounds,
            metadata.revisions.len(),
            metadata.stability.as_ref().map_or(0, |(scene, _)| {
                lighting::word(scene, crate::layout::header::MESH_COUNT)
            }),
            capture.sample_tiles.as_ref().map_or(0, |plan| plan.tile),
            off_axis,
        )?;
        self.failed = true;
        self.raster_window = capture.window;
        let p = self.passes.as_ref().unwrap();
        let i = self.count;
        let base = capture
            .sample_tiles
            .as_ref()
            .map_or(capture.samples, |plan| plan.base);
        if let Some(plan) = capture.sample_tiles {
            p.store_sample_tiles(i, plan.base, &plan.counts);
        }
        let mut guides = capture.guides.map(Resource::Buffer);
        let raw_albedo = (p.reflection_motion() && capture.raw)
            .then(|| Resource::Buffer(guides[3].buffer().clone()));
        if capture.raw {
            let [hdr, albedo, normal] = ["Color", "Albedo", "Normal"].map(|s| p.alloc(s, p.bytes));
            let [w, h] = p.size;
            let sky = metadata.background.backdrop().map(f32::to_bits);
            p.image_pass(
                "resolve",
                &[w, h, 0, 0, sky[0], sky[1], sky[2], sky[3]],
                &[&guides[4], &guides[3], &guides[7], &hdr, &albedo, &normal],
            );
            guides[4] = hdr;
            guides[3] = albedo;
            guides[7] = normal;
        }
        let auto = self.options.history_invalidation == HistoryInvalidation::Auto;
        let revisions = if auto { metadata.revisions } else { Vec::new() };
        p.capture(i, &guides, &capture.camera, &revisions, capture.raw);
        if p.reflection_motion() {
            let (radiance, records) = capture
                .reflections
                .ok_or("Missing offline reflection capture")?;
            p.capture_reflections(
                i,
                capture.samples,
                radiance,
                records,
                raw_albedo
                    .as_ref()
                    .ok_or("Reflection capture requires raw guides")?,
                &guides[4],
            );
        }
        if let Some((previous, scene, epoch)) = self.previous {
            if previous.checked_add(1) != Some(index)
                || auto
                    && (scene != metadata.scene_key
                        || capture.check_camera
                            && epoch == self.epoch
                            && p.plan.max > 0
                            && p.camera_cut(i, &guides[8])?)
            {
                self.epoch += 1;
            }
        }
        let mut camera = None;
        let mut intervals = Vec::new();
        let emission_step =
            auto && has_emission_step(&self.previous_emissions, &metadata.emissions);
        let mut changed =
            auto && (self.previous_lighting != Some(metadata.lighting_key) || emission_step);
        if p.plan.stabilization_radius > 0 {
            let (scene, linear) = metadata
                .stability
                .ok_or("Missing stationary surface inputs")?;
            camera = Some(linear);
            changed = !self.lights.record(
                i,
                self.epoch,
                &scene,
                metadata.lighting_key,
                &metadata.emissions,
                emission_step,
            );
            intervals = self.surfaces.capture(scene);
        }
        if auto {
            self.lighting_revision += u64::from(changed);
            self.previous_lighting = Some(metadata.lighting_key);
            self.previous_emissions = metadata.emissions;
        }
        // The previous state can leave the ring before this frame is published.
        let continuous_motion = self
            .previous
            .is_some_and(|(_, _, epoch)| epoch == self.epoch);
        self.previous = Some((index, metadata.scene_key, self.epoch));
        let custom = matches!(self.spatial, TemporalSpatial::Custom(_))
            .then(|| [3, 7].map(|k| Resource::Buffer(guides[k].buffer().clone())));
        // Stabilized OIDN stays in HDR through both temporal windows.
        let post_distance = self
            .frames
            .values()
            .next_back()
            .filter(|prev| prev.epoch == self.epoch)
            .map_or(f64::from(i), |prev| {
                prev.post_distance
                    + if self.oidn.is_some() && p.plan.stabilization_radius == 0 {
                        prev.display_step(capture.display)
                    } else {
                        0.
                    }
            });
        self.frames.insert(
            i,
            State {
                camera,
                intervals,
                frame: index,
                epoch: self.epoch,
                continuous_motion,
                post_distance,
                background: metadata.background,
                lighting_revision: self.lighting_revision,
                samples: capture.samples,
                base,
                display: capture.display,
                revisions,
                custom,
                accumulated: None,
                spatial: None,
                supplement: None,
            },
        );
        self.count += 1;
        self.process(false)
    }
    fn neighbors(&self, i: u32, count: u32, radius: u32) -> Vec<u32> {
        (1..=radius)
            .flat_map(|d| [i.checked_sub(d), i.checked_add(d)])
            .flatten()
            .filter(|&j| j < count && self.frames[&i].epoch == self.frames[&j].epoch)
            .collect()
    }
    fn reuse(&self, i: u32, j: u32) -> f64 {
        if self.plan().is_some_and(|p| p.stabilization_radius > 0) {
            self.lights.weight(i, j, false)
        } else {
            0.
        }
    }
    fn process(&mut self, flush: bool) -> Result<()> {
        let Some(plan) = self.plan() else {
            return Ok(());
        };
        let ready = if flush {
            self.count
        } else {
            self.count.saturating_sub(plan.max)
        };
        // Flush finishes one frame per call, so the tail is paced like the
        // stream instead of arriving in bursts of the queue capacity.
        let capacity = if flush { 1 } else { 4 };
        while self.window < ready && self.finished.len() < capacity {
            let i = self.window;
            self.process_window(i, plan)?;
            self.window += 1;
            self.publish(
                self.window.saturating_sub(plan.post_radius),
                capacity,
                false,
            )?;
        }
        if flush && self.window == self.count {
            self.publish(plan.ready_count(self.count, true), capacity, true)?;
        }
        Ok(())
    }
    fn reconstruct(&self, i: u32) -> Result<()> {
        let p = self.passes.as_ref().unwrap();
        let current = &self.frames[&i].revisions;
        let neighbors = self
            .neighbors(i, self.window, p.plan.post_radius)
            .into_iter()
            .filter(|j| self.frames[&i].can_reuse_post(&self.frames[j]))
            .filter_map(|j| {
                let confidence =
                    if self.frames[&i].lighting_revision == self.frames[&j].lighting_revision {
                        0.
                    } else {
                        let w = self.reuse(i, j);
                        if w == 0. {
                            return None;
                        }
                        w as f32
                    };
                let old = &self.frames[&j].revisions;
                let changed = current
                    .iter()
                    .filter(|row| {
                        old.binary_search_by_key(&row[0], |x| x[0])
                            .ok()
                            .is_none_or(|k| old[k][1] != row[1])
                    })
                    .map(|r| r[0])
                    .collect();
                Some((j, changed, confidence))
            })
            .collect::<Vec<_>>();
        p.post(
            i,
            &neighbors,
            self.options.stabilize_sparkle,
            self.frames[&i].frame,
        )?;
        if p.plan.stabilization_radius > 0 {
            p.store_stability(i, &self.frames[&i].intervals);
        }
        Ok(())
    }
    fn motion_sides(&self, i: u32) -> Option<[bool; 2]> {
        if !self.options.motion_blur.enabled() {
            return None;
        }
        let past = self.frames[&i].continuous_motion;
        let future = self
            .frames
            .get(&(i + 1))
            .is_some_and(|next| next.continuous_motion);
        (past || future).then_some([past, future])
    }

    fn finish_color(&mut self, i: u32, motion: Option<[bool; 2]>, codes: bool) -> Result<Resource> {
        let p = self.passes.as_ref().unwrap();
        let spatial = self.frames.get_mut(&i).unwrap().spatial.take();
        if motion.is_none() && !codes {
            return Ok(spatial.unwrap());
        }
        // Without a spatial filter, the input may alias accumulated HDR.
        let mut color = spatial.as_ref().unwrap_or_else(|| &p["postOutput"]);
        if let Some(sides) = motion {
            color = p.blur(i, sides, color, codes)?;
        }
        let out = p.alloc("Finished temporal frame", p.bytes);
        p.copy(color, &out);
        Ok(out)
    }

    fn publish(&mut self, ready: u32, capacity: usize, end: bool) -> Result<()> {
        let plan = self.plan().unwrap();
        while self.finished.len() < capacity
            && (self.post < ready || end && self.output < self.post)
        {
            if self.post < ready {
                if plan.post_radius > 0 {
                    replay_compute(&self.engine.inner.gpu, "temporal post", || {
                        self.reconstruct(self.post)
                    })?;
                    self.frames.get_mut(&self.post).unwrap().intervals = Vec::new();
                }
                self.post += 1;
            }
            // Even a short shot must store all available future post images before resolving.
            if self.output + plan.stabilization_radius >= self.post && (!end || self.post < ready) {
                continue;
            }
            let i = self.output;
            let codes = plan.post_radius > 0 && plan.stabilization_radius == 0;
            let motion = self.motion_sides(i);
            let denoised = if plan.stabilization_radius > 0 {
                self.finish_stabilized(i, motion)?
            } else {
                self.finish_color(i, motion, codes)?
            };
            let p = self.passes.as_ref().unwrap();
            let f = self.frames.get_mut(&i).unwrap();
            self.finished.push_back(OfflineFrame {
                index: f.frame,
                actual_exposure: f.display.tone_mapping_exposure,
                size: p.size,
                region: self.raster_window.map(|w| w.crop),
                gpu: p.gpu.clone(),
                accumulated: f.accumulated.take().unwrap(),
                denoised,
                codes,
            });
            self.output += 1;
            let keep = self
                .output
                .saturating_sub(plan.stabilization_radius)
                .min(self.post.saturating_sub(plan.post_radius))
                .min(self.window.saturating_sub(plan.max));
            self.frames.retain(|index, _| *index >= keep);
            self.lights.discard_before(keep);
        }
        Ok(())
    }
    /// Removes the oldest ready frame without advancing the shot.
    pub(super) fn drain(&mut self) -> Option<OfflineFrame> {
        self.finished.pop_front()
    }
    /// Finishes the shot with truncated windows. Call until None before reusing the denoiser.
    pub(super) fn flush(&mut self) -> Result<Option<OfflineFrame>> {
        if self.failed {
            return Err("Recreate the temporal denoiser after a failed frame".into());
        }
        self.flushing = true;
        if self.finished.is_empty() {
            self.failed = true;
            let gpu = self.engine.inner.gpu.clone();
            if let Err(error) = super::checked_gpu(&gpu, "temporal flush", || self.process(true)) {
                self.finished.clear();
                return Err(error);
            }
            self.failed = false;
        }
        if let Some(f) = self.drain() {
            return Ok(Some(f));
        }
        self.count = 0;
        self.window = 0;
        self.post = 0;
        self.surfaces = Default::default();
        self.lights = Default::default();
        self.output = 0;
        self.frames.clear();
        self.previous = None;
        self.previous_lighting = None;
        self.previous_emissions.clear();
        self.lighting_revision = 0;
        self.flushing = false;
        self.epoch = 0;
        self.passes = None;
        self.raster_window = None;
        self.meter.reset();
        self.display = None;
        self.oidn = None;
        Ok(None)
    }
}

#[cfg(test)]
mod tests;
