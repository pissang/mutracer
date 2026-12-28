use super::*;

pub(super) fn compact_capture(off_axis: bool) -> &'static str {
    if off_axis {
        "captureReflectionsRegionCompact"
    } else {
        "captureReflectionsCompact"
    }
}

impl Passes {
    pub(in crate::api::offline) fn slots(&self) -> u32 {
        self.storage.cap(self.plan.slots())
    }
    fn material_slot(&self, i: u32) -> u32 {
        i % self.storage.cap(self.plan.max + 1)
    }
    pub(super) fn material_view(&self, i: u32) -> Resource {
        let Resource::Texture(view) = &self["material"] else {
            unreachable!()
        };
        Resource::Texture(view.texture().create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            base_array_layer: self.material_slot(i),
            array_layer_count: Some(1),
            ..Default::default()
        }))
    }
    pub(super) fn allocate_history(&mut self) {
        use wgpu::TextureFormat::*;
        let slots = self.slots();
        for (name, layers, format) in [
            ("surface", slots, Rgba16Float),
            ("motion", slots, Rg32Uint),
            ("material", self.storage.cap(self.plan.max + 1), R32Uint),
            ("raw", slots, Rgba16Float),
            (
                "guides",
                self.storage
                    .cap(self.plan.guide_slots(self.accumulate_guides)),
                Rg32Uint,
            ),
        ] {
            self.texture(name, layers, self.size, format);
        }
        self.key_texture("id", self.storage.ids);
    }
    pub(super) fn key_texture(&mut self, name: &'static str, planes: u32) {
        use wgpu::TextureFormat::*;
        self.texture(
            name,
            self.slots() * planes.max(1),
            self.size,
            if planes == 0 { Rgba32Uint } else { R32Uint },
        );
    }
    pub(super) fn alias(&mut self, name: &'static str, source: &str) {
        self.resources
            .insert(name, Resource::Buffer(self[source].buffer().clone()));
    }
    // The window output is copied before post runs. Gathering stability in
    // turn starts only once both directions of post matching have finished.
    pub(super) fn borrow_window(&mut self) {
        self.alias("map", "sum");
        self.alias("reverse", "window");
        if self.reflection_motion {
            self.alias("postSum", "reflectedTotal");
        } else {
            self.buffer("postSum", self.bytes);
        }
    }
    pub(in crate::api::offline) fn promote(&mut self, next: Storage) -> Result<()> {
        if self.storage == next {
            return Ok(());
        }
        let mut pending = Vec::new();
        let oom = self
            .gpu
            .device
            .push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        for (key, changed, kernel) in [
            ("id", self.storage.ids != next.ids, "expandIds"),
            (
                "endpoints",
                self.storage.endpoints != next.endpoints,
                "expandEndpoints",
            ),
        ] {
            if changed {
                self.key_texture("expanded", 0);
                pending.push((key, kernel, self.resources.remove("expanded").unwrap()));
            }
        }
        if pollster::block_on(oom.pop()).is_some() {
            return Err("Failed to allocate wide temporal keys".into());
        }
        for (key, kernel, dst) in pending {
            self.dispatch_layers(
                kernel,
                &[],
                &[&self[key], &dst],
                self.size.map(|v| v.div_ceil(8)),
                self.slots(),
            );
            self.resources.insert(key, dst);
        }
        self.storage = next;
        Ok(())
    }
    pub fn capture(
        &self,
        i: u32,
        guides: &[Resource; 9],
        meta: &[f32; 20],
        revisions: &[[u32; 2]],
        raw: bool,
    ) {
        let [w, h] = self.size;
        let s = i % self.slots();
        let g = self.guide_slot(i);
        let [
            depth,
            normal,
            rough,
            albedo,
            color,
            motion,
            id,
            guide_normal,
            _,
        ] = guides;
        let mut encoder = self.gpu.device.create_command_encoder(&Default::default());
        encoder.clear_buffer(
            self["overflow"].buffer(),
            u64::from(s) * 131072,
            Some(131072),
        );
        self.gpu.stage_copy(
            &mut encoder,
            self["meta"].buffer(),
            u64::from(s) * 80,
            bytemuck::cast_slice(meta),
        );
        self.gpu.queue.submit([encoder.finish()]);
        self.image_pass(
            "capture",
            &[
                w,
                h,
                s,
                raw.into(),
                self.reflection_motion.into(),
                self.material_slot(i),
            ],
            &[
                depth,
                normal,
                rough,
                albedo,
                color,
                motion,
                &self["surface"],
                &self["raw"],
                &self["motion"],
                &self["overflow"],
                &self["material"],
            ],
        );
        self.image_pass(
            if self.storage.ids > 0 {
                "idSnapshotCompact"
            } else {
                "idSnapshot"
            },
            &[w, h, s, 0, 0, 0, 0, revisions.len() as u32],
            &[id, &self.table("revision", revisions), &self["id"], motion],
        );
        self.image_pass(
            "guideSnapshot",
            &[w, h, g],
            &[albedo, guide_normal, &self["guides"]],
        );
    }
    pub fn capture_reflections(
        &self,
        index: u32,
        samples: u32,
        radiance: wgpu::Buffer,
        records: wgpu::Buffer,
        albedo: &Resource,
        hdr: &Resource,
    ) {
        let [w, h] = self.size;
        self.image_pass(
            if self.storage.endpoints > 0 {
                compact_capture(self.off_axis)
            } else {
                reflection_capture_kernel(self.off_axis)
            },
            &[w, h, index % self.slots(), samples],
            &[
                &Resource::Buffer(radiance),
                albedo,
                &Resource::Buffer(records),
                hdr,
                &self["reflected"],
                &self["endpoints"],
                &self["meta"],
            ],
        );
    }
}

impl Passes {
    pub(super) fn allocate_stability(&mut self) {
        use wgpu::TextureFormat::*;
        for (name, format) in [
            ("colors", Rgba16Float),
            ("low", Rgba16Float),
            ("keys", Rgba32Uint),
        ] {
            self.texture(
                name,
                self.storage.cap(self.plan.stability_slots()),
                self.size,
                format,
            );
        }
        self.alias("scratch", "map");
        self.resources.insert(
            "linear",
            Resource::Sampler(self.gpu.device.create_sampler(&wgpu::SamplerDescriptor {
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                ..Default::default()
            })),
        );
    }
}
