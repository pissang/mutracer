//! Scheduled single-pass AOV compute dispatches merged onto a beauty submission.

#[derive(Clone)]
pub(crate) struct ScheduledPass {
    pub(crate) pipeline: wgpu::ComputePipeline,
    pub(crate) groups: [wgpu::BindGroup; 4],
    pub(crate) workgroups: [u32; 2],
}

impl ScheduledPass {
    pub(crate) fn encode(&self, encoder: &mut wgpu::CommandEncoder) {
        let mut pass =
            crate::profiling::viewer::pass(encoder, crate::profiling::viewer::Stage::Auxiliary);
        pass.set_bind_group(0, &self.groups[0], &[]);
        self.encode_shared_scene(&mut pass);
    }

    pub(crate) fn encode_strip(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        frame: &wgpu::BindGroup,
        grid: crate::sampling_batch::dispatch::Grid,
    ) {
        let mut pass = crate::profiling::viewer::named_pass(
            encoder,
            crate::profiling::viewer::Stage::Auxiliary,
            Some("MuTracer merged AOV"),
        );
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &self.groups[0], &[]);
        pass.set_bind_group(1, &self.groups[1], &[]);
        pass.set_bind_group(2, frame, &[]);
        pass.set_bind_group(3, &self.groups[3], &[]);
        grid.dispatch(&mut pass);
    }

    pub(crate) fn encode_in_pass(&self, pass: &mut wgpu::ComputePass<'_>) {
        // Group 0 already holds the scene and TLAS bound by the path-trace pass.
        self.encode_shared_scene(pass);
    }

    fn encode_shared_scene(&self, pass: &mut wgpu::ComputePass<'_>) {
        pass.set_pipeline(&self.pipeline);
        for (i, group) in self.groups[1..].iter().enumerate() {
            pass.set_bind_group((i + 1) as u32, group, &[]);
        }
        pass.dispatch_workgroups(self.workgroups[0], self.workgroups[1], 1);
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
