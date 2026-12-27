use crate::api::*;
use crate::scene_api::{Geometry, Mesh, OpenPbrMaterial, Scene};
use std::sync::{Arc, Mutex};

struct GuideCapture {
    engine: Engine,
    frames: Mutex<Vec<([f32; 2], Vec<f32>)>>,
}

impl CustomDenoiser for GuideCapture {
    fn input_mode(&self) -> DenoiseInputMode {
        DenoiseInputMode::TemporalGpu
    }

    fn handles_temporal_edits(&self) -> bool {
        true
    }

    fn denoise(
        &self,
        mut input: DenoiseInput,
        _: CancelToken,
    ) -> std::result::Result<DenoiseOutput, String> {
        let resident = input.resident.take().unwrap();
        let frame = resident.temporal.as_ref().unwrap();
        let guide = frame.guide(TemporalGuide::ViewportMotion).unwrap();
        let bytes = crate::test_support::read_texture(&self.engine.inner.gpu, guide);
        self.frames.lock().unwrap().push((
            frame.metadata().jitter_pixels,
            bytemuck::pod_collect_to_vec(&bytes),
        ));
        let output = resident.buffers.color.clone();
        Ok(DenoiseOutput::Resident(resident.submit([], output)?))
    }
}

#[test]
#[ignore = "requires a real GPU"]
fn oidn3_viewport_reprojects_local_deformation() {
    let _guard = crate::abi_test_lock();
    let engine = crate::api::tests::software_engine(Backend::Software).expect("GPU");
    let mut camera = Camera {
        projection: 1,
        left: -24.,
        right: 24.,
        bottom: -16.,
        top: 16.,
        ..Default::default()
    };
    camera.world_matrix[14] = 4.;
    engine.set_camera(Some(camera)).unwrap();
    engine.display().set_size(48, 32).unwrap();
    let render = Render::new(
        &engine,
        RenderSettings {
            max_samples: 1,
            ..RenderSettings::fixed(48, 32)
        },
    )
    .unwrap();
    let capture = Arc::new(GuideCapture {
        engine: engine.clone(),
        frames: Mutex::new(Vec::new()),
    });
    let oidn3 = crate::api::temporal::Oidn3::new(
        Arc::new(Oidn3TemporalDenoiser::new(Oidn3TemporalOptions::default()).unwrap()),
        engine.inner.gpu.clone(),
        0,
    );
    // Observe the exact texture consumed by OIDN, before inference.
    render
        .set_custom_denoiser_inner(
            Some(capture.clone()),
            DenoiseSchedule::Converged,
            Some(oidn3),
        )
        .unwrap();
    let mut scene = Scene::new();
    let material = scene.add_material(OpenPbrMaterial::default()).unwrap();
    let plane = |pose: f32, reorder: bool| {
        let mut indices = vec![0, 1, 4, 0, 4, 3, 1, 2, 5, 1, 5, 4];
        if reorder {
            indices.rotate_left(6);
        }
        Geometry::new(
            vec![
                -16.,
                -12.,
                0.,
                pose,
                -12. + pose,
                pose / 4.,
                16.,
                -12.,
                0.,
                -16.,
                12.,
                0.,
                pose,
                12. + pose,
                pose / 4.,
                16.,
                12.,
                0.,
            ],
            indices,
        )
    };
    let handle = scene.add_geometry(plane(0., false)).unwrap();
    scene.add_mesh(Mesh::new(handle, material)).unwrap();
    let poses = [0., 2., -1., -1.];
    for (i, pose) in poses.into_iter().enumerate() {
        *scene.geometry_mut(handle).unwrap() = plane(pose, i == 3);
        engine.set_scene_object(&scene).unwrap();
        engine.update().unwrap();
        render.converge(ConvergeOptions::new(1)).unwrap();
    }
    let frames = capture.frames.lock().unwrap();
    assert_eq!(frames.len(), poses.len());
    for (i, (jitter, motion)) in frames.iter().enumerate() {
        for y in 8..24 {
            for x in 10..38 {
                let offset = (y * 48 + x) * 4;
                let m = &motion[offset..offset + 3];
                if i == 0 || i == 3 {
                    assert!(m[2] < -3., "Expected invalid history on frame {i}: {m:?}");
                    continue;
                }
                // Pixel centres are jittered, but the backward vector is not.
                let u = x as f32 + 0.5 - 24. + jitter[0];
                let pose = poses[i];
                let weight = if u < pose {
                    (u + 16.) / (pose + 16.)
                } else {
                    (16. - u) / (16. - pose)
                };
                let dx = (poses[i - 1] - pose) * weight;
                for (actual, expected) in m.iter().zip([dx, -dx, -dx / 4.]) {
                    assert!(
                        (actual - expected).abs() < 0.001,
                        "frame {i}, pixel {x},{y}: {m:?}, expected dx={dx}"
                    );
                }
            }
        }
    }
}
