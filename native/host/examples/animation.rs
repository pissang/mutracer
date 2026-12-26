//! Render four frames, including a cut, and read every delayed image.
use glam::{Mat4, Vec3};
use mutracer_native::{
    api::{
        Camera, ConvergeOptions, Engine, EngineOptions, OfflineFrame, Render, RenderSettings,
        TemporalDenoiser, TemporalOptions, TemporalSpatial,
    },
    scene_api::{Geometry, Mesh, OpenPbrMaterial, Scene},
};

fn main() {
    let engine = Engine::new(EngineOptions::default()).unwrap();
    engine.display().set_size(96, 64).unwrap();
    let mut scene = Scene::new();
    let geometry = scene
        .add_geometry(Geometry::new(
            vec![-0.7, -0.5, 0., 0.7, -0.5, 0., 0., 0.5, 0.],
            vec![0, 1, 2],
        ))
        .unwrap();
    let mut card = OpenPbrMaterial::default();
    card.values.emission = [1., 0.5, 0.25];
    card.values.emission_strength = 1.;
    let material = scene.add_material(card).unwrap();
    scene.add_mesh(Mesh::new(geometry, material)).unwrap();
    engine.set_scene_object(&scene).unwrap();
    let options = TemporalOptions::default();
    let render = Render::new(
        &engine,
        RenderSettings {
            capture_reflections: options.reflection_motion,
            ..Default::default()
        },
    )
    .unwrap();
    let filter = TemporalDenoiser::new(&engine, options, TemporalSpatial::Oidn(None)).unwrap();
    let mut sequence = filter.begin(&render).unwrap();
    let mut next = 0;
    let mut consume = |frame: OfflineFrame| {
        assert_eq!(frame.index, next);
        let image = frame.read_pixels(true).unwrap();
        assert_eq!(image.data.len(), 96 * 64 * 4);
        println!(
            "frame {} center red {}",
            next,
            image.data[(32 * 96 + 48) * 4]
        );
        next += 1;
    };
    for i in 0..4 {
        if i == 2 {
            sequence.reset();
        }
        let eye = Vec3::new(0.1 * i as f32, 0., if i < 2 { 2. } else { 3. });
        let view = Mat4::look_at_rh(eye, Vec3::ZERO, Vec3::Y);
        engine
            .set_camera(Some(Camera {
                world_matrix: view.inverse().to_cols_array(),
                ..Default::default()
            }))
            .unwrap();
        engine.update().unwrap();
        render.converge(ConvergeOptions::new(4)).unwrap();
        if let Some(frame) = sequence.push().unwrap() {
            consume(frame);
        }
    }
    while let Some(frame) = sequence.flush().unwrap() {
        consume(frame);
    }
    assert_eq!(next, 4);
}
