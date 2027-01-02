use super::*;
impl TemporalDenoiser {
    /// Enables experimental center-only supplemental samples before the first
    /// push. `goal` is the effective number of base-count frames each pixel
    /// should reach and `cap` limits the extra samples of one pixel. Selection
    /// uses the weakest support of hit pixels within `radius & 255` pixels, or
    /// their mean when bit 8 is set. Bits 16 to 19 feather the weakest
    /// selection over that many more pixels.
    #[doc(hidden)]
    pub fn experimental_supplement(&mut self, goal: f32, cap: u32, radius: u32) -> Result<()> {
        if self.passes.is_some() {
            return Err("Configure supplemental sampling before pushing frames".into());
        }
        if !(goal.is_finite()
            && goal >= 1.
            && (1..=64).contains(&cap)
            && radius & 255 <= 8
            && radius & !0xf_01ff == 0
            && radius >> 16 <= 8)
        {
            return Err(
                "Supplement goal must be at least 1, the cap 1..64 and the radius 0..8".into(),
            );
        }
        self.supplement_radius = radius;
        self.supplement = true;
        self.supplement_goal = goal;
        self.supplement_cap = cap;
        Ok(())
    }
    /// Lets each surface keep `floor(fraction · n)` of the `n` extra samples
    /// that the previous frame gave it, following the frame's motion. Zero
    /// selects every frame independently.
    #[doc(hidden)]
    pub fn experimental_supplement_hold(&mut self, fraction: f32) -> Result<()> {
        if !(0. ..1.).contains(&fraction) {
            return Err("Supplement hold must lie in [0, 1)".into());
        }
        self.supplement_hold = fraction;
        Ok(())
    }
    /// Runs the past-half estimate on every second pixel in each direction.
    /// Selection then takes the weakest visited pixel within the radius, or
    /// within one pixel when the radius is zero.
    #[doc(hidden)]
    pub fn experimental_supplement_sparse(&mut self, sparse: bool) {
        self.supplement_sparse = sparse;
    }
    /// Runs the past half of the newest frame's window and returns the pixels
    /// whose extrapolated history falls short of the goal. Frames without past
    /// history in their epoch request nothing.
    #[doc(hidden)]
    pub fn experimental_supplement_need(&mut self) -> Result<SupplementNeed> {
        let Some(i) = self.count.checked_sub(1) else {
            return Err("Push a frame before estimating supplemental samples".into());
        };
        let p = self.passes.as_ref().ok_or("Missing temporal passes")?;
        if !self.supplement || p.plan.max == 0 {
            return Err("Enable supplemental sampling with a temporal window".into());
        }
        let current = &self.frames[&i];
        let past = (1..=p.plan.max)
            .filter_map(|d| i.checked_sub(d))
            .filter(|j| self.frames.get(j).is_some_and(|f| f.epoch == current.epoch))
            .collect::<Vec<_>>();
        let past_frames = past.len() as u32;
        let gpu = p.gpu.clone();
        let goal = self.supplement_goal;
        let cap = self.supplement_cap;
        let radius = self.supplement_radius;
        let samples = current.base;
        let frame = current.frame;
        let hold = (self.supplement_hold > 0. && !past.is_empty()).then(|| {
            let previous = self.supplement_held == i.checked_sub(1)
                && i.checked_sub(1)
                    .and_then(|j| self.frames.get(&j))
                    .is_some_and(|f| f.epoch == current.epoch);
            (self.supplement_hold, previous)
        });
        if hold.is_some() {
            self.supplement_held = Some(i);
        }
        crate::api::checked_gpu(&gpu, "supplement estimate", || {
            let p = self.passes.as_ref().unwrap();
            let info = p.supplement_dump().is_some();
            if past.is_empty() && !info {
                return Ok(SupplementNeed {
                    pixels: Vec::new(),
                    past_frames,
                });
            }
            let sparse = self.supplement_sparse;
            p.window_estimate(i, i, 0, false, sparse);
            for &j in &past {
                p.window_pass(
                    i,
                    j,
                    1,
                    true,
                    self.frames[&i].lighting_revision != self.frames[&j].lighting_revision,
                    sparse,
                    self.reuse(i, j),
                );
            }
            // Extrapolate with the in-focus radius. Without past frames the
            // goal is unreachable, so the estimate leaves the frame unchanged.
            let window = p.plan.min.max(1);
            let mass = |k: u32| {
                (1..=k.min(window))
                    .map(|d| (window + 1 - d) as f32 / (window + 1) as f32)
                    .sum::<f32>()
            };
            let (pixels, info) = if past.is_empty() {
                let (_, info) =
                    p.supplement_need(i, samples, cap, 0., 1., radius, None, sparse, true)?;
                (Vec::new(), info)
            } else {
                let mirror = 1. + mass(window) / mass(past_frames);
                p.supplement_need(i, samples, cap, goal, mirror, radius, hold, sparse, info)?
            };
            if let Some(info) = info {
                p.write_supplement_dump(frame, "past", &info)?;
            }
            Ok(SupplementNeed {
                pixels,
                past_frames,
            })
        })
    }
    /// Attaches the separate accumulation of `render` at `pixels` to the newest
    /// frame's center. Neighboring frames continue to use its base samples.
    #[doc(hidden)]
    pub fn experimental_supplement_attach(
        &mut self,
        pixels: &[u32],
        render: &Render,
    ) -> Result<()> {
        let Some(i) = self.count.checked_sub(1) else {
            return Err("Push a frame before attaching supplemental samples".into());
        };
        if pixels.is_empty() {
            return Ok(());
        }
        if i < self.window {
            return Err("The frame's window already ran".into());
        }
        let (raw, radiance, size) = render.offline_supplement(&self.engine)?;
        let p = self.passes.as_ref().ok_or("Missing temporal passes")?;
        if size != p.size || radiance.is_some() != p.reflection_motion() {
            return Err(
                "Supplement render must match the temporal size and reflection capture".into(),
            );
        }
        let samples = self.frames[&i].base;
        let gpu = p.gpu.clone();
        let entries = crate::api::checked_gpu(&gpu, "supplement gather", || {
            Result::Ok(self.passes.as_ref().unwrap().supplement_gather(
                pixels,
                samples,
                &raw,
                radiance.as_ref(),
            ))
        })?;
        if std::env::var_os("MUTRACER_SUPPLEMENT_TIMING").is_some() {
            GpuDevice::wait(&gpu.device)?;
        }
        self.frames.get_mut(&i).unwrap().supplement = Some((entries, pixels.len() as u32));
        Ok(())
    }
}
