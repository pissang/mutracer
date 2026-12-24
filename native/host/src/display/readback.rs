use super::*;

impl Display {
    /// Export the same composition with straight PNG alpha, then restore the
    /// premultiplied texture expected by egui. Call between presentation frames.
    pub fn read_rgba(&self, settings: &Settings) -> Result<Vec<u8>> {
        self.compose_inner(settings, false)?;
        let result = self.read_texture();
        let restored = self.compose_with(settings);
        result.and_then(|image| restored.map(|()| image))
    }
    pub(super) fn read_texture(&self) -> Result<Vec<u8>> {
        self.read_image(&self.texture)
    }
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
