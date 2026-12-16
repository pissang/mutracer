use super::{Result, Scene, h, invalid};
use crate::layout::{volume as v, volume_shape as shape, volume_table as table};
use glam::Mat4;
use serde::Deserialize;

const LIMIT: usize = (table::WORDS - table::DATA) / v::WORDS;

/// Local bounds of a participating medium.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VolumeBounds {
    /// Required finite lower corner, strictly below max on each axis.
    pub min: [f32; 3],
    /// Required finite upper corner.
    pub max: [f32; 3],
}

fn white() -> [f32; 3] {
    [1.; 3]
}

/// The shape inside the local bounds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
#[repr(u32)]
pub enum VolumeShape {
    /// Fill the bounds (default).
    #[default]
    Box = shape::BOX as u32,
    /// Ellipsoid inscribed in the bounds.
    Ellipsoid = shape::ELLIPSOID as u32,
}

/// World-space density modulation. Use `new` for default values.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct SceneVolumeNoise {
    /// Required positive, finite largest feature size on each world axis.
    pub size: [f32; 3],
    /// Fractal layers, 1–6. Default 4.
    #[serde(default = "octaves")]
    pub octaves: u32,
    /// Approximate filled fraction in [0, 1]. Default 0.5.
    #[serde(default = "coverage")]
    pub coverage: f32,
    /// Transition width in [0, 1]. Zero gives a hard threshold. Default 0.3.
    #[serde(default = "softness")]
    pub softness: f32,
    /// Finite world-space offset. Default zero.
    #[serde(default)]
    pub offset: [f32; 3],
    /// Nonnegative, finite distortion in multiples of size. Default zero.
    #[serde(default)]
    pub warp: f32,
}

fn octaves() -> u32 {
    4
}
fn coverage() -> f32 {
    0.5
}
fn softness() -> f32 {
    0.3
}

impl SceneVolumeNoise {
    /// Sets the largest feature size and defaults all other fields.
    pub fn new(size: [f32; 3]) -> Self {
        Self {
            size,
            octaves: octaves(),
            coverage: coverage(),
            softness: softness(),
            offset: [0.; 3],
            warp: 0.,
        }
    }

    fn validate(&self) -> Result<()> {
        if !self.size.iter().all(|x| x.is_finite() && *x > 0.)
            || !(1..=6).contains(&self.octaves)
            || !(0.0..=1.0).contains(&self.coverage)
            || !(0.0..=1.0).contains(&self.softness)
            || !self.offset.iter().all(|x| x.is_finite())
            || !self.warp.is_finite()
            || self.warp < 0.
        {
            return Err(invalid(
                "Invalid volume noise size, octaves, coverage, softness, offset or warp",
            ));
        }
        Ok(())
    }
}

/// A bounded participating medium. Create one with [`SceneVolume::new`].
/// Overlapping volumes add extinction.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SceneVolume {
    /// Required local bounds.
    pub bounds: VolumeBounds,
    /// Nonnegative finite extinction per world unit at base height before modulation. Zero disables the volume.
    pub density: f32,
    /// Single-scattering albedo in [0, 1]. Default white.
    #[serde(default = "white")]
    pub color: [f32; 3],
    /// Henyey–Greenstein anisotropy in [-0.999, 0.999]. Default 0.
    #[serde(default)]
    pub anisotropy: f32,
    /// Default box.
    #[serde(default)]
    pub shape: VolumeShape,
    /// Finite, invertible affine local-to-world matrix in column-major order. Default identity.
    #[serde(default, deserialize_with = "deserialize_transform")]
    pub transform: Mat4,
    /// Nonnegative finite exponential decay per world unit along +Y. Default 0.
    #[serde(default)]
    pub height_falloff: f32,
    /// Finite world Y for the specified density. Defaults to the shape's lowest world Y.
    pub base_height: Option<f32>,
    /// Inward fade as a fraction of radius or half-extent in [0, 1]. Default 0.
    #[serde(default)]
    pub edge_fade: f32,
    /// Density modulation. Default none.
    pub noise: Option<SceneVolumeNoise>,
}

fn deserialize_transform<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Mat4, D::Error> {
    let columns = Option::<[f32; 16]>::deserialize(deserializer)?;
    Ok(columns
        .as_ref()
        .map_or(Mat4::IDENTITY, Mat4::from_cols_array))
}

impl SceneVolume {
    /// Creates a uniform white box. `Scene::set_volumes` validates all fields.
    pub fn new(bounds: VolumeBounds, density: f32) -> Self {
        Self {
            bounds,
            density,
            color: white(),
            anisotropy: 0.,
            shape: VolumeShape::Box,
            transform: Mat4::IDENTITY,
            height_falloff: 0.,
            base_height: None,
            edge_fade: 0.,
            noise: None,
        }
    }

    fn validate(&self) -> Result<()> {
        let VolumeBounds { min, max } = self.bounds;
        if !(0..3).all(|i| min[i].is_finite() && max[i].is_finite() && min[i] < max[i]) {
            return Err(invalid("Volume bounds require finite min < max"));
        }
        let transform = self.transform.as_dmat4();
        let half =
            (glam::DVec3::from(max.map(f64::from)) - glam::DVec3::from(min.map(f64::from))) * 0.5;
        let linear = glam::DMat3::from_mat4(transform) * glam::DMat3::from_diagonal(half);
        if !transform.is_finite()
            || transform.row(3) != glam::DVec4::W
            || !linear.inverse().as_mat3().is_finite()
        {
            return Err(invalid(
                "Volume transform must be finite, affine and invertible with representable inverse extents",
            ));
        }
        if !self.height_falloff.is_finite()
            || self.height_falloff < 0.
            || self.base_height.is_some_and(|h| !h.is_finite())
            || !(0.0..=1.0).contains(&self.edge_fade)
        {
            return Err(invalid("Invalid volume height or edge fade"));
        }
        if let Some(noise) = self.noise {
            noise.validate()?;
        }
        if !self.density.is_finite()
            || self.density < 0.
            || !self.color.iter().all(|c| (0.0..=1.0).contains(c))
            || !(-0.999..=0.999).contains(&self.anisotropy)
        {
            return Err(invalid(
                "Expected nonnegative volume density, color in [0,1] and anisotropy in [-0.999,0.999]",
            ));
        }
        Ok(())
    }
}

impl Scene {
    /// Replaces all volumes (default empty). Accepts up to eight. Invalid values
    /// leave the scene unchanged. Changes require a full scene update.
    /// Fog attenuates surface caustics from light tracing and photon mapping.
    /// The radiance cache is inactive while any volume has positive density.
    pub fn set_volumes(&mut self, volumes: &[SceneVolume]) -> Result<()> {
        if volumes.len() > LIMIT {
            return Err(invalid("Too many scene volumes"));
        }
        for b in volumes {
            b.validate()?;
        }
        if self.volumes != volumes {
            self.volumes = volumes.to_vec();
            self.dirty.get_mut().unwrap().structure = true;
            self.changed();
        }
        Ok(())
    }

    pub(super) fn encode_volumes(&self, words: &mut Vec<u32>) {
        if self.volumes.is_empty() {
            words[h::VOLUMES] = 0;
            return;
        }
        let mut at = words[h::VOLUMES] as usize;
        if at == 0 {
            at = words.len();
            words[h::VOLUMES] = at as u32;
            words.resize(at + table::WORDS, 0);
        }
        words[at..at + table::WORDS].fill(0);
        words[at + table::COUNT] = self.volumes.len() as u32;
        for (i, b) in self.volumes.iter().enumerate() {
            let base = at + table::DATA + i * v::WORDS;
            for (field, data) in [
                (v::MIN, b.bounds.min),
                (v::MAX, b.bounds.max),
                (v::COLOR, b.color),
            ] {
                words[base + field..base + field + 3].copy_from_slice(&data.map(f32::to_bits));
            }
            words[base + v::DENSITY] = b.density.to_bits();
            words[base + v::ANISOTROPY] = b.anisotropy.to_bits();
            words[base + v::SHAPE] = b.shape as u32;
            words[base + v::HEIGHT_FALLOFF] = b.height_falloff.to_bits();
            words[base + v::EDGE_FADE] = b.edge_fade.to_bits();
            if b.transform != Mat4::IDENTITY {
                let m = b.transform.to_cols_array();
                words[base + v::HAS_TRANSFORM] = 1;
                words[base + v::TRANSFORM..base + v::TRANSFORM + m.len()]
                    .copy_from_slice(&m.map(f32::to_bits));
            }
            if let Some(height) = b.base_height {
                words[base + v::HAS_BASE_HEIGHT] = 1;
                words[base + v::BASE_HEIGHT] = height.to_bits();
            }
            if let Some(n) = b.noise {
                words[base + v::HAS_NOISE] = 1;
                words[base + v::SIZE..base + v::SIZE + 3]
                    .copy_from_slice(&n.size.map(f32::to_bits));
                words[base + v::OCTAVES] = n.octaves;
                words[base + v::COVERAGE] = n.coverage.to_bits();
                words[base + v::SOFTNESS] = n.softness.to_bits();
                words[base + v::OFFSET..base + v::OFFSET + 3]
                    .copy_from_slice(&n.offset.map(f32::to_bits));
                words[base + v::WARP] = n.warp.to_bits();
            }
        }
        words[h::LENGTH] = words.len() as u32;
    }
}

pub(crate) fn validate_table(words: &[u8]) -> Result<()> {
    let read = |i: usize| u32::from_le_bytes(words[i * 4..i * 4 + 4].try_into().unwrap());
    let count = read(table::COUNT) as usize;
    if !(1..=LIMIT).contains(&count) {
        return Err(invalid("Invalid scene volume count"));
    }
    if words[(table::DATA + count * v::WORDS) * 4..]
        .iter()
        .any(|&x| x != 0)
    {
        return Err(invalid("Unused scene volume entries must be zero"));
    }
    for i in 0..count {
        let base = table::DATA + i * v::WORDS;
        let value = |j| f32::from_bits(read(base + j));
        let vec = |j| [value(j), value(j + 1), value(j + 2)];
        let enabled = |flag, start, end| match read(base + flag) {
            0 if (start..end).all(|j| read(base + j) == 0) => Ok(false),
            1 => Ok(true),
            _ => Err(invalid("Invalid volume flag or nonzero disabled field")),
        };
        if (v::RESERVED..v::WORDS).any(|j| read(base + j) != 0) {
            return Err(invalid("Reserved volume words must be zero"));
        }
        SceneVolume {
            shape: match read(base + v::SHAPE) as usize {
                shape::BOX => VolumeShape::Box,
                shape::ELLIPSOID => VolumeShape::Ellipsoid,
                _ => return Err(invalid("Invalid volume shape")),
            },
            transform: if enabled(v::HAS_TRANSFORM, v::TRANSFORM, v::HEIGHT_FALLOFF)? {
                Mat4::from_cols_array(&std::array::from_fn(|j| value(v::TRANSFORM + j)))
            } else {
                Mat4::IDENTITY
            },
            height_falloff: value(v::HEIGHT_FALLOFF),
            base_height: enabled(v::HAS_BASE_HEIGHT, v::BASE_HEIGHT, v::EDGE_FADE)?
                .then(|| value(v::BASE_HEIGHT)),
            edge_fade: value(v::EDGE_FADE),
            noise: enabled(v::HAS_NOISE, v::SIZE, v::RESERVED)?.then(|| SceneVolumeNoise {
                size: vec(v::SIZE),
                octaves: read(base + v::OCTAVES),
                coverage: value(v::COVERAGE),
                softness: value(v::SOFTNESS),
                offset: vec(v::OFFSET),
                warp: value(v::WARP),
            }),
            bounds: VolumeBounds {
                min: vec(v::MIN),
                max: vec(v::MAX),
            },
            color: vec(v::COLOR),
            density: value(v::DENSITY),
            anisotropy: value(v::ANISOTROPY),
        }
        .validate()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{
        Backend, Camera, ConvergeOptions, Engine, EngineOptions, PixelKind, Render, RenderSettings,
        RenderSize,
    };
    use crate::scene_api::{Geometry, Mesh, OpenPbrMaterial};

    fn fog(density: f32) -> SceneVolume {
        let mut fog = SceneVolume::new(
            VolumeBounds {
                min: [-2., -2., 1.],
                max: [2., 2., 2.],
            },
            density,
        );
        fog.color = [0.; 3];
        fog
    }

    fn camera(scene: &mut Scene) {
        let mut camera = Camera {
            projection: 1,
            ..Default::default()
        };
        camera.world_matrix[14] = 3.;
        scene.set_default_camera(Some(camera));
    }

    fn fixture() -> Scene {
        let mut scene = Scene::new();
        let g = scene
            .add_geometry(Geometry::new(
                vec![-4., -4., 0., 4., -4., 0., 0., 4., 0.],
                vec![0, 1, 2],
            ))
            .unwrap();
        let mut m = OpenPbrMaterial::default();
        m.values.emission_strength = 2.;
        let m = scene.add_material(m).unwrap();
        scene.add_mesh(Mesh::new(g, m)).unwrap();
        camera(&mut scene);
        scene
    }

    #[test]
    fn volume_table_is_checked_and_failed_edits_are_atomic() {
        let mut s = fixture();
        s.set_volumes(&[fog(0.2); LIMIT]).unwrap();
        let bytes = s.descriptor().unwrap();
        assert!(s.set_volumes(&[fog(f32::NAN)]).is_err());
        assert_eq!(bytes, s.descriptor().unwrap());
        let at = u32::from_le_bytes(
            bytes[4 * h::VOLUMES..4 * h::VOLUMES + 4]
                .try_into()
                .unwrap(),
        ) as usize;
        assert!(at >= h::WORDS);
        for (word, bits) in [
            (h::VOLUMES, u32::MAX),
            (at, 0),
            (at, LIMIT as u32 + 1),
            (at + table::DATA + v::SHAPE, 2),
            (at + table::DATA + v::HAS_TRANSFORM, 1),
            (at + table::DATA + v::HAS_BASE_HEIGHT, 2),
            (at + table::DATA + v::EDGE_FADE, 1.1f32.to_bits()),
            (at + table::DATA + v::HAS_NOISE, 1),
            (at + table::DATA + v::WARP, 1),
            (at + table::DATA + v::COLOR, (-1f32).to_bits()),
            (at + table::DATA + v::DENSITY, f32::NAN.to_bits()),
        ] {
            let mut invalid = bytes.to_vec();
            invalid[word * 4..word * 4 + 4].copy_from_slice(&bits.to_le_bytes());
            assert!(Scene::validate_descriptor(&invalid).is_err());
        }
        let mut volumes = [fog(0.2); LIMIT];
        let last = &mut volumes[LIMIT - 1];
        last.shape = VolumeShape::Ellipsoid;
        last.noise = Some(SceneVolumeNoise::new([2.; 3]));
        s.set_volumes(&volumes).unwrap();
        let encoded = s.descriptor().unwrap();
        Scene::validate_descriptor(&encoded).unwrap();
        let words: Vec<u32> = bytemuck::pod_collect_to_vec(&encoded);
        let first = words[h::VOLUMES] as usize + table::DATA;
        let last = first + (LIMIT - 1) * v::WORDS;
        assert_eq!(words[first + v::SHAPE], shape::BOX as u32);
        assert_eq!(words[last + v::SHAPE], shape::ELLIPSOID as u32);
        for base in [first, last] {
            for j in v::RESERVED..v::WORDS {
                let mut dirty = words.clone();
                dirty[base + j] = 1;
                assert!(Scene::validate_descriptor(bytemuck::cast_slice(&dirty)).is_err());
            }
        }
        let mut legacy = bytes.to_vec();
        legacy[0..4].copy_from_slice(&8u32.to_le_bytes());
        assert!(
            Scene::validate_descriptor(&legacy)
                .unwrap_err()
                .to_string()
                .contains("v9")
        );
        legacy[h::VOLUMES * 4..h::VOLUMES * 4 + 4].fill(0);
        Scene::validate_descriptor(&legacy).unwrap();
        s.set_volumes(&[]).unwrap();
        let clear = s.descriptor().unwrap();
        assert_eq!(clear[h::VOLUMES * 4..h::VOLUMES * 4 + 4], [0; 4]);
    }

    #[test]
    fn aot_preserves_transformed_height_and_noise_across_target_requests() {
        use crate::layout::{continuation as mode, ray_uniform as rt};
        let _test = crate::abi_test_lock();
        let _entry = crate::entry_lock();
        crate::runtime::init();
        let mut scene = fixture();
        let mut volume = fog(0.25);
        volume.shape = VolumeShape::Ellipsoid;
        volume.transform = Mat4::from_cols_array(&[
            1., 1.5, 0., 0., 0., 2., 0., 0., 0., 0., 1., 0., 1., 6., -1., 1.,
        ]);
        volume.height_falloff = 0.5;
        volume.edge_fade = 0.25;
        volume.anisotropy = -0.999;
        volume.noise = Some(SceneVolumeNoise {
            octaves: 6,
            warp: 1.25,
            offset: [-1., 2., 0.5],
            softness: 0.,
            coverage: 0.75,
            ..SceneVolumeNoise::new([2., 3., 4.])
        });
        scene.set_volumes(&[volume]).unwrap();
        let bytes = scene.descriptor().unwrap();
        let (_, _, retained) = crate::scene::prepare_retained(&bytes, true).unwrap();
        let camera = u32::from_le_bytes(
            bytes[h::CAMERA_OFFSET * 4..h::CAMERA_OFFSET * 4 + 4]
                .try_into()
                .unwrap(),
        ) as usize
            * 4;
        for request in [mode::BOX, mode::COMPACT, mode::COUNT, mode::PROBE, mode::ON] {
            let packet = retained
                .target_with_reflections(
                    &crate::settings::RenderSettings {
                        bounces: 6,
                        ..Default::default()
                    },
                    [16, 16],
                    0,
                    0,
                    true,
                    &bytes[camera..camera + 128],
                    &Default::default(),
                    false,
                    false,
                    false,
                    false,
                    None,
                    request,
                )
                .unwrap();
            assert_eq!(
                packet.volume,
                if request == mode::BOX { 0 } else { request }
            );
            assert_eq!(packet.trace.len(), rt::TRACKING_BYTES);
            let record: Vec<f32> =
                bytemuck::pod_collect_to_vec(&packet.trace[rt::VOLUME_RECORDS..]);
            // World Y spans 6 ± hypot(3,4), so the default base is 1.
            assert_eq!(&record[12..16], &[1., 6., 0.5, 1.]);
            assert_eq!(&record[19..24], &[-0.999, 0.25, 0.5, 1., 1.]);
            assert_eq!(
                &record[24..36],
                &[2., 3., 4., 6., -1., 2., 0.5, 0.75, 0., 0.25, 1., 1.25]
            );
        }
    }

    fn check_sun_shadow(engine: &Engine, render: &Render) {
        // The camera looks down -Z. A black side wall outside the image
        // blocks the +X light only for the upper half of the fog slab.
        let mut scene = Scene::new();
        camera(&mut scene);
        let mut slab = fog(0.5);
        slab.color = [0.7, 0., 0.];
        scene.set_volumes(&[slab]).unwrap();
        let wall = scene
            .add_geometry(Geometry::new(
                vec![3., 0., -2., 3., 0., 5., 3., 4., 5., 3., 4., -2.],
                vec![0, 1, 2, 0, 2, 3],
            ))
            .unwrap();
        let mut black = OpenPbrMaterial::default();
        black.values.color = [0.; 3];
        black.values.ior = 1.;
        let m = scene.add_material(black).unwrap();
        scene.add_mesh(Mesh::new(wall, m)).unwrap();
        scene
            .add_light(crate::scene_api::Light::Directional {
                color: [1.; 3],
                intensity: 10.,
                transform: glam::Mat4::from_rotation_y(std::f32::consts::FRAC_PI_2),
            })
            .unwrap();
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        super::super::gpu_tests::wait_for_commit(render);
        render.converge(ConvergeOptions::new(16)).unwrap();
        let hdr = render.read_pixels(PixelKind::Hdr).unwrap();
        let mut halves = [0.; 2];
        for (i, p) in hdr.data.chunks_exact(4).enumerate() {
            assert_eq!(&p[1..3], &[0.; 2]);
            halves[i / 512] += p[0] / 512.;
        }
        eprintln!("Sun through fog, shaded/lit {halves:?}");
        assert!(halves[1] > 0.02 && halves[0] < 0.25 * halves[1]);
    }

    #[test]
    #[ignore = "requires a hardware ray query GPU"]
    fn active_volumes_suspend_and_restore_the_requested_cache() {
        let _lock = crate::abi_test_lock();
        for backend in [Backend::Software, Backend::Hardware] {
            let engine = Engine::new(EngineOptions { backend }).unwrap();
            let render = Render::new(
                &engine,
                RenderSettings {
                    max_samples: 2,
                    radiance_cache_samples: 2,
                    size: RenderSize::Fixed {
                        width: 32,
                        height: 32,
                    },
                    ..Default::default()
                },
            )
            .unwrap();
            let mut scene = fixture();
            let mut noisy = fog(0.2);
            noisy.noise = Some(SceneVolumeNoise::new([1.; 3]));
            for volumes in [
                vec![],
                vec![fog(0.2)],
                vec![noisy],
                vec![fog(0.)],
                vec![fog(0.1)],
                vec![],
            ] {
                scene.set_volumes(&volumes).unwrap();
                engine.set_scene_object(&scene).unwrap();
                engine.update().unwrap();
                super::super::gpu_tests::wait_for_commit(&render);
                render.converge(ConvergeOptions::new(2)).unwrap();
                assert_eq!(render.settings().unwrap().radiance_cache_samples, 2);
                let id = render.audit_context_id().unwrap();
                let table =
                    crate::context::blocking(|| crate::context::radiance_cache_buffer(id)).unwrap();
                assert_eq!(
                    table.is_some(),
                    volumes.iter().all(|v| v.density == 0.),
                    "{backend:?}"
                );
            }
        }
    }

    #[test]
    #[ignore = "requires a hardware ray query GPU"]
    fn fog_extinction_and_recommit_on_both_backends() {
        for backend in [Backend::Software, Backend::Hardware] {
            let engine = Engine::new(EngineOptions { backend }).unwrap();
            let render = Render::new(
                &engine,
                RenderSettings {
                    max_samples: 16,
                    size: RenderSize::Fixed {
                        width: 32,
                        height: 32,
                    },
                    ..Default::default()
                },
            )
            .unwrap();
            let mut scene = fixture();
            let mut measure = |volumes: &[SceneVolume]| {
                scene.set_volumes(volumes).unwrap();
                engine.set_scene_object(&scene).unwrap();
                engine.update().unwrap();
                super::super::gpu_tests::wait_for_commit(&render);
                render.converge(ConvergeOptions::new(16)).unwrap();
                assert_eq!(render.backend().unwrap().0, backend);
                let hdr = render.read_pixels(PixelKind::Hdr).unwrap();
                assert!(hdr.data.iter().all(|f| f.is_finite()));
                hdr.data.chunks_exact(4).map(|p| p[0]).sum::<f32>() / 1024.
            };
            let clear = measure(&[]);
            assert!(clear > 0.);
            assert_eq!(measure(&[fog(0.)]), clear);
            for n in 1..=2 {
                let ratio = measure(&vec![fog(std::f32::consts::LN_2); n]) / clear;
                eprintln!("{backend:?} {n} layers transmittance {ratio}");
                assert!((ratio - 0.5f32.powi(n as i32)).abs() < 0.03);
            }
            let mut modulated = fog(std::f32::consts::LN_2);
            let mut noise = SceneVolumeNoise::new([1.; 3]);
            noise.softness = 0.;
            noise.coverage = 0.;
            modulated.noise = Some(noise);
            assert!((measure(&[modulated]) / clear - 1.).abs() < 0.03);
            noise.coverage = 1.;
            modulated.noise = Some(noise);
            assert!((measure(&[modulated]) / clear - 0.5).abs() < 0.03);
            assert_eq!(measure(&[]), clear);
            check_sun_shadow(&engine, &render);
        }
    }
}
