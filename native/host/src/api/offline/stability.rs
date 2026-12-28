//! Stationary intervals, linear-depth cameras and the post-image ring.
use super::{
    Arc, BTreeMap, Passes, Resource, State, TemporalDenoiser,
    lighting::{LightPath, word},
    replay_compute,
};
use crate::{
    Result,
    layout::{header as h, mesh},
};
use glam::{DMat4, DVec4, Mat4};

pub(in crate::api) struct Camera {
    matrix: DMat4,
    inverse: DMat4,
    perspective: bool,
}
impl Camera {
    pub fn new(projection: Mat4, world: Mat4) -> Result<Self> {
        let mut rows = projection.as_dmat4().transpose();
        let perspective = projection.z_axis.w.abs() > 0.5;
        rows.z_axis = -DVec4::Z;
        rows.w_axis = DVec4::W;
        let matrix = rows.transpose() * world.as_dmat4().inverse();
        let inverse = matrix.inverse();
        if !inverse.is_finite() {
            return Err("Stabilization requires an invertible camera".into());
        }
        Ok(Self {
            matrix,
            inverse,
            perspective,
        })
    }
}

struct Pose {
    index: usize,
    geometry: usize,
    transform: [u32; 16],
    token: u32,
}

#[derive(Default)]
pub(super) struct Surfaces {
    previous: Option<Arc<Vec<u8>>>,
    poses: BTreeMap<u32, Pose>,
    token: u32,
}
impl Surfaces {
    pub fn capture(&mut self, scene: Arc<Vec<u8>>) -> Vec<[u32; 2]> {
        let u = |i| word(&scene, i);
        let mut rows = Vec::new();
        let ids = u(h::MESH_AOV_IDS);
        let mut same = BTreeMap::new();
        let mut poses = BTreeMap::new();
        for i in 0..u(h::MESH_COUNT) {
            let at = u(h::MESH_OFFSET) + i * mesh::WORDS;
            if u(at + mesh::FLAGS) & 1 != 0 {
                continue;
            }
            let id = if ids == 0 { i } else { u(ids + i) } as u32;
            let geometry = u(at + mesh::GEOMETRY);
            let transform = std::array::from_fn(|k| u(at + mesh::TRANSFORM + k) as u32);
            let old = self.poses.get(&id);
            let moved = old.is_some_and(|pose| {
                let prev = self.previous.as_ref().unwrap();
                pose.geometry != geometry
                    || pose.transform != transform
                    || !Arc::ptr_eq(prev, &scene)
                        && (!crate::commit_plan::batch_unchanged_payload(
                            prev, pose.index, &scene, i,
                        ) || !*same.entry(geometry).or_insert_with(|| {
                            crate::commit_plan::geometry_unchanged_payload(prev, &scene, geometry)
                                == Some(true)
                        }))
            });
            let token = match old {
                Some(pose) if !moved => pose.token,
                _ => {
                    self.token += 1;
                    self.token
                }
            };
            poses.insert(
                id,
                Pose {
                    index: i,
                    geometry,
                    transform,
                    token,
                },
            );
            if !moved {
                rows.push([id, token]);
            }
        }
        self.poses = poses;
        self.previous = Some(scene);
        rows.sort_unstable();
        rows
    }
}

impl Passes {
    pub(super) fn stability_kernels(&self) -> [&'static str; 3] {
        if self.plan.reflection_motion {
            [
                "captureStabilityReflections",
                "gatherStabilityReflections",
                "resolveStability",
            ]
        } else {
            ["captureStability", "gatherStability", "resolveStability"]
        }
    }

    pub(super) fn store_stability(&self, i: u32, rows: &[[u32; 2]]) {
        let [w, h] = self.size;
        let layer = |name: &str| {
            let Resource::Texture(view) = &self[name] else {
                unreachable!()
            };
            Resource::Texture(view.texture().create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(wgpu::TextureViewDimension::D2),
                base_array_layer: i % self.storage.cap(self.plan.stability_slots()),
                array_layer_count: Some(1),
                ..Default::default()
            }))
        };
        let intervals = self.table("intervals", rows);
        let colors = layer("colors");
        let low = layer("low");
        let keys = layer("keys");
        let mut resources = vec![
            &self["postOutput"],
            &self["surface"],
            &self["id"],
            &intervals,
            &colors,
            &low,
            &keys,
        ];
        if self.plan.reflection_motion {
            resources.extend([&self["motion"], &self["endpoints"], &self["meta"]]);
        }
        self.image_pass(
            self.stability_kernels()[0],
            &[w, h, i % self.slots(), rows.len() as u32],
            &resources,
        );
    }
    pub(super) fn stabilize(
        &self,
        i: u32,
        count: u32,
        frames: &BTreeMap<u32, State>,
        lights: &LightPath,
        blur: bool,
    ) -> Resource {
        let [w, h] = self.size;
        let radius = self.plan.stabilization_radius;
        let slots = self.storage.cap(self.plan.stability_slots());
        let center = frames[&i].camera.as_ref().unwrap();
        let mut taps = Vec::with_capacity(slots as usize);
        let range = i.saturating_sub(radius)..count.min(i + radius + 1);
        for j in std::iter::once(i).chain(range.filter(|&j| j != i)) {
            if !frames[&i].can_reuse_post(&frames[&j]) {
                continue;
            }
            let angle =
                std::f64::consts::FRAC_PI_2 * f64::from(i.abs_diff(j)) / f64::from(radius + 1);
            let strength = angle.cos().powi(2) * lights.weight(i, j, true);
            if strength < 0.003 {
                continue;
            }
            let source = frames[&j].camera.as_ref().unwrap();
            let mut tap = [0f32; 20];
            tap[..16].copy_from_slice(&(source.matrix * center.inverse).as_mat4().to_cols_array());
            tap[16..].copy_from_slice(&[
                (j % slots) as f32,
                u32::from(source.perspective) as f32
                    + if source.matrix == center.matrix {
                        2.
                    } else {
                        0.
                    },
                // The center tap carries the output frame sample count.
                if j == i {
                    frames[&i].samples as f32
                } else {
                    strength as f32
                },
                (0.96 * (1. - lights.weight(i, j, false).powi(2))) as f32,
            ]);
            taps.push(tap);
        }
        let flat = frames[&i].background.opaque_background();
        let params = [
            w,
            h,
            taps.len() as u32,
            center.perspective.into(),
            flat.into(),
        ];
        // The shader uses the binding length for circular frame distances.
        taps.resize(self.plan.stability_slots() as usize, [0.; 20]);
        let taps = self.table("taps", &taps);
        let [_, gather, resolve] = self.stability_kernels();
        self.image_pass(
            gather,
            &params,
            &[
                &taps,
                &self["colors"],
                &self["low"],
                &self["keys"],
                &self["linear"],
                &self["scratch"],
            ],
        );
        let out = self.alloc("Stabilized temporal output", self.bytes);
        if blur {
            self.image_pass("resolveBlurHDR", &params, &[&self["scratch"], &out]);
            return out;
        }
        // The next short window rewrites postOutput before reading it.
        self.image_pass(
            resolve,
            &params,
            &[&self["scratch"], &out, &self["postOutput"]],
        );
        out
    }
}

impl TemporalDenoiser {
    pub(super) fn finish_stabilized(
        &mut self,
        i: u32,
        motion: Option<[bool; 2]>,
    ) -> Result<Resource> {
        let p = self.passes.as_ref().unwrap();
        let hdr = replay_compute(&p.gpu, "temporal stabilization", || {
            Ok(p.stabilize(i, self.post, &self.frames, &self.lights, motion.is_some()))
        })?;
        let frame = self.frames.get_mut(&i).unwrap();
        let flat = frame.background.opaque_background();
        // Meter the unfiltered image. The history window has released sum.
        let meter = if motion.is_some() && frame.display.auto_exposure.is_some() {
            p.pack_blur_hdr(&hdr, &p["sum"], flat)?;
            &p["sum"]
        } else {
            &hdr
        };
        self.meter.apply(
            &p.gpu,
            &mut frame.display,
            p.size,
            meter.buffer(),
            1,
            Some((frame.epoch, frame.frame)),
            None,
        )?;
        if let Some(sides) = motion {
            p.pack_blur_hdr(p.blur(i, sides, &hdr, false)?, &hdr, flat)?;
        }
        self.display.as_mut().unwrap().compose_stabilized(
            &frame.display.composition(),
            frame.background,
            hdr.buffer(),
            p["postOutput"].buffer(),
        )?;
        Ok(hdr)
    }
}
