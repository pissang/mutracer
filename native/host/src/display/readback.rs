use super::*;

impl Display {
    pub(crate) fn read_raw_kind(&self, kind: u32) -> crate::Result<Vec<f32>> {
        if kind == 0 {
            return crate::hdr::read(
                &self.gpu,
                [&self.raw, &self.normal, &self.albedo],
                self.size,
                self.original_samples,
                self.metadata.opaque_background(),
            );
        }
        let buffer = if kind == 1 {
            &self.normal
        } else {
            &self.albedo
        };
        Ok(bytemuck::pod_collect_to_vec(&crate::read_average(
            &self.gpu.device,
            &self.gpu.queue,
            buffer,
            self.size[0],
            self.size[1],
            self.original_samples,
        )?))
    }
    /// Export the same composition with straight PNG alpha, then restore the
    /// premultiplied texture expected by egui. Call between presentation frames.
    pub fn read_rgba(&self, settings: &Settings) -> Result<Vec<u8>> {
        self.queue_rgba(settings)?.wait()
    }
    pub(crate) fn queue_rgba(&self, settings: &Settings) -> Result<PendingReadback> {
        self.compose_inner(settings, false)?;
        let result = queue_image(&self.gpu, &self.texture);
        let restored = self.compose_with(settings);
        result.and_then(|image| restored.map(|()| image))
    }

    #[cfg(test)]
    pub(super) fn read_texture(&self) -> Result<Vec<u8>> {
        self.read_image(&self.texture)
    }

    #[cfg(test)]
    pub(crate) fn read_image(&self, texture: &wgpu::Texture) -> Result<Vec<u8>> {
        read_image(&self.gpu, texture)
    }

    /// Explicit export/diagnostic readback; presentation never calls this.
    pub fn read_linear(&self) -> Result<Vec<f32>> {
        Ok(bytemuck::pod_collect_to_vec(&crate::read_average(
            &self.gpu.device,
            &self.gpu.queue,
            &self.linear,
            self.size[0],
            self.size[1],
            self.samples,
        )?))
    }
}

/// Straight RGBA8 readback, including auxiliary images with no beauty capture.
pub(crate) fn read_image(gpu: &GpuDevice, texture: &wgpu::Texture) -> Result<Vec<u8>> {
    queue_image(gpu, texture)?.wait()
}

pub(crate) struct PendingReadback {
    gpu: GpuDevice,
    buffer: wgpu::Buffer,
    submission: wgpu::SubmissionIndex,
    ready: std::sync::mpsc::Receiver<std::result::Result<(), wgpu::BufferAsyncError>>,
    stride: usize,
    row_bytes: usize,
    pub(crate) size: [u32; 2],
}

impl PendingReadback {
    pub(crate) fn wait(self) -> Result<Vec<u8>> {
        let wait = crate::profiling::frame::wait();
        self.gpu.device.poll(wgpu::PollType::Wait {
            submission_index: Some(self.submission.clone()),
            timeout: Some(std::time::Duration::from_secs(30)),
        })?;
        self.ready
            .recv_timeout(std::time::Duration::from_secs(5))??;
        drop(wait);
        self.pixels()
    }

    pub(crate) fn wait_async(self) -> Result<Vec<u8>> {
        use std::{
            sync::mpsc::RecvTimeoutError,
            time::{Duration, Instant},
        };
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            // A blocking device poll can serialize concurrent submissions on
            // some backends. Give the render thread access between polls.
            self.gpu.device.poll(wgpu::PollType::Poll)?;
            match self.ready.recv_timeout(Duration::from_millis(2)) {
                Ok(result) => {
                    result?;
                    return self.pixels();
                }
                Err(RecvTimeoutError::Timeout) if Instant::now() < deadline => {
                    self.gpu.loss.check()?
                }
                Err(error) => return Err(error.into()),
            }
        }
    }

    fn pixels(self) -> Result<Vec<u8>> {
        self.gpu.loss.check()?;
        let mapped = self.buffer.get_mapped_range(..)?;
        Ok(mapped
            .chunks_exact(self.stride)
            .flat_map(|row| row[..self.row_bytes].iter().copied())
            .collect())
    }
}

pub(crate) fn queue_image(gpu: &GpuDevice, texture: &wgpu::Texture) -> Result<PendingReadback> {
    let size = [texture.width(), texture.height()];
    let pixel_bytes = texture
        .format()
        .block_copy_size(None)
        .ok_or("Unsupported display readback format")?;
    let stride = (size[0] * pixel_bytes).div_ceil(256) * 256;
    let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("Display export readback"),
        size: stride as u64 * size[1] as u64,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut encoder = gpu.device.create_command_encoder(&Default::default());
    encoder.copy_texture_to_buffer(
        texture.as_image_copy(),
        wgpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(stride),
                rows_per_image: None,
            },
        },
        wgpu::Extent3d {
            width: size[0],
            height: size[1],
            depth_or_array_layers: 1,
        },
    );
    let submission = gpu.queue.submit([encoder.finish()]);
    let (tx, ready) = std::sync::mpsc::channel();
    buffer.map_async(wgpu::MapMode::Read, .., move |r| {
        let _ = tx.send(r);
    });
    Ok(PendingReadback {
        gpu: gpu.clone(),
        buffer,
        submission,
        ready,
        size,
        stride: stride as usize,
        row_bytes: size[0] as usize * pixel_bytes as usize,
    })
}
