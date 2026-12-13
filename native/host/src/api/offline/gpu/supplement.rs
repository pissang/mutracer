use super::*;
impl Passes {
    fn read_range<T: bytemuck::Pod>(
        &self,
        name: &str,
        bytes: std::ops::Range<u64>,
    ) -> Result<Vec<T>> {
        Ok(bytemuck::pod_collect_to_vec(&self.gpu.queue.read_buffer(
            &self.gpu.device,
            self[name].buffer().slice(bytes),
        )?))
    }
    fn linear_groups(count: u32) -> [u32; 2] {
        let groups = count.div_ceil(64).max(1);
        [groups.min(65535), groups.div_ceil(65535)]
    }
    /// Converts the current weight sums of slot `i` into a compact list of
    /// pixels with extra sample counts. `mirror` extrapolates past-only sums to
    /// a whole window; zero scores the sums as a complete window. With `hold`
    /// set to `(fraction, previous)`, pixels keep `floor(fraction · n)` of the
    /// counts that frame `i − 1` gave the surface they show when `previous`
    /// is true, and the counts of `i` are stored for frame `i + 1`.
    #[allow(clippy::too_many_arguments)]
    pub fn supplement_need(
        &self,
        i: u32,
        base: u32,
        cap: u32,
        goal: f32,
        mirror: f32,
        radius: u32,
        hold: Option<(f32, bool)>,
        sparse: bool,
        info: bool,
    ) -> Result<(Vec<u32>, Option<Vec<f32>>)> {
        let [w, h] = self.size;
        self.clear("supplementList", 0, 4);
        let reflected = if self.reflection_motion {
            "reflectedTotal"
        } else {
            "sum"
        };
        let (fraction, mut flags) = match hold {
            Some((fraction, previous)) => (fraction, u32::from(previous) | 2),
            None => (0., 0),
        };
        if sparse {
            flags |= 4;
        }
        let (previous, next) = if i % 2 == 0 {
            ("supplementHold1", "supplementHold0")
        } else {
            ("supplementHold0", "supplementHold1")
        };
        let tiles = if self.sample_tile > 0 {
            "sampleTiles"
        } else {
            "supplementUnused"
        };
        self.image_pass(
            "supplementNeed",
            &[
                w,
                h,
                i % self.plan.slots(),
                u32::from(self.reflection_motion),
                base,
                cap,
                goal.to_bits(),
                mirror.to_bits(),
                radius,
                fraction.to_bits(),
                flags,
                self.sample_tile,
            ],
            &[
                &self["sum"],
                &self[reflected],
                &self["surface"],
                &self["material"],
                &self["supplementList"],
                &self["supplementInfo"],
                &self["motion"],
                &self[previous],
                &self[next],
                &self[tiles],
            ],
        );
        let count = self.read_range::<u32>("supplementList", 0..4)?[0];
        let list = if count == 0 {
            Vec::new()
        } else {
            self.read_range("supplementList", 4..4 + u64::from(count) * 4)?
        };
        let info = if info {
            Some(self.read(&self["supplementInfo"])?)
        } else {
            None
        };
        Ok((list, info))
    }
    pub fn reflection_motion(&self) -> bool {
        self.reflection_motion
    }
    pub fn supplement_dump(&self) -> Option<&std::path::Path> {
        self.supplement_dump.as_deref()
    }
    /// Writes the requested extra samples as one byte per top-first pixel.
    /// With `MUTRACER_SUPPLEMENT_DUMP_INFO`, also writes four floats per pixel:
    /// surface and reflected weight sums, reflected share and extra samples.
    pub fn write_supplement_dump(&self, frame: u32, kind: &str, info: &[f32]) -> Result<()> {
        if let Some(path) = &self.supplement_dump {
            std::fs::create_dir_all(path)?;
            let need: Vec<u8> = info
                .chunks_exact(4)
                .map(|v| v[3].clamp(0., 255.) as u8)
                .collect();
            std::fs::write(path.join(format!("frame-{frame:04}.{kind}.u8")), need)?;
            if std::env::var_os("MUTRACER_SUPPLEMENT_DUMP_INFO").is_some() {
                std::fs::write(
                    path.join(format!("frame-{frame:04}.{kind}.f32")),
                    bytemuck::cast_slice(info),
                )?;
            }
        }
        Ok(())
    }
    /// Records the whole base-only window of slot `i` for selection diagnostics.
    pub fn dump_supplement(
        &self,
        frame: u32,
        i: u32,
        base: u32,
        cap: u32,
        goal: f32,
        radius: u32,
    ) -> Result<()> {
        if self.supplement_dump.is_some() {
            let (_, info) =
                self.supplement_need(i, base, cap, goal, 0., radius, None, false, true)?;
            self.write_supplement_dump(frame, "full", &info.unwrap())?;
        }
        Ok(())
    }
    /// Reads a separate supplement accumulation at the listed pixels.
    pub fn supplement_gather(
        &self,
        list: &[u32],
        base: u32,
        raw: &[wgpu::Buffer; 3],
        radiance: Option<&wgpu::Buffer>,
    ) -> Resource {
        let count = list.len() as u32;
        let mut words = Vec::with_capacity(list.len() + 1);
        words.push(count);
        words.extend_from_slice(list);
        let upload = Resource::Buffer(self.gpu.device.create_buffer_init(
            &wgpu::util::BufferInitDescriptor {
                label: Some("Supplement list"),
                contents: bytemuck::cast_slice(&words),
                usage: wgpu::BufferUsages::STORAGE,
            },
        ));
        let entries = self.alloc("Supplement entries", u64::from(count.max(1)) * 32);
        let [color, albedo, normal] = raw.clone().map(Resource::Buffer);
        let reflected = Resource::Buffer(
            radiance
                .cloned()
                .unwrap_or_else(|| self["supplementUnused"].buffer().clone()),
        );
        self.dispatch(
            "supplementGather",
            &[
                self.size[0],
                self.size[1],
                base,
                u32::from(radiance.is_some()),
            ],
            &[&upload, &color, &albedo, &normal, &reflected, &entries],
            Self::linear_groups(count),
        );
        entries
    }
    /// Adds gathered supplement samples to the current center before normalization.
    pub fn supplement_blend(&self, entries: &Resource, count: u32) {
        let reflected = if self.reflection_motion {
            "reflectedTotal"
        } else {
            "supplementUnused"
        };
        self.dispatch(
            "supplementBlend",
            &[count, u32::from(self.reflection_motion)],
            &[entries, &self["sum"], &self[reflected]],
            Self::linear_groups(count),
        );
    }
}
