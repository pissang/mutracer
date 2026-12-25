use super::*;

impl Settings {
    pub fn resolve(
        shot: &Shot,
        overrides: &Overrides,
        fps: Option<u32>,
        preview: bool,
    ) -> Result<Self> {
        let output = &shot.output;
        let defaults = if preview {
            ([384, 216], 8, Denoise::None, 2)
        } else {
            (output.size, output.spp, output.denoise, 1)
        };
        let mut render = output.render;
        render.bounces = overrides.bounces.or(render.bounces);
        let denoise = overrides.denoise.unwrap_or(defaults.2);
        let this = Self {
            size: overrides.size.unwrap_or(defaults.0),
            spp: overrides.spp.unwrap_or(defaults.1),
            upscale: overrides.upscale.or(output.upscale),
            fps: fps.unwrap_or(output.fps),
            stride: defaults.3,
            seed: overrides.seed.unwrap_or(output.seed),
            seed_value: output.seed_value,
            sample_sequence_offset: output.sample_sequence_offset,
            sample_sequence: SampleSequence::resolve(overrides.sample_sequence.or(output.sample_sequence), denoise),
            sequence_stride: None,
            render,
            denoise,
            format: overrides.format,
            aovs: overrides.aovs,
            tracer: overrides.tracer.unwrap_or(output.tracer),
            gpu: overrides.gpu,
        };
        this.validate(shot.output.duration, "/output")?;
        shot.output
            .temporal
            .check_budget(this, shot.objects.len(), "/output/temporal")?;
        shot.output.temporal.check_offset(
            this,
            shot::frame_count(shot.output.duration, this.fps)? - 1,
            "/output",
        )?;
        Ok(this)
    }
    pub fn validate(self, duration: f64, pointer: &str) -> Result<()> {
        let relocate = |mut error: Error| {
            if let Some(path) = error
                .pointer
                .as_deref()
                .and_then(|path| path.strip_prefix("/output"))
            {
                error.pointer = Some(format!("{pointer}{path}"));
            }
            error
        };
        crate::temporal::validate_settings(self, pointer)?;
        if self.denoise == Denoise::Oidn3Temporal && self.spp != 1 {
            return Err(Error::validation(
                format!("{pointer}/spp"),
                "OIDN 3 Temporal uses one sample per frame",
                "Set spp to 1.",
            ));
        }
        if self.upscale.is_some_and(|v| !(1.0..=3.0).contains(&v))
            || self
                .upscale
                .is_some_and(|v| v > 1.0 && (self.denoise != Denoise::Oidn3Temporal || self.aovs))
        {
            return Err(Error::validation(
                format!("{pointer}/upscale"),
                "OIDN 3 reconstruction scale must be 1–3; upscaled surface guide exports are unsupported",
                "Use oidn3-temporal with upscale 1–3.",
            ));
        }

        shot::check_size(self.size).map_err(relocate)?;
        shot::check_samples(self.spp, self.sample_sequence_offset).map_err(relocate)?;
        self.render.check(&format!("{pointer}/render"))?;
        render_settings::denoiser_library(self.denoise, &format!("{pointer}/denoise"))?;
        shot::frame_count(duration, self.fps)?;
        if self.aovs && self.format != Format::Exr {
            return Err(Error::validation(
                "/aovs",
                "Surface guides require EXR frames",
                "Use --format exr --aovs.",
            ));
        }
        Ok(())
    }
    pub(super) fn trace_size(self) -> [u32; 2] {
        let scale = self.upscale.unwrap_or(1.0);
        self.size.map(|edge| (edge as f32 / scale).ceil() as u32)
    }
    pub fn offset(self, frame: u32, pointer: &str) -> Result<u32> {
        self.sample_sequence.offset(
            self.sample_sequence_offset,
            self.sequence_stride.unwrap_or(self.spp),
            frame,
            &format!("{pointer}/sampleSequenceOffset"),
        )
    }
    pub fn seed(self, frame: u32) -> u32 {
        match self.seed {
            Seed::Fixed => self.seed_value,
            Seed::Frame => self.seed_value.wrapping_add(frame),
        }
    }
}
