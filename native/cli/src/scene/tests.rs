use super::*;
use std::path::Path;

fn sample(name: &str) -> crate::run::Input {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("examples")
        .join(name);
    crate::run::Input::load(&path).unwrap()
}

#[test]
fn lens_animates_and_follows_the_projected_object_center() {
    let mut input = crate::run::Input::from_bytes(
        br#"{
        "version": 1, "output": {"duration": 1},
        "camera": {"position": [0,0,5], "target": [0,0,0],
            "fStop": {"keys": [[0,2],[1,4]]}, "focusDistance": "ball", "sensorHeight": 30},
        "objects": [{"name":"ball","shape":"sphere",
            "position":{"keys":[[0,[2,0,1]],[1,[2,0,3]]]}}]
    }"#,
        Path::new("."),
    )
    .unwrap();
    let (start, _) = input.prepared.evaluate(&input.shot, 0., [16, 16]).unwrap();
    let (end, _) = input.prepared.evaluate(&input.shot, 0.5, [16, 16]).unwrap();
    assert_eq!(
        [start.f_stop, start.focus_distance, start.sensor_height],
        [2., 4., 30.]
    );
    assert_eq!(
        [end.f_stop, end.focus_distance, end.sensor_height],
        [3., 3., 30.]
    );
}

#[test]
fn materialx_fixture_animates_a_connected_parameter() {
    let mut input = sample("materialx-growth.json");
    let id = input.prepared.objects[0].material.as_ref().unwrap().0;
    let graph = input
        .prepared
        .scene
        .material(id)
        .unwrap()
        .graph
        .clone()
        .unwrap();
    input
        .prepared
        .evaluate(&input.shot, 1., [1280, 720])
        .unwrap();
    let after = input
        .prepared
        .scene
        .material(id)
        .unwrap()
        .graph
        .as_ref()
        .unwrap();
    assert_eq!(graph.nodes, after.nodes);
    assert_eq!(graph.terminals, after.terminals);
    let changed = graph
        .parameters
        .iter()
        .zip(&after.parameters)
        .filter(|(a, b)| a != b)
        .collect::<Vec<_>>();
    assert_eq!(changed, vec![(&[0., 0., 0., 0.], &[1., 0., 0., 0.])]);
    sdk::Scene::validate_descriptor(&input.prepared.scene.descriptor().unwrap()).unwrap();
}

#[test]
fn native_gltf_clip_updates_transforms_and_can_revisit_time() {
    let mut input = sample("gltf-animation.json");
    let id = input.prepared.objects[0].meshes[0].0;
    let initial = input.prepared.scene.mesh(id).unwrap().transform;
    input
        .prepared
        .evaluate(&input.shot, 1., [1280, 720])
        .unwrap();
    assert_ne!(input.prepared.scene.mesh(id).unwrap().transform, initial);
    input
        .prepared
        .evaluate(&input.shot, 0., [1280, 720])
        .unwrap();
    assert_eq!(input.prepared.scene.mesh(id).unwrap().transform, initial);
}

#[test]
fn volumes_load_with_defaults_and_reject_invalid_fields() {
    use serde_json::json;
    let load = |volumes| {
        let mut value: serde_json::Value =
            serde_json::from_str(include_str!("../../examples/temporal-orbit.json")).unwrap();
        value["volumes"] = volumes;
        crate::run::Input::from_bytes(&serde_json::to_vec(&value).unwrap(), Path::new("."))
    };
    let b = json!({"bounds":{"min":[-1,-1,-1],"max":[1,1,1]},"density":0.01});
    let input = load(json!([b])).unwrap();
    let fog = input.shot.volumes[0];
    assert_eq!(fog.color, [1.; 3]);
    assert_eq!(fog.anisotropy, 0.);
    assert_eq!(fog.transform, Mat4::IDENTITY);
    sdk::Scene::validate_descriptor(&input.prepared.scene.descriptor().unwrap()).unwrap();
    assert!(load(json!(vec![b.clone(); 9])).is_err());
    let mut medium = b.clone();
    medium["shape"] = json!("ellipsoid");
    medium["transform"] = json!([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 2, 0, 1]);
    medium["heightFalloff"] = json!(0.75);
    medium["baseHeight"] = json!(0.);
    medium["edgeFade"] = json!(0.25);
    medium["noise"] = json!({"size":[1,2,3],"warp":0.5});
    let input = load(json!([medium])).unwrap();
    let fog = input.shot.volumes[0];
    assert_eq!(fog.shape, sdk::VolumeShape::Ellipsoid);
    assert_eq!(
        fog.transform.transform_point3(Vec3::X),
        Vec3::new(0., 3., 0.)
    );
    assert_eq!(fog.base_height, Some(0.));
    let noise = fog.noise.unwrap();
    assert_eq!(
        (noise.octaves, noise.coverage, noise.softness, noise.warp),
        (4, 0.5, 0.3, 0.5)
    );
    sdk::Scene::validate_descriptor(&input.prepared.scene.descriptor().unwrap()).unwrap();
    for (field, value) in [
        ("transform", json!(null)),
        ("transform", json!(vec![0; 15])),
        ("transform", json!(vec![0; 16])),
        ("heightFalloff", json!(-1)),
        ("edgeFade", json!(1.01)),
        ("noise", json!({"size":[1,0,2]})),
        ("noise", json!({"size":[1,1,2],"octaves":7})),
        ("noise", json!({"size":[1,1,2],"warp":-1})),
        ("bounds", json!({"min":[0,0,0],"max":[1,1,0]})),
        ("density", json!(-1)),
        ("anisotropy", json!(1)),
        ("color", json!([1, 1, 2])),
        ("shape", json!("sphere")),
    ] {
        let mut invalid = b.clone();
        invalid[field] = value;
        assert!(load(json!([invalid])).is_err(), "{field}");
    }
}

#[test]
fn look_at_keeps_an_exact_affine_last_row() {
    let target = Vec3::new(0., 0.62, 0.);
    for i in 0..20_000u32 {
        let azimuth = i as f32 * 0.0137;
        let height = (i % 97) as f32 * 0.011 - 0.5;
        let eye = Vec3::new(azimuth.cos() * 1.13, 0.4 + height, azimuth.sin() * 1.13);
        let m = look_at(eye, target, "/camera").unwrap().to_cols_array();
        assert_eq!([m[3], m[7], m[11], m[15]], [0., 0., 0., 1.], "{eye}");
    }
}
