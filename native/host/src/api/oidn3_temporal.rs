//! Native OIDN 3 Temporal using the SDK's resident frame acceptance contract.
use super::{
    CancelToken, CustomDenoiser, DenoiseAcceptance, DenoiseFrameStatus, DenoiseInput,
    DenoiseInputMode, DenoiseOutput, TemporalGuide,
};
use oidn_webgpu::{
    PreparedViewport, ViewportKind, ViewportLayout, ViewportModel, ViewportOptions, ViewportParams,
    ViewportPixels,
};
use std::{path::PathBuf, sync::Mutex};
use wgpu::util::DeviceExt;

pub(super) const BACKEND_NAME: &str = "oidn3-temporal";

/// Reconstruction dimensions, resolved for each input frame.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Oidn3Upscale {
    /// Output at the tracing resolution (default).
    #[default]
    Input,
    /// Exact output dimensions, between 1 and 3 times each input dimension.
    Size([u32; 2]),
    /// Uniform scale, from 1 to 3.
    Scale(f32),
    /// Reconstruct to the engine display size, limited to 1–3×.
    Display,
}

impl Oidn3Upscale {
    pub(super) fn resolve(self, input: [u32; 2], display: [u32; 2]) -> Result<[u32; 2], String> {
        let output = match self {
            Self::Input => input,
            Self::Size(size) => size,
            Self::Display => std::array::from_fn(|axis| {
                display[axis].clamp(input[axis], input[axis].saturating_mul(3))
            }),
            Self::Scale(scale) if scale.is_finite() && (1.0..=3.0).contains(&scale) => {
                input.map(|edge| (edge as f32 * scale).round() as u32)
            }
            Self::Scale(_) => return Err("OIDN 3 scale must be between 1 and 3".into()),
        };
        if input.contains(&0)
            || (0..2).any(|i| output[i] < input[i] || output[i] > input[i].saturating_mul(3))
        {
            return Err("OIDN 3 output extent must be between 1 and 3 times the input".into());
        }
        Ok(output)
    }
}

/// GPU OIDN 3 Temporal options.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Oidn3TemporalOptions {
    /// Temporal TZA weights. Default: the bundled OIDN 3 Temporal model.
    pub weights: Option<PathBuf>,
    /// Output size, default input resolution.
    pub upscale: Oidn3Upscale,
}

mod detail;

struct Workspace {
    device: wgpu::Device,
    target: u64,
    prepared: PreparedViewport,
    pack: wgpu::ComputePipeline,
    unpack: wgpu::ComputePipeline,
    previous: Option<DenoiseFrameStatus>,
    detail: Option<detail::History>,
}

/// A resident past-only OIDN 3 Temporal filter. Give each render its own
/// filter; the renderer supplies GPU-resident temporal guides.
pub struct Oidn3TemporalDenoiser {
    model: ViewportModel,
    pub(super) options: Oidn3TemporalOptions,
    workspace: Mutex<Option<Workspace>>,
}
impl Oidn3TemporalDenoiser {
    pub fn new(options: Oidn3TemporalOptions) -> crate::Result<Self> {
        let bytes = match &options.weights {
            Some(path) => std::fs::read(path)?,
            None => {
                include_bytes!("../../../../oidn/weights/rtvtdu_col_dsalb_nrm_rgh_z_mvzb_i8.tza")
                    .to_vec()
            }
        };
        let model = ViewportModel::from_tza(&bytes)?;
        if model.kind() != ViewportKind::Temporal {
            return Err("OIDN 3 Temporal weights are required".into());
        }
        Ok(Self {
            model,
            options,
            workspace: Mutex::new(None),
        })
    }

    fn workspace(
        &self,
        device: &wgpu::Device,
        adapter: &wgpu::Adapter,
        target: u64,
        size: [u32; 2],
        display_size: [u32; 2],
    ) -> crate::Result<std::sync::MutexGuard<'_, Option<Workspace>>> {
        let output_size = self
            .options
            .upscale
            .resolve(size, display_size)
            .map_err(anyhow::Error::msg)?;
        let mut slot = self
            .workspace
            .lock()
            .map_err(|_| "OIDN 3 workspace lock poisoned")?;

        if slot.as_ref().is_none_or(|work| {
            work.device != *device
                || work.target != target
                || work.prepared.info().input_size != size
                || work.prepared.info().output_size != output_size
        }) {
            let mut layout = ViewportLayout::new(ViewportKind::Temporal, size, output_size);
            layout.inputs[0] = ViewportPixels::float32(4);
            layout.output = ViewportPixels::float32(4);
            let prepared = self.model.prepare_with_adapter(
                device,
                adapter,
                &layout,
                ViewportOptions::default(),
                None,
            )?;
            let compile = |source: &str| {
                device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                    label: Some("OIDN 3 Temporal guide conversion"),
                    layout: None,
                    module: &device.create_shader_module(wgpu::ShaderModuleDescriptor {
                        label: None,
                        source: wgpu::ShaderSource::Wgsl(source.into()),
                    }),
                    entry_point: Some("main"),
                    compilation_options: Default::default(),
                    cache: None,
                })
            };
            *slot = Some(Workspace {
                device: device.clone(),
                target,
                prepared,
                pack: compile(include_str!("oidn3_temporal_pack.wgsl")),
                unpack: compile(include_str!("oidn3_temporal_output.wgsl")),
                previous: None,
                detail: None,
            });
        }
        Ok(slot)
    }

    pub(super) fn prepare_preview(
        &self,
        gpu: &crate::GpuDevice,
        target: u64,
        size: [u32; 2],
        display: [u32; 2],
    ) -> crate::Result<()> {
        drop(self.workspace(&gpu.device, &gpu.adapter, target, size, display)?);
        Ok(())
    }

    pub(super) fn submit(
        &self,
        frame: super::GpuDenoiseInput,
        cancel: CancelToken,
    ) -> crate::Result<super::GpuDenoiseOutput> {
        let temporal = frame
            .temporal
            .as_ref()
            .ok_or("Missing OIDN 3 temporal guides")?;
        let size = frame.size;
        let device = &frame.device;
        let mut slot = self.workspace(
            device,
            &frame.adapter,
            frame.id.target,
            size,
            frame.display_size,
        )?;
        let work = slot.as_mut().unwrap();
        let output_size = work.prepared.info().output_size;
        let reset = !temporal.reset_reasons().is_empty()
            || work
                .previous
                .as_ref()
                .is_none_or(|previous| previous.acceptance() != DenoiseAcceptance::Accepted);
        let jitter = temporal.metadata().jitter_pixels.map(|value| -value);
        if cancel.is_cancelled() {
            return Err("OIDN 3 Temporal frame cancelled".into());
        }
        let uniform = |words: &[u32]| {
            device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("OIDN 3 Temporal image dimensions"),
                contents: bytemuck::cast_slice(&words),
                usage: wgpu::BufferUsages::UNIFORM,
            })
        };
        let input_params = uniform(&[size[0], size[1], u32::from(reset), 0]);
        let guides = [
            TemporalGuide::NoisyColor,
            TemporalGuide::DiffuseAlbedo,
            TemporalGuide::SpecularAlbedo,
            TemporalGuide::NormalRoughness,
            TemporalGuide::LinearDepth,
            TemporalGuide::ViewportMotion,
        ];
        let views = guides.map(|guide| {
            temporal
                .guide(guide)
                .map(|texture| texture.create_view(&Default::default()))
        });
        if views.iter().any(Option::is_none) {
            return Err("Missing native OIDN 3 guide".into());
        }
        let mut entries = vec![wgpu::BindGroupEntry {
            binding: 0,
            resource: input_params.as_entire_binding(),
        }];
        for (i, view) in views.iter().enumerate() {
            entries.push(wgpu::BindGroupEntry {
                binding: i as u32 + 1,
                resource: wgpu::BindingResource::TextureView(view.as_ref().unwrap()),
            });
        }
        for (i, buffer) in work.prepared.input_buffers().enumerate() {
            entries.push(wgpu::BindGroupEntry {
                binding: (guides.len() + 1 + i) as u32,
                resource: buffer.as_entire_binding(),
            });
        }
        let pack_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &work.pack.get_bind_group_layout(0),
            entries: &entries,
        });
        let output = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("OIDN 3 reconstructed native HDR"),
            size: output_size[0] as u64 * output_size[1] as u64 * 16,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let output_params = uniform(&[output_size[0], output_size[1], 0, 0]);
        let samples = temporal.metadata().sample_count;
        let detail = if samples > 1 && size == output_size {
            Some(detail::History::get(&mut work.detail, device, size)?)
        } else {
            work.detail = None;
            None
        };
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("MuTracer OIDN 3 reconstruction"),
        });
        dispatch(&mut encoder, &work.pack, &pack_group, size);
        let params = ViewportParams {
            jitter,
            reset,
            ..Default::default()
        };
        use crate::profiling::viewer::{Stage, record};
        let token = record(Stage::Denoise, |writes| match writes {
            Some(w) => work.prepared.encode_with_timestamps(
                &mut encoder,
                params,
                w.query_set,
                w.beginning_of_pass_write_index,
                w.end_of_pass_write_index,
            ),
            None => work.prepared.encode(&mut encoder, params),
        })?;
        let source = if let Some(detail) = detail {
            detail.encode(device, &mut encoder, &work.prepared, samples, reset, size)
        } else {
            work.prepared.output_buffer()
        };
        let unpack_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &work.unpack.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: source.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: output.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: output_params.as_entire_binding(),
                },
            ],
        });
        dispatch(&mut encoder, &work.unpack, &unpack_group, output_size);
        let status = frame.status();
        match frame.submit_reconstructed([encoder.finish()], output, output_size) {
            Ok(output) => {
                work.prepared.confirm(&token)?;
                work.previous = Some(status);
                Ok(output)
            }
            Err(reason) => {
                work.prepared.abandon(&token)?;
                work.previous = None;
                Err(reason.into())
            }
        }
    }
}

impl CustomDenoiser for Oidn3TemporalDenoiser {
    fn input_mode(&self) -> DenoiseInputMode {
        DenoiseInputMode::TemporalGpu
    }
    fn handles_temporal_edits(&self) -> bool {
        true
    }
    fn denoise(&self, input: DenoiseInput, cancel: CancelToken) -> Result<DenoiseOutput, String> {
        let frame = input
            .resident
            .ok_or("OIDN 3 requires resident temporal frame inputs")?;
        self.submit(frame, cancel)
            .map(DenoiseOutput::Resident)
            .map_err(|e| format!("{e:#}"))
    }
}

fn dispatch(
    encoder: &mut wgpu::CommandEncoder,
    pipeline: &wgpu::ComputePipeline,
    group: &wgpu::BindGroup,
    size: [u32; 2],
) {
    let mut pass =
        crate::profiling::viewer::pass(encoder, crate::profiling::viewer::Stage::Temporal);
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, group, &[]);
    pass.dispatch_workgroups(size[0].div_ceil(8), size[1].div_ceil(8), 1);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{
        Backend, Camera, ConvergeOptions, DenoiseSchedule, PixelKind, Render, RenderSettings,
    };
    use crate::scene_api::{Geometry, Light, Mesh, OpenPbrMaterial, Scene};

    #[test]
    fn reconstruction_extent_is_bounded() {
        assert_eq!(
            Oidn3Upscale::Scale(1.5).resolve([32, 24], [0, 0]).unwrap(),
            [48, 36]
        );
        assert_eq!(
            Oidn3Upscale::Display.resolve([32, 24], [90, 75]).unwrap(),
            [90, 72]
        );
        assert!(Oidn3Upscale::Scale(4.0).resolve([32, 24], [0, 0]).is_err());
    }

    #[test]
    #[ignore = "requires OIDN 3 weights and a real GPU"]
    fn oidn3_temporal_native_gpu() {
        let _test = crate::abi_test_lock();
        let engine = crate::api::tests::software_engine(Backend::Software).expect("GPU");
        let mut scene = Scene::new();
        let geometry = scene
            .add_geometry(Geometry::new(
                vec![-2., -2., 0., 2., -2., 0., 2., 2., 0., -2., 2., 0.],
                vec![0, 1, 2, 0, 2, 3],
            ))
            .unwrap();
        let material = scene.add_material(OpenPbrMaterial::default()).unwrap();
        scene.add_mesh(Mesh::new(geometry, material)).unwrap();
        scene
            .add_light(Light::Directional {
                color: [1.; 3],
                intensity: 2.,
                transform: glam::Mat4::IDENTITY,
            })
            .unwrap();
        let patch = scene
            .add_geometry(Geometry::new(
                vec![
                    -0.5, -0.5, 0.7, 0.5, -0.5, 0.7, 0.5, 0.5, 0.7, -0.5, 0.5, 0.7,
                ],
                vec![0, 1, 2, 0, 2, 3],
            ))
            .unwrap();
        let foreground = scene.add_mesh(Mesh::new(patch, material)).unwrap();
        engine.set_scene_object(&scene).unwrap();
        let mut camera = Camera::default();
        camera.world_matrix[14] = 4.;
        engine.set_camera(Some(camera)).unwrap();
        engine.display().set_size(64, 48).unwrap();
        let make_render = || {
            let render = Render::new(
                &engine,
                RenderSettings {
                    max_samples: 1,
                    ..RenderSettings::fixed(32, 24)
                },
            )
            .unwrap();
            render
        };
        // Compare explicit pushes to scheduled filtering with an explicit cut every frame.
        let render = make_render();
        let control = make_render();
        let options = Oidn3TemporalOptions {
            upscale: Oidn3Upscale::Size([64, 48]),
            ..Default::default()
        };
        control
            .set_oidn3_temporal(Some(options.clone()), DenoiseSchedule::Converged)
            .unwrap();
        let mut sequence = options.clone().begin_with_warmup(&render, 0).unwrap();
        assert!(options.clone().begin(&render).is_err());
        assert!(sequence.push().is_err());
        for i in 0..6 {
            match i {
                1 => scene.set_mesh_visible(foreground, false).unwrap(),
                2 => scene.set_mesh_visible(foreground, true).unwrap(),
                3 => {
                    *scene.geometry_mut(patch).unwrap() = Geometry::new(
                        vec![-0.5, -0.5, 0.7, 0.5, -0.5, 0.7, 0., 0.5, 0.7],
                        vec![0, 1, 2],
                    );
                }
                4 => camera.fov += 0.5,
                5 => sequence.reset().unwrap(),
                _ => {}
            }
            engine.set_scene_object(&scene).unwrap();
            control.reset_temporal_history().unwrap();
            camera.world_matrix[12] = i as f32 * 0.02;
            engine.set_camera(Some(camera)).unwrap();
            engine.update().unwrap();
            render.converge(ConvergeOptions::new(1)).unwrap();
            assert_eq!(sequence.push().unwrap(), i);
            assert!(sequence.push().is_err());
            let report = render.denoise_report().expect("native OIDN 3 report");
            assert_eq!(report.backend, "oidn3-temporal");
            assert!(report.error.is_none(), "{:?}", report.error);
            let raw = render.read_pixels(PixelKind::Hdr).unwrap();
            assert_eq!([raw.width, raw.height], [32, 24]);
            let reconstructed = render.read_pixels(PixelKind::Denoised).unwrap();
            let mut input = ConvergeOptions::new(1);
            input.sample_sequence_offset = i;
            control.converge(input).unwrap();
            let cold = control.read_pixels(PixelKind::Denoised).unwrap();
            assert_eq!(
                reconstructed.data == cold.data,
                i == 0 || i == 5,
                "frame {i}"
            );
            assert_eq!([reconstructed.width, reconstructed.height], [64, 48]);
            assert!(reconstructed.data.iter().all(|v| v.is_finite()));
            assert!(
                reconstructed
                    .data
                    .chunks_exact(4)
                    .any(|pixel| pixel[0] > 0.01)
            );
            let (width, height, _) = engine.display().read_rgba8(&render).unwrap();
            assert_eq!([width, height], [64, 48]);
        }
        drop(sequence);
        drop(control);
        drop(render);
        for samples in [1, 4] {
            let render = make_render();
            let control = make_render();
            assert!(options.clone().begin_with_warmup(&render, 65).is_err());
            let options = if samples == 4 {
                Oidn3TemporalOptions::default()
            } else {
                options.clone()
            };
            let mut next = options.clone().begin(&render).unwrap();
            let mut manual = options.begin_with_warmup(&control, 0).unwrap();
            // Automatic warmup must match a stream of independently sampled inputs at the same camera override.
            let mut override_camera = camera;
            override_camera.world_matrix[12] += 0.1;
            override_camera.f_stop = 2.;
            override_camera.focus_distance = 4.;
            override_camera.meters_per_unit = 0.05;
            let input = || {
                let mut options = ConvergeOptions::new(samples);
                options.camera = Some(override_camera);
                options
            };
            let progress = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let recorded = progress.clone();
            let mut first = input();
            // Exercise an explicit starting sample range at multiple spp.
            if samples == 4 {
                first.sample_sequence_offset = 17;
            }
            first.on_progress = Some(Box::new(move |event| {
                recorded
                    .lock()
                    .unwrap()
                    .push((event.samples, event.target_samples))
            }));
            assert_eq!(next.render_frame(first).unwrap(), 0);
            assert_eq!(&*progress.lock().unwrap(), &[(samples, samples)]);
            assert_eq!(render.samples(), samples);
            assert_eq!(render.denoise_report().unwrap().samples, samples);
            let raw = render.read_pixels(PixelKind::Hdr).unwrap();
            assert_eq!([raw.width, raw.height], [32, 24]);
            for i in 0..=crate::api::DEFAULT_OIDN3_WARMUP_FRAMES {
                let mut options = input();
                if samples == 4 && i == 0 {
                    options.sample_sequence_offset = 17;
                }
                control.converge(options).unwrap();
                assert_eq!(manual.push().unwrap(), i);
            }
            assert!(
                render.read_pixels(PixelKind::Denoised).unwrap().data
                    == control.read_pixels(PixelKind::Denoised).unwrap().data,
                "Warmed frame differs from the manual sequence"
            );
            assert!(next.push().is_err());
            let _ = crate::display::effects_tests::take_order();
            let (index, png) = next
                .render_frame_png(input(), crate::api::PngCompression::Fast)
                .unwrap();
            let order = crate::display::effects_tests::take_order();
            let table: serde_json::Value = serde_json::from_str(include_str!(
                "../../../../tests/fixtures/display-order.json"
            ))
            .unwrap();
            assert_eq!(
                order
                    .iter()
                    .filter(|pass| pass.starts_with("Compose:"))
                    .count(),
                table["temporalPresentation"]["nativePngCompositions"]
                    .as_u64()
                    .unwrap() as usize
            );
            assert_eq!(index, 1);
            let reference = engine.display().read_rgba8(&render).unwrap().2;
            control.converge(input()).unwrap();
            manual.push().unwrap();
            assert!(
                render.read_pixels(PixelKind::Denoised).unwrap().data
                    == control.read_pixels(PixelKind::Denoised).unwrap().data,
                "First async model output differs from the manual sequence"
            );
            let (index, later) = next
                .render_frame_png(input(), crate::api::PngCompression::High)
                .unwrap();
            assert_eq!(index, 2);
            let next_reference = engine.display().read_rgba8(&render).unwrap().2;
            let decode = |bytes: Vec<u8>| {
                image::load_from_memory(&bytes)
                    .unwrap()
                    .into_rgba8()
                    .into_raw()
            };
            assert!(
                decode(png.wait().unwrap()) == reference,
                "First queued PNG differs from its display image"
            );
            assert!(
                decode(later.wait().unwrap()) == next_reference,
                "Second queued PNG differs from its display image"
            );
            control.converge(input()).unwrap();
            manual.push().unwrap();
            assert!(
                render.read_pixels(PixelKind::Denoised).unwrap().data
                    == control.read_pixels(PixelKind::Denoised).unwrap().data,
                "Next frame differs from the manual sequence"
            );
            if samples == 4 {
                next.reset().unwrap();
                manual.reset().unwrap();
                assert_eq!(next.render_frame(input()).unwrap(), 3);
                control.converge(input()).unwrap();
                manual.push().unwrap();
                assert_eq!(
                    render.read_pixels(PixelKind::Denoised).unwrap().data,
                    control.read_pixels(PixelKind::Denoised).unwrap().data
                );
            }
        }
        let render = make_render();
        let mut sequence = options.begin_with_warmup(&render, 0).unwrap();
        assert_eq!(sequence.render_frame(ConvergeOptions::new(4)).unwrap(), 0);
        let image = render.read_pixels(PixelKind::Denoised).unwrap();
        assert_eq!([image.width, image.height], [64, 48]);
        assert!(image.data.iter().all(|v| v.is_finite()));
        assert_eq!(render.denoise_report().unwrap().samples, 4);
    }

    #[test]
    #[ignore = "requires a real GPU"]
    fn oidn3_pack_preserves_projectable_background_motion_until_a_cut() {
        use wgpu::util::DeviceExt;
        let _guard = crate::abi_test_lock();
        let gpu = crate::GpuDevice::with_backend(0).unwrap();
        let device = &gpu.device;
        let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            module: &device.create_shader_module(wgpu::include_wgsl!("oidn3_temporal_pack.wgsl")),
            label: None,
            layout: None,
            entry_point: Some("main"),
            compilation_options: Default::default(),
            cache: None,
        });
        let texture = |pixels: [[f32; 4]; 3]| {
            let t = device.create_texture(&wgpu::TextureDescriptor {
                label: None,
                size: wgpu::Extent3d {
                    width: 3,
                    height: 1,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba32Float,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            gpu.queue.write_texture(
                t.as_image_copy(),
                bytemuck::cast_slice(&pixels),
                Default::default(),
                t.size(),
            );
            t.create_view(&Default::default())
        };
        let depth = texture([[0.; 4], [0.; 4], [3.; 4]]);
        let motion = texture([
            [2., -1., 0., 0.],
            [0., 0., -f32::MAX, 0.],
            [1., 2., -0.5, 0.],
        ]);
        let outputs: [_; 7] = std::array::from_fn(|_| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: None,
                size: 48,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            })
        });
        for reset in [0u32, 1] {
            let params = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: None,
                contents: bytemuck::cast_slice(&[3, 1, reset, 0]),
                usage: wgpu::BufferUsages::UNIFORM,
            });
            let inputs = [&depth, &depth, &depth, &depth, &depth, &motion];
            let entries = std::iter::once(params.as_entire_binding())
                .chain(inputs.into_iter().map(wgpu::BindingResource::TextureView))
                .chain(outputs.iter().map(wgpu::Buffer::as_entire_binding))
                .enumerate()
                .map(|(i, resource)| wgpu::BindGroupEntry {
                    binding: i as u32,
                    resource,
                })
                .collect::<Vec<_>>();
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &pipeline.get_bind_group_layout(0),
                entries: &entries,
            });
            let mut encoder = device.create_command_encoder(&Default::default());
            dispatch(&mut encoder, &pipeline, &group, [3, 1]);
            gpu.queue.submit([encoder.finish()]);
            let bytes = gpu
                .queue
                .read_buffer(device, outputs.last().unwrap().slice(..))
                .unwrap();
            let packed: Vec<f32> = bytemuck::pod_collect_to_vec(&bytes);
            assert_eq!(
                packed[..3],
                if reset == 0 {
                    [2., -1., 0.]
                } else {
                    [0., 0., -f32::MAX]
                }
            );
            assert_eq!(packed[3..6], [0., 0., -f32::MAX]);
            assert_eq!(packed[6..9], [1., 2., -0.5]);
        }
    }
}
