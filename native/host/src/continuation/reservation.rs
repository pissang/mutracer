use super::*;

#[derive(Clone)]
pub(super) struct Reservation {
    pub(super) controls: Option<Controls>,
    pub(super) scene_layout: Option<wgpu::BindGroupLayout>,
    pub(super) device: wgpu::Device,
    pub(super) fragment: bool,
    pub(super) size: usize,
    pub(super) reuse: Option<Queue>,
}

// The AOT packet supplies the final stride. Size the binding in whole blocks
// for one sweep, including padded compute lanes. Subsequent waves reuse it.
fn material_size(limits: &wgpu::Limits, pixels: u32, stride: usize, budget: usize) -> usize {
    let bound = budget
        .min(limits.max_storage_buffer_binding_size as usize)
        .min(usize::try_from(limits.max_buffer_size).unwrap_or(usize::MAX));
    let block = wire::GRAPH_BLOCK * stride;
    let blocks = (pixels as usize)
        .div_ceil(wire::GRAPH_BLOCK)
        .min(limits.max_compute_workgroups_per_dimension as usize)
        .min(bound.saturating_sub(wire::GRAPH_HEADER) / block);
    wire::GRAPH_HEADER + blocks * block
}

// Limit retries to distinct, block-aligned allocations. If even the first
// block cannot fit, do not attempt to bind a header-only buffer.
fn material_sizes(
    limits: &wgpu::Limits,
    pixels: u32,
    stride: usize,
    budget: usize,
    previous: Option<usize>,
) -> impl Iterator<Item = usize> {
    let fit = move |bytes| material_size(limits, pixels, stride, bytes);
    let requested = fit(budget);
    // Metal headroom excludes live allocations. Reuse a compatible allocation
    // even when a second copy would no longer fit.
    // A smaller viewport limits new allocations, not the reusable binding.
    // The caller already excludes buffers above the configured byte budget.
    let first = previous
        .filter(|&size| size >= requested && material_size(limits, u32::MAX, stride, size) == size)
        .unwrap_or(requested);
    let floor = wire::DEFAULT_MIB * MIB;
    std::iter::successors(
        (first > wire::GRAPH_HEADER).then_some(first),
        move |&size| (size > floor).then(|| fit((size / 2).max(floor))),
    )
}

impl Request {
    pub(super) fn material(
        device: &wgpu::Device,
        size: [u32; 2],
        fragment: bool,
        previous: Option<&Queue>,
        limit: usize,
        available: usize,
        scene_layout: &wgpu::BindGroupLayout,
    ) -> Self {
        let scene_layout = (!fragment).then_some(scene_layout);
        let args = argument_bytes(fragment, wire::MATERIAL);
        let reuse = previous.filter(|q| {
            q.mode == wire::MATERIAL
                && q.dispatch().is_some_and(|d| {
                    d.args.size() == args as u64 && d.scene_layout.as_ref() == scene_layout
                })
        });
        let budget = (limit.min(wire::GRAPH_MAX_MIB) * MIB).saturating_sub(args);
        let [width, height] = if fragment {
            size
        } else {
            size.map(|n| n.next_multiple_of(wire::EDGE as u32))
        };
        Self {
            mode: wire::MATERIAL,
            history: None,
            pixels: width
                .saturating_mul(height)
                .min(crate::gpu_schedule::MATERIAL_RAYS),
            reserve: Some(Reservation {
                device: device.clone(),
                controls: None,
                scene_layout: scene_layout.cloned(),
                fragment,
                size: budget.min(available.saturating_sub(args)),
                reuse: reuse.filter(|q| q.paths.size() <= budget as u64).cloned(),
            }),
        }
    }

    pub(super) fn try_packet(
        &self,
        build: impl Fn(usize) -> Result<scene::TargetPacket>,
        mut allocate: impl FnMut(&Reservation, usize) -> Result<Queue>,
    ) -> Result<scene::TargetPacket> {
        let mut packet = build(self.mode)?;
        if let Some(mut plan) = self.reserve.clone().filter(|_| packet.volume != 0) {
            let mut attempt = |plan: &Reservation| {
                allocate(plan, packet.volume)
                    .inspect_err(|error| native_log!("Continuation allocation failed: {error}"))
                    .ok()
            };
            packet.scratch = if packet.volume == wire::MATERIAL {
                let limits = plan.device.limits();
                let old = plan.reuse.as_ref().map(|q| q.paths.size() as usize);
                material_sizes(&limits, self.pixels, packet.graph_stride, plan.size, old).find_map(
                    |size| {
                        plan.size = size;
                        if Some(size) != old {
                            plan.reuse = None;
                        }
                        attempt(&plan)
                    },
                )
            } else {
                attempt(&plan)
            };
            if packet.scratch.is_none() {
                return build(0);
            }
        }
        if self.mode != 0 && crate::native_completion::command_status() {
            eprintln!(
                "NATIVE_CONTINUATION {}",
                serde_json::json!({
                    "requested": self.mode,
                    "selected": packet.volume,
                    "bytes": packet.scratch.as_ref().map_or(0, |q| q.paths.size()),
                })
            );
        }
        Ok(packet)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_smaller_admitted_queues() {
        let limits = wgpu::Limits {
            max_storage_buffer_binding_size: 512 * MIB as u64,
            max_buffer_size: 512 * MIB as u64,
            ..Default::default()
        };
        let sizes = |budget, old| material_sizes(&limits, 1920 * 1080, 576, budget, old);
        let mut attempts = Vec::new();
        let result = sizes(512 * MIB, None).find_map(|size| {
            attempts.push(size);
            (size <= 128 * MIB).then_some(size)
        });
        assert_eq!(attempts.len(), 3);
        assert_eq!(result, attempts.last().copied());
        assert!(attempts.windows(2).all(|w| w[1] <= w[0] / 2));
        assert_eq!(sizes(0, result).next(), result);
        assert_eq!(sizes(0, None).next(), None);
        let floor = material_size(&limits, 1920 * 1080, 576, wire::DEFAULT_MIB * MIB);
        assert_eq!(sizes(512 * MIB, None).last(), Some(floor));
    }

    #[test]
    fn shrinking_a_view_reuses_only_compatible_material_blocks() {
        let mut limits = wgpu::Limits::default();
        let stride = wire::GRAPH_MIN_STRIDE;
        let old = material_size(&limits, 4096, stride, MIB);
        let first = |limits: &wgpu::Limits, bytes| {
            material_sizes(limits, 1, stride, MIB, Some(bytes)).next()
        };
        assert_eq!(first(&limits, old), Some(old));
        let small = material_size(&limits, 1, stride, MIB);
        assert_eq!(first(&limits, old - 1), Some(small));
        limits.max_storage_buffer_binding_size = small as u64;
        assert_eq!(first(&limits, old), Some(small));
    }

    #[test]
    fn cap_material_blocks_at_binding_dispatch_and_frame_limits() {
        let mut limits = wgpu::Limits {
            max_storage_buffer_binding_size: u32::MAX as u64,
            max_buffer_size: u32::MAX as u64,
            ..Default::default()
        };
        let stride = 576;
        let block = wire::GRAPH_BLOCK * stride;
        let budget = wire::GRAPH_MAX_MIB * MIB - argument_bytes(true, wire::MATERIAL);
        let bytes = |limits: &wgpu::Limits, pixels| material_size(limits, pixels, stride, budget);
        assert_eq!(
            bytes(&limits, 1920 * 1080),
            wire::GRAPH_HEADER + 1920 * 1080 * stride
        );
        assert_eq!(bytes(&limits, 65), wire::GRAPH_HEADER + 2 * block);
        let large = bytes(&limits, u32::MAX);
        assert!(large <= budget && large + block > budget);
        limits.max_compute_workgroups_per_dimension = 17;
        assert_eq!(bytes(&limits, 1920 * 1080), wire::GRAPH_HEADER + 17 * block);
        limits.max_buffer_size = (wire::GRAPH_HEADER + 9 * block - 1) as u64;
        assert_eq!(bytes(&limits, 1920 * 1080), wire::GRAPH_HEADER + 8 * block);
        limits.max_storage_buffer_binding_size = (wire::GRAPH_HEADER + block) as u64;
        assert_eq!(bytes(&limits, 1920 * 1080), wire::GRAPH_HEADER + block);
    }
}
