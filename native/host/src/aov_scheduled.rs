//! Scheduled single-pass AOV dispatches merged onto a beauty submission.

#[derive(Clone)]
pub(crate) struct ScheduledPass {
    pub(crate) pipeline: crate::RayPipeline,
    pub(crate) groups: [wgpu::BindGroup; 3],
    pub(crate) outputs: crate::aov::queue::Groups,
    pub(crate) material: Option<crate::aov::queue::MaterialQuery>,
    pub(crate) grid: crate::sampling_batch::dispatch::Grid,
}

impl ScheduledPass {
    pub(crate) fn encode(&self, encoder: &mut wgpu::CommandEncoder) {
        self.encode_strip(encoder, &self.groups[2], self.grid);
    }

    pub(crate) fn encode_strip(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        frame: &wgpu::BindGroup,
        grid: crate::sampling_batch::dispatch::Grid,
    ) {
        self.outputs.encode(
            encoder,
            &self.pipeline,
            [&self.groups[0], &self.groups[1], frame],
            grid,
            self.material.as_ref(),
            crate::profiling::viewer::Stage::Auxiliary,
            "MuTracer merged AOV",
        );
    }

    pub(crate) fn encode_in_pass(&self, pass: &mut wgpu::ComputePass<'_>) {
        let crate::RayPipeline::Compute(pipeline, _) = &self.pipeline else {
            unreachable!()
        };
        self.outputs.compute(
            pass,
            pipeline,
            self.groups.each_ref(),
            self.grid,
            self.material.as_ref(),
        );
    }
}

#[derive(Clone)]
pub(crate) struct ScheduledAov {
    pub(crate) center: Option<ScheduledPass>,
    pub(crate) trace: Option<ScheduledPass>,
    pub(crate) samples: u32,
}

impl ScheduledAov {
    pub(crate) fn encode(&self, encoder: &mut wgpu::CommandEncoder) {
        if let Some(pass) = &self.center {
            pass.encode(encoder);
        }
        if let Some(pass) = &self.trace {
            pass.encode(encoder);
        }
    }

    pub(crate) fn encode_strip(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        frame: &wgpu::BindGroup,
        grid: crate::sampling_batch::dispatch::Grid,
    ) {
        if let Some(pass) = &self.center {
            pass.encode_strip(encoder, frame, grid);
        }
        if let Some(pass) = &self.trace {
            pass.encode_strip(encoder, frame, grid);
        }
    }

    pub(crate) fn encode_in_pass(&self, pass: &mut wgpu::ComputePass<'_>) {
        if let Some(pass_data) = &self.center {
            pass_data.encode_in_pass(pass);
        }
        if let Some(pass_data) = &self.trace {
            pass_data.encode_in_pass(pass);
        }
    }

    pub(crate) fn try_encode_in_pass(
        aov: Option<&Self>,
        pass: &mut wgpu::ComputePass<'_>,
        inline_ready: bool,
    ) -> bool {
        if let Some(scheduled) = aov.filter(|_| inline_ready) {
            scheduled.encode_in_pass(pass);
            true
        } else {
            false
        }
    }

    pub(crate) fn finish_unmerged(
        aov: Option<&Self>,
        encoder: &mut wgpu::CommandEncoder,
        encoded_in_pass: bool,
    ) {
        if !encoded_in_pass {
            if let Some(scheduled) = aov {
                scheduled.encode(encoder);
            }
        }
    }
}
