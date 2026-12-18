use super::*;
impl TemporalDenoiser {
    pub(super) fn prepare(
        &mut self,
        size: [u32; 2],
        materials: usize,
        meshes: usize,
        sample_tile: u32,
        off_axis: bool,
    ) -> Result<()> {
        let mut options = self.options;
        if sample_tile > 0 {
            if options.accumulate_guides {
                return Err("Experimental tile sampling requires current-frame OIDN guides".into());
            }
            if let Some(budget) = options.memory_budget.as_mut() {
                // Reserve the largest possible ring of tile counts before choosing a plan.
                let tiles = u64::from(size[0].div_ceil(sample_tile))
                    * u64::from(size[1].div_ceil(sample_tile));
                let slots = u64::from(self.options.requested().slots());
                *budget = budget
                    .checked_sub((tiles + 1) * slots * 4)
                    .ok_or("Tile counts exceed the temporal memory budget")?;
            }
        }

        let cost = match self.spatial {
            TemporalSpatial::None => plan::SpatialCost::None,
            TemporalSpatial::Custom(_) => plan::SpatialCost::Custom,
            _ => plan::SpatialCost::Oidn,
        };
        if let Some(p) = &mut self.passes {
            if p.sample_tile != sample_tile {
                return Err("Keep the sampling mode fixed throughout a temporal shot".into());
            }
            if p.size != size {
                return Err("Flush before changing temporal dimensions".into());
            }
            if materials as u32 > p.material_capacity
                || p.plan.stabilization_radius > 0 && meshes as u32 > p.mesh_capacity
            {
                let materials = materials.max(p.material_capacity as usize);
                let meshes = meshes.max(p.mesh_capacity as usize);
                let plans = options.plans(size, materials, meshes, cost, &p.gpu.device.limits())?;
                let updated = plans
                    .into_iter()
                    .find(|x| {
                        (
                            x.min,
                            x.max,
                            x.post_radius,
                            x.stabilization_radius,
                            x.reflection_motion,
                        ) == (
                            p.plan.min,
                            p.plan.max,
                            p.plan.post_radius,
                            p.plan.stabilization_radius,
                            p.plan.reflection_motion,
                        )
                    })
                    .ok_or("Growing revision tables would exceed the temporal memory budget")?;
                p.resize_tables(materials as u32, meshes as u32);
                p.plan = updated;
            }
            return Ok(());
        }
        let gpu = self.engine.inner.gpu.clone();
        let plans = options.plans(size, materials, meshes, cost, &gpu.device.limits())?;
        for plan in plans.into_iter().take(2) {
            let validation = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
            let oom = gpu.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
            let allocation = (|| -> Result<_> {
                let passes = Passes::new(
                    gpu.clone(),
                    size,
                    plan,
                    materials,
                    meshes,
                    self.options.stabilize_sparkle,
                    self.options.guide_window(cost, plan.max),
                    plan.reflection_motion,
                    self.planar_reflections,
                    sample_tile,
                    self.supplement,
                    off_axis,
                )?;
                let spatial = match &self.spatial {
                    TemporalSpatial::Oidn(weights) => Some((
                        crate::oidn_webgpu::Denoiser::new_offline(
                            &gpu,
                            size,
                            weights.as_deref(),
                            self.options.memory_budget,
                        )?,
                        crate::display::Display::new(gpu.clone(), size),
                    )),
                    _ => None,
                };
                Ok((passes, spatial))
            })();
            let exhausted = pollster::block_on(oom.pop()).is_some();
            let invalid = pollster::block_on(validation.pop());
            if exhausted {
                continue;
            }
            if let Some(e) = invalid {
                return Err(e.to_string().into());
            }
            let (passes, spatial) = allocation?;
            if let Some((oidn, display)) = spatial {
                self.oidn = Some(oidn);
                self.display = Some(display);
            }
            self.passes = Some(passes);
            return Ok(());
        }
        Err("Temporal GPU allocation failed after reducing the plan".into())
    }
}
