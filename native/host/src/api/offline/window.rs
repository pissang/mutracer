use super::*;

// Only for passes that overwrite all their outputs from retained inputs. A
// failed upload/copy, device loss or unfinished command rules out local replay.
pub(super) fn replay_compute<T>(
    gpu: &GpuDevice,
    stage: &'static str,
    mut run: impl FnMut() -> Result<T>,
) -> Result<T> {
    if !gpu.queue.observed.available() {
        return run();
    }
    let recording = crate::native_completion::Recording::new();
    let value = run()?;
    let mut batch = recording.finish();
    if let Err(error) = batch.verify_stage(gpu, stage) {
        gpu.loss.check()?;
        if !batch.replayable_hang() {
            return Err(error);
        }
        drop(value);
        drop(batch);
        native_log!("{error}; replaying {stage}");
        return super::super::checked_gpu(gpu, stage, run);
    }
    Ok(value)
}

impl TemporalDenoiser {
    fn accumulate(
        &self,
        i: u32,
        plan: TemporalPlan,
        acc: &Resource,
    ) -> Result<Option<[Resource; 3]>> {
        let neighbors = self.neighbors(i, self.count, plan.max);
        let p = self.passes.as_ref().unwrap();
        p.clear("rejects", 0, 64);
        let profile = std::env::var_os("MUTRACER_TEMPORAL_WINDOW_TIMING").is_some();
        if profile {
            GpuDevice::wait(&p.gpu.device)?;
        }
        let start = std::time::Instant::now();
        p.window(i, i, 0, true, false);
        for j in neighbors {
            p.window_pass(
                i,
                j,
                1,
                true,
                self.frames[&i].lighting_revision != self.frames[&j].lighting_revision,
                false,
                self.reuse(i, j),
            );
        }
        if self.supplement {
            p.dump_supplement(
                self.frames[&i].frame,
                i,
                self.frames[&i].base,
                self.supplement_cap,
                self.supplement_goal,
                self.supplement_radius,
            )?;
        }
        if let Some((entries, count)) = &self.frames[&i].supplement {
            p.supplement_blend(entries, *count);
        }
        p.window(i, i, 2, true, false);
        if profile {
            GpuDevice::wait(&p.gpu.device)?;
            eprintln!(
                "temporal window frame {} ms {:.3}",
                self.frames[&i].frame,
                start.elapsed().as_secs_f64() * 1000.
            );
        }
        p.dump_window(self.frames[&i].frame)?;

        p.copy(&p["window"], acc);
        Ok(self.oidn.as_ref().map(|_| {
            let packed = ["color", "albedo", "normal"].map(|name| p.alloc(name, p.bytes));
            p.pack(i, self.frames[&i].samples, acc, &packed);
            packed
        }))
    }

    pub(super) fn process_window(&mut self, i: u32, plan: TemporalPlan) -> Result<()> {
        let p = self.passes.as_ref().unwrap();
        let acc = p.alloc("Accumulated temporal frame", p.bytes);
        let packed = replay_compute(&p.gpu, "temporal accumulation", || {
            self.accumulate(i, plan, &acc)
        })?;
        let f = self.frames.get_mut(&i).unwrap();
        f.supplement = None;
        let mut coverage = None;
        let spatial = match &mut self.spatial {
            TemporalSpatial::None => Resource::Buffer(acc.buffer().clone()),
            TemporalSpatial::Custom(filter) => {
                let [alb, nrm] = f.custom.take().unwrap();
                let out = p.alloc("Custom temporal output", p.bytes);
                filter.denoise(
                    &p.gpu.device,
                    &p.gpu.queue,
                    p.size,
                    acc.buffer(),
                    alb.buffer(),
                    nrm.buffer(),
                    out.buffer(),
                )?;
                out
            }
            TemporalSpatial::Oidn(_) => {
                let [color, albedo, normal] = packed.unwrap();
                let display = self.display.as_mut().unwrap();
                display.set_window(self.raster_window);
                #[cfg(test)]
                crate::display::effects_tests::record_order("Denoise:SceneLinear");
                // Keep display state and user filters outside the retry boundary.
                let (hdr, preview) = replay_compute(&p.gpu, "temporal OIDN", || {
                    self.oidn.as_mut().unwrap().submit_offline(
                        &p.gpu,
                        [color.buffer(), albedo.buffer(), normal.buffer()],
                        f.samples,
                        plan.stabilization_radius > 0 && f.background.opaque_background(),
                    )
                })?;
                if plan.stabilization_radius > 0 {
                    coverage = Some(albedo);
                    Resource::Buffer(hdr)
                } else {
                    display.capture(
                        color.buffer(),
                        normal.buffer(),
                        albedo.buffer(),
                        color.buffer(),
                        Default::default(),
                        f.samples,
                    );
                    let composed = p.alloc("Display-linear temporal OIDN", p.bytes);
                    self.meter.apply(
                        &p.gpu,
                        &mut f.display,
                        p.size,
                        &preview,
                        1,
                        Some((f.epoch, f.frame)),
                        None,
                    )?;
                    display.compose_oidn_output(
                        &f.display.composition(),
                        &preview,
                        composed.buffer(),
                    )?;
                    composed
                }
            }
        };
        f.accumulated = Some(acc);
        if plan.post_radius == 0 {
            f.spatial = Some(spatial);
        } else {
            p.store_post_input(
                i,
                &spatial,
                match coverage.as_ref() {
                    Some(albedo) => PostInput::BottomUpHdr(albedo, f.samples),
                    None if self.oidn.is_some() => PostInput::Display,
                    None => PostInput::Scene,
                },
            );
        }
        Ok(())
    }
}
