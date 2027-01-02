//! Request a retained target and decode its specialized resources.
use super::*;
/// Target-owned uniforms; `shader` is a pattern/bevel-sample variant of the scene shader.
pub(crate) struct TargetPacket {
    pub camera: Vec<u8>,
    pub trace: Vec<u8>,
    /// Prepared before GPU publication so it never waits for AOT under REGISTRY.
    pub frame: runtime::FrameTemplate,
    pub shader: Option<String>,
    pub caustics: Option<crate::caustics::Packet>,
    pub capture_reflections: bool,
    pub volume: usize,
    pub graph_stride: usize,
    pub graph_waves: usize,
    pub query_waves: usize,
    pub(crate) scratch: Option<continuation::Queue>,
}

/// Independently traced frame records and material records appended to a
/// caustic beauty target have different output bindings.
pub(crate) enum TargetInputs {
    Beauty,
    Spatial,
    Independent,
    ViewportFrame,
    Viewport,
}

impl TargetPacket {
    pub(crate) fn captures_viewport(&self) -> bool {
        let at = layout::ray_uniform::REFLECTED_METAL_GUIDES;
        self.caustics.is_some()
            && u32::from_le_bytes(self.trace[at..at + 4].try_into().unwrap())
                == layout::viewport::GUIDE_RULE as u32
    }
}

impl PreparedState {
    pub(crate) fn target(
        &self,
        settings: &settings::RenderSettings,
        size: [u32; 2],
        quality: u32,
        alpha_blend_strategy: u32,
        hardware: bool,
        camera: &[u8],
        loss: &crate::device_loss::DeviceLossNotifier,
        frame_inputs: bool,
    ) -> Result<TargetPacket> {
        self.target_with_reflections(
            settings,
            size,
            quality,
            alpha_blend_strategy,
            hardware,
            camera,
            loss,
            if frame_inputs {
                TargetInputs::Independent
            } else {
                TargetInputs::Beauty
            },
            false,
            false,
            None,
            0,
        )
    }
    pub(crate) fn target_with_reflections(
        &self,
        settings: &settings::RenderSettings,
        size: [u32; 2],
        quality: u32,
        alpha_blend_strategy: u32,
        hardware: bool,
        camera: &[u8],
        loss: &crate::device_loss::DeviceLossNotifier,
        inputs: TargetInputs,
        capture_reflections: bool,
        center_material: bool,
        window: Option<crate::api::RenderWindow>,
        volume_request: usize,
    ) -> Result<TargetPacket> {
        if camera.len() != cam::WORDS * WORD_BYTES {
            return Err("Camera descriptor must contain exactly 128 bytes".into());
        }
        validate_camera(&Words(camera), 0)?;
        // The descriptor limits of a scene of this size.
        if !crate::image_limits::valid(size) || quality > 3 || alpha_blend_strategy > 1 {
            return Err(fail(
                Status::InvalidArgument,
                "Invalid render target size, quality or alpha strategy",
            ));
        }
        let variants = match inputs {
            TargetInputs::Beauty => 15,
            TargetInputs::Spatial => 15 | layout::continuation::SPATIAL_GUIDES as u32,
            TargetInputs::Independent => 31,
            TargetInputs::ViewportFrame => 31 | layout::viewport::CAPTURE_VARIANT as u32,
            TargetInputs::Viewport => 15 | layout::viewport::CAPTURE_VARIANT as u32,
        };
        // Only the Metal paging test requests both survey and surface bits.
        #[cfg(all(test, target_os = "macos"))]
        let variants = if !hardware && volume_request == layout::continuation::SURFACE {
            variants | layout::continuation::PROBE as u32
        } else {
            variants
        };
        let mut input = settings.wire(variants | volume_request as u32)?;
        let shader = if hardware {
            res::HWRT_SHADER
        } else {
            res::SOFTWARE_SHADER
        } as u32;
        input.extend_from_slice(bytemuck::cast_slice(&[
            size[0],
            size[1],
            quality,
            shader,
            1,
            alpha_blend_strategy,
            u32::from(capture_reflections),
            u32::from(center_material),
        ]));
        input.extend_from_slice(camera);
        if let Some(window) = window {
            input.extend_from_slice(bytemuck::cast_slice(&window.raster));
        }
        let state = self.clone();
        let finish = runtime::call_with_loss(loss, move || {
            with_native_step(mt_core_scene_target, &input, state.token, |packet| {
                Self::decode_target(
                    packet,
                    volume_request,
                    hardware,
                    window.is_some(),
                    capture_reflections,
                )
            })
        })?;
        // The sample template is a separate, device-loss-aware AOT request.
        // Release the target packet and the runtime worker before queueing it.
        finish(loss)
    }

    fn decode_target(
        packet: &[u8],
        volume_request: usize,
        hardware: bool,
        windowed: bool,
        capture_reflections: bool,
    ) -> Result<impl FnOnce(&crate::device_loss::DeviceLossNotifier) -> Result<TargetPacket> + use<>>
    {
        if packet.len() < 16 {
            return Err("Invalid native render target header".into());
        }
        let w = Words(packet);
        let (shader, camera, trace) = (w.u(1), w.u(2), w.u(3));
        let extended = w.u(0) == crate::layout::version::TARGET_PACKET;
        let specialized = w.u(0) == layout::continuation::TARGET_PACKET;
        let header = if extended {
            32
        } else if specialized {
            if volume_request == layout::continuation::MATERIAL {
                32
            } else {
                28
            }
        } else if w.u(0) == 1 {
            16
        } else {
            return Err("Unexpected native render target version".into());
        };
        if packet.len() < header {
            return Err("Invalid native render target header".into());
        }
        let volume = if specialized {
            if volume_request == 0
                || w.u(4) != volume_request
                || shader == 0
                || (!hardware
                    && volume_request != layout::continuation::MATERIAL
                    && !(cfg!(all(test, target_os = "macos"))
                        && volume_request == layout::continuation::SURFACE))
            {
                return Err("Unexpected volume target specialization".into());
            }
            volume_request
        } else {
            0
        };
        let graph_stride = if specialized { w.u(5) } else { 0 };
        let graph_waves = if specialized { w.u(6) } else { 0 };
        let query_waves = if volume == layout::continuation::MATERIAL {
            w.u(7)
        } else {
            0
        };
        if volume == layout::continuation::MATERIAL {
            if !matches!(query_waves, 1 | layout::continuation::QUERY_LAYERS) {
                return Err("Invalid AOV query wave limit".into());
            }
            use layout::continuation::{GRAPH_MIN_STRIDE, GRAPH_STRIDE};
            if !(1..=layout::continuation::GRAPH_WAVES).contains(&graph_waves) {
                return Err("Invalid material wave limit".into());
            }
            if !(GRAPH_MIN_STRIDE..=GRAPH_STRIDE).contains(&graph_stride)
                || !graph_stride.is_multiple_of(size_of::<[f32; 4]>())
            {
                return Err("Invalid material queue stride".into());
            }
        } else if graph_stride != 0 || graph_waves != 0 {
            return Err("Unexpected material dispatch limits".into());
        }
        let extra = if extended {
            w.u(4) + w.u(5) + w.u(6) + w.u(7)
        } else {
            0
        };
        if camera != if windowed { 160 } else { 144 }
            || !valid_trace_size(trace)
            || packet.len() != header + camera + trace + shader + extra
        {
            return Err("Invalid native render target packet".into());
        }
        let caustics = if extended {
            let base = header + camera + trace + shader;
            let meta = w.u(4);
            let distribution = w.u(5);
            let lighting = w.u(6);
            let uniform = w.u(7);
            let metadata: crate::caustics::Metadata =
                serde_json::from_slice(&packet[base..base + meta])?;
            if ![1, 2, 4, 8].contains(&metadata.workgroup_size) {
                return Err("Invalid caustic workgroup size".into());
            }
            Some(crate::caustics::Packet {
                metadata,
                distribution: packet[base + meta..base + meta + distribution].to_vec(),
                lighting: packet[base + meta + distribution..base + meta + distribution + lighting]
                    .to_vec(),
                uniform: packet[base + meta + distribution + lighting
                    ..base + meta + distribution + lighting + uniform]
                    .to_vec(),
            })
        } else {
            None
        };
        let camera_bytes = packet[header..header + camera].to_vec();
        if !camera_bytes
            .chunks_exact(4)
            .all(|b| f32::from_le_bytes(b.try_into().unwrap()).is_finite())
        {
            return Err("Camera produces non-finite GPU parameters".into());
        }
        let trace_bytes = packet[header + camera..header + camera + trace].to_vec();
        let shader = (shader > 0)
            .then(|| {
                String::from_utf8(
                    packet[header + camera + trace..header + camera + trace + shader].to_vec(),
                )
            })
            .transpose()?;
        Ok(move |loss: &crate::device_loss::DeviceLossNotifier| {
            let word = |at: usize| -> [u8; 4] { trace_bytes[at..at + 4].try_into().unwrap() };
            let seed = u32::from_le_bytes(word(layout::ray_uniform::SEQUENCE_SEED));
            let bounces = i32::from_le_bytes(word(layout::ray_uniform::BOUNCES)) as f32;
            let frame = runtime::FrameTemplate::new(Some(loss), bounces, seed)?;
            Ok(TargetPacket {
                scratch: None,
                volume,
                graph_stride,
                graph_waves,
                query_waves,
                caustics,
                capture_reflections,
                camera: camera_bytes,
                trace: trace_bytes,
                frame,
                shader,
            })
        })
    }
}

impl PreparedState {
    pub(crate) fn aov_metadata_for(
        &self,
        camera: &[u8],
        size: [u32; 2],
        capture_positions: bool,
        window: Option<crate::api::RenderWindow>,
        known: crate::aov::metadata::Known,
    ) -> Result<crate::aov::metadata::Packet> {
        let input =
            crate::aov::metadata::build_request(camera, size, capture_positions, window, known);
        let token = self.token;
        runtime::call(move || {
            with_native_step(
                mt_core_scene_aov,
                &input,
                token,
                crate::aov::metadata::parse_packet,
            )
        })
    }
}
