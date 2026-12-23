use super::{Display, DisplaySettings};
use crate::{GpuDevice, Result};
use wgpu::util::DeviceExt;

/// Histogram weighting in screen space.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Metering {
    Average,
    #[default]
    CenterWeighted,
    Focus,
}

/// Automatic offset relative to the manual linear exposure.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct AutoExposure {
    /// Default center weighted.
    pub metering: Metering,
    /// Normalized coordinates from top left. Default center.
    pub focus_point: [f32; 2],
    /// Bias in stops. Default 0.
    pub compensation: f32,
    /// Minimum automatic offset in stops. Default -6.
    #[serde(rename = "minEV")]
    pub min_ev: f32,
    /// Maximum automatic offset in stops. Default 6.
    #[serde(rename = "maxEV")]
    pub max_ev: f32,
    /// Darkening speed in EV/s. Default 3.
    pub speed_up: f32,
    /// Brightening speed in EV/s. Default 1.5.
    pub speed_down: f32,
    /// Highlight protection from 0 to 1. Default 0.5.
    pub highlight_protection: f32,
    /// Hold the automatic offset after initialization. Default false.
    pub locked: bool,
    /// Timeline seconds. Default wall clock for interactive display, index / 24 for temporal output.
    #[serde(skip)]
    pub time: Option<f64>,
}
impl Default for AutoExposure {
    fn default() -> Self {
        Self {
            metering: Metering::CenterWeighted,
            focus_point: [0.5; 2],
            compensation: 0.,
            min_ev: -6.,
            max_ev: 6.,
            speed_up: 3.,
            speed_down: 1.5,
            highlight_protection: 0.5,
            locked: false,
            time: None,
        }
    }
}
impl AutoExposure {
    /// Check ranges, finite values and ordering of limits.
    pub fn is_valid(self) -> bool {
        [
            self.compensation,
            self.min_ev,
            self.max_ev,
            self.speed_up,
            self.speed_down,
        ]
        .iter()
        .all(|v| v.is_finite())
            && self.min_ev <= self.max_ev
            && self.speed_up >= 0.
            && self.speed_down >= 0.
            && self
                .focus_point
                .into_iter()
                .chain([self.highlight_protection])
                .all(|v| (0.0..=1.).contains(&v))
            && self.time.is_none_or(f64::is_finite)
    }
}

#[derive(Default)]
pub(super) struct Meter {
    pipelines: [Option<wgpu::ComputePipeline>; 2],
    last: Option<(u64, f64, f32)>,
    clock: Option<std::time::Instant>,
}
impl Meter {
    pub(super) fn reset(&mut self) {
        self.last = None;
    }
    pub(super) fn apply(
        &mut self,
        gpu: &GpuDevice,
        settings: &mut DisplaySettings,
        size: [u32; 2],
        hdr: &wgpu::Buffer,
        samples: u32,
        frame: Option<(u64, u32)>,
        depth: Option<(wgpu::Texture, f32)>,
    ) -> Result<()> {
        let Some(o) = settings.auto_exposure else {
            self.reset();
            return Ok(());
        };
        let epoch = frame.map_or(0, |f| f.0);
        let time = o.time.unwrap_or_else(|| {
            frame.map_or_else(
                || {
                    self.clock
                        .get_or_insert_with(std::time::Instant::now)
                        .elapsed()
                        .as_secs_f64()
                },
                |f| f.1 as f64 / 24.,
            )
        });
        let last = self.last.filter(|&(e, t, _)| e == epoch && t <= time);
        let ev = if let Some((_, _, ev)) = last.filter(|&(_, t, _)| o.locked || time == t) {
            ev
        } else {
            let device = &gpu.device;
            let variant = usize::from(depth.is_some());
            let pipeline = &mut self.pipelines[variant];
            if pipeline.is_none() {
                let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("Exposure histogram"),
                    source: wgpu::ShaderSource::Wgsl(
                        crate::postprocess::sources()?.exposure[variant]
                            .as_str()
                            .into(),
                    ),
                });
                *pipeline = Some(device.create_compute_pipeline(
                    &wgpu::ComputePipelineDescriptor {
                        label: Some("Exposure histogram"),
                        layout: None,
                        module: &module,
                        entry_point: Some("main"),
                        compilation_options: Default::default(),
                        cache: None,
                    },
                ));
            }
            let pipe = pipeline.as_ref().unwrap();
            let (point, falloff) = match o.metering {
                Metering::Average => ([0.5; 2], 0.),
                Metering::CenterWeighted => ([0.5; 2], 12.),
                Metering::Focus => (o.focus_point, 48.),
            };
            let (_, t, old) = last.unwrap_or((epoch, time, 0.));
            let params = [
                size[0] as f32,
                size[1] as f32,
                point[0],
                point[1],
                falloff,
                depth.as_ref().map_or(0., |(_, d)| *d),
                o.highlight_protection,
                o.compensation,
                o.min_ev,
                o.max_ev,
                old,
                o.speed_up,
                o.speed_down,
                (time - t) as f32,
                last.is_none() as u32 as f32,
                samples as f32,
            ];
            let data = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("Exposure"),
                contents: bytemuck::cast_slice(&params),
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            });
            let view = depth.map(|(t, _)| t.create_view(&Default::default()));
            let mut entries = vec![
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: hdr.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: data.as_entire_binding(),
                },
            ];
            if let Some(view) = &view {
                entries.push(wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(view),
                });
            }
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &pipe.get_bind_group_layout(0),
                entries: &entries,
            });
            let mut encoder = device.create_command_encoder(&Default::default());
            {
                let mut pass = encoder.begin_compute_pass(&Default::default());
                pass.set_pipeline(pipe);
                pass.set_bind_group(0, &group, &[]);
                pass.dispatch_workgroups(1, 1, 1);
            }
            gpu.queue.submit([encoder.finish()]);
            f32::from_ne_bytes(
                gpu.queue
                    .read_buffer(device, data.slice(40..44))?
                    .try_into()
                    .unwrap(),
            )
        };
        self.last = Some((epoch, time, ev));
        settings.tone_mapping_exposure *= ev.exp2();
        Ok(())
    }
}

impl Display {
    /// Current linear exposure multiplier, including the automatic offset.
    pub fn actual_exposure(&self) -> f32 {
        let state = self.engine.lock();
        state.display.settings.tone_mapping_exposure
            * state.display.meter.last.map_or(1., |(_, _, ev)| ev.exp2())
    }
    /// Initialize from the next image after a camera cut.
    pub fn reset_exposure(&self) {
        self.engine.lock().display.meter.reset();
    }
}

#[test]
#[ignore = "real GPU exposure sequence"]
fn display_parity_auto_exposure() {
    let gpu = GpuDevice::with_backend(0).unwrap();
    let table: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/display-order.json"
    ))
    .unwrap();
    let mut meter = Meter::default();
    for row in table["autoExposure"].as_array().unwrap() {
        let gray = row["gray"].as_f64().unwrap() as f32;
        let hdr = gpu
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: None,
                contents: bytemuck::cast_slice(&[gray, gray, gray, 1.]),
                usage: wgpu::BufferUsages::STORAGE,
            });
        let mut settings = DisplaySettings {
            tone_mapping_exposure: 2.,
            auto_exposure: Some(AutoExposure {
                time: row["seconds"].as_f64(),
                locked: row["locked"] == true,
                ..Default::default()
            }),
            ..Default::default()
        };
        meter
            .apply(
                &gpu,
                &mut settings,
                [1, 1],
                &hdr,
                1,
                Some(((row["cut"] == true) as u64, 0)),
                None,
            )
            .unwrap();
        assert!(
            ((settings.tone_mapping_exposure / 2.).log2() - row["ev"].as_f64().unwrap() as f32)
                .abs()
                < 0.002
        );
    }
}
