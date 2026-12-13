use super::{Result, Scene, h, invalid};
use crate::layout::{volume as v, volume_table as table};

const LIMIT: usize = (table::WORDS - table::DATA) / v::WORDS;

/// World-space bounds of a homogeneous fog box.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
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

/// A static, homogeneous participating medium. Overlapping boxes add extinction.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SceneVolume {
    /// Required world-space box.
    pub bounds: VolumeBounds,
    /// Required finite, nonnegative extinction per world unit. Zero disables this box.
    pub density: f32,
    /// Single-scattering albedo in [0, 1]. JSON defaults to white.
    #[serde(default = "white")]
    pub color: [f32; 3],
    /// Henyey–Greenstein anisotropy in [-0.999, 0.999]. JSON defaults to 0.
    #[serde(default)]
    pub anisotropy: f32,
}

impl SceneVolume {
    fn validate(&self) -> Result<()> {
        let VolumeBounds { min, max } = self.bounds;
        if !(0..3).all(|i| {
            min[i].is_finite()
                && max[i].is_finite()
                && min[i] < max[i]
                && ((2.0 / (max[i] as f64 - min[i] as f64)) as f32).is_finite()
        }) {
            return Err(invalid(
                "Volume bounds require finite min < max and representable inverse extents",
            ));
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
    /// Replaces all fog boxes (default empty). Accepts up to eight. Invalid values
    /// leave the scene unchanged. Changes require a full scene update.
    /// Fog attenuates surface caustics from light tracing and photon mapping.
    /// Active fog requires `radiance_cache_samples` to be zero.
    pub fn set_volumes(&mut self, boxes: &[SceneVolume]) -> Result<()> {
        if boxes.len() > LIMIT {
            return Err(invalid("Too many scene volumes"));
        }
        for b in boxes {
            b.validate()?;
        }
        if self.volumes != boxes {
            self.volumes = boxes.to_vec();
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
        SceneVolume {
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
        SceneVolume {
            bounds: VolumeBounds {
                min: [-2., -2., 1.],
                max: [2., 2., 2.],
            },
            density,
            color: [0.; 3],
            anisotropy: 0.,
        }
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
            (at + table::DATA + v::COLOR, (-1f32).to_bits()),
            (at + table::DATA + v::DENSITY, f32::NAN.to_bits()),
        ] {
            let mut invalid = bytes.to_vec();
            invalid[word * 4..word * 4 + 4].copy_from_slice(&bits.to_le_bytes());
            assert!(Scene::validate_descriptor(&invalid).is_err());
        }
        s.set_volumes(&[]).unwrap();
        let clear = s.descriptor().unwrap();
        assert_eq!(clear[h::VOLUMES * 4..h::VOLUMES * 4 + 4], [0; 4]);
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
            let mut measure = |boxes: &[SceneVolume]| {
                scene.set_volumes(boxes).unwrap();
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
            assert_eq!(measure(&[]), clear);
            check_sun_shadow(&engine, &render);
        }
    }
}
