//! The queue is reused across strips. Verify each header before crediting a flight.
use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

// On small software rasters the fixed cost of dispatch, receipt readback
// and fragment launch exceeds the cost of running the existing bytecode.
pub(super) fn prefer_inline(scene: &Scene, hardware: bool, size: [u32; 2]) -> bool {
    !hardware
        && surface_bytecode(scene)
        && u64::from(size[0]) * u64::from(size[1]) < wire::MIN_MATERIAL_PIXELS as u64
}

impl Dispatch {
    pub(crate) fn waves(&self, stages: usize) -> usize {
        match stages {
            0 => 1,
            // Primary, each opaque scatter and the final query. Longer
            // walks are retried inline if the last range is still live.
            1 => wire::GRAPH_WAVES.min(self.bounces + 2),
            _ => wire::GRAPH_WAVES,
        }
    }
}

pub(super) struct Guard {
    retry: std::sync::Mutex<Option<scene::TargetPacket>>,
    pending: AtomicUsize,
    failed: AtomicBool,
}

impl Guard {
    fn retry_packet(&self) -> Result<Option<scene::TargetPacket>> {
        if self.pending.load(Ordering::Acquire) == 0 && !self.failed.load(Ordering::Acquire) {
            return Ok(None);
        }
        let packet = self
            .retry
            .lock()
            .map_err(|_| "Material retry lock failed")?
            .take()
            .ok_or("Material retry unavailable")?;
        Ok(Some(packet))
    }

    pub(super) fn new(retry: scene::TargetPacket) -> Self {
        Self {
            retry: std::sync::Mutex::new(Some(retry)),
            pending: AtomicUsize::new(0),
            failed: AtomicBool::new(false),
        }
    }
}

fn complete(header: &[u32]) -> bool {
    let &[
        count,
        resume,
        attempted,
        evaluated,
        overflow,
        resumed,
        first,
        repeated,
        restored,
        missed,
        lights,
        mismatch,
    ] = header
    else {
        return false;
    };
    resume > 0
        && first <= attempted
        && repeated <= count
        && count == attempted
        && count == evaluated
        && count == resumed
        && count == restored
        && (overflow | missed | lights | mismatch) == 0
}

impl Queue {
    // Guide rays have no saved beauty hit. Compile their entry points from
    // the existing inline retry source, without compiling inline beauty.
    pub(crate) fn guide_source(&self) -> Result<Option<String>> {
        let Some(guard) = &self.guard else {
            return Ok(None);
        };
        let packet = guard
            .retry
            .lock()
            .map_err(|_| "Material retry lock failed")?;
        // An ordinary target may use the scene's default inline shader.
        Ok(packet
            .as_ref()
            .ok_or("Missing material retry")?
            .shader
            .clone())
    }

    pub(crate) fn frame_retry(&self, gpu: &GpuDevice) -> Result<Option<scene::TargetPacket>> {
        let Some(guard) = &self.guard else {
            return Ok(None);
        };
        // The temporal scheduler has drained the beauty strips. Deliver map
        // callbacks before allowing any of this frame into temporal history.
        if guard.pending.load(Ordering::Acquire) != 0 {
            GpuDevice::wait(&gpu.device)?;
        }
        guard.retry_packet()
    }

    pub(crate) fn capture_material(
        &self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
    ) {
        let Some(guard) = self.guard.clone() else {
            return;
        };
        let copy = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Material queue receipt"),
            size: wire::GRAPH_RECEIPT as u64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        encoder.copy_buffer_to_buffer(&self.paths, 0, &copy, 0, copy.size());
        guard.pending.fetch_add(1, Ordering::Relaxed);
        let buffer = copy.clone();
        encoder.map_buffer_on_submit(&copy, wgpu::MapMode::Read, .., move |result| {
            let valid = result.is_ok()
                && buffer
                    .slice(..)
                    .get_mapped_range()
                    .ok()
                    .is_some_and(|data| complete(bytemuck::cast_slice(&data)));
            if !valid {
                guard.failed.store(true, Ordering::Release);
            }
            guard.pending.fetch_sub(1, Ordering::AcqRel);
        });
    }
}

impl Target {
    pub(crate) fn pending_material(&self) -> bool {
        self.continuation
            .as_ref()
            .and_then(|q| q.guard.as_ref())
            .is_some_and(|g| g.pending.load(Ordering::Acquire) != 0)
    }

    pub(crate) fn verifying_material(&self) -> bool {
        self.continuation
            .as_ref()
            .is_some_and(|q| q.guard.is_some())
    }
}

impl GpuScene {
    pub(crate) fn retry_material(&self, target: &mut Target) -> Result<bool> {
        let Some(guard) = target.continuation.as_ref().and_then(|q| q.guard.as_ref()) else {
            return Ok(false);
        };
        let Some(mut packet) = guard.retry_packet()? else {
            return Ok(false);
        };
        let compiled = self.target_pipeline(&mut packet, false, None)?;
        *target =
            self.target_with_list(packet, [target.width, target.height], None, false, compiled)?;
        native_log!("Material queue verification failed, restarting with inline shading");
        Ok(true)
    }
}

#[test]
fn material_receipts_require_all_restores_and_no_unsupported_hits() {
    let good = [3, 1024, 3, 3, 0, 3, 2, 1, 3, 0, 0, 0];
    assert!(complete(&good));
    assert!(complete(&[0, 1024, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    for i in [0, 2, 3, 4, 5, 8, 9, 10, 11] {
        let mut bad = good;
        bad[i] += 1;
        assert!(!complete(&bad));
    }
}
