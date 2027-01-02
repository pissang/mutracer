use super::*;

#[test]
fn channels_clamp_ease_and_switch_steps_at_exact_keys() {
    let linear: Channel<f32> = serde_json::from_str(r#"{"keys":[[1,2],[3,6]]}"#).unwrap();
    let step: Channel<f32> =
        serde_json::from_str(r#"{"keys":[[1,2],[3,6]],"ease":"step"}"#).unwrap();
    let curve: Channel<f32> =
        serde_json::from_str(r#"{"keys":[[1,2],[3,6]],"ease":{"bezier":[0,0,1,1]}}"#).unwrap();
    assert_eq!(
        [linear.at(0.), linear.at(2.), linear.at(3.), linear.at(4.)],
        [2., 4., 6., 6.]
    );
    assert_eq!([step.at(2.999), step.at(3.)], [2., 6.]);
    assert!((curve.at(2.) - 4.).abs() < 1e-6);
}

#[test]
fn tracks_reject_duplicate_times_and_mixed_rotations_with_pointers() {
    let dupe: Channel<f32> = serde_json::from_str(r#"{"keys":[[0,2],[0,6]]}"#).unwrap();
    assert_eq!(
        dupe.check("/amount", 1., "amount", f32::is_finite)
            .unwrap_err()
            .pointer
            .as_deref(),
        Some("/amount/keys/1/0")
    );
    let mixed: Channel<Rotation> =
        serde_json::from_str(r#"{"keys":[[0,[0,0,0]],[1,[0,0,0,1]]]}"#).unwrap();
    assert_eq!(
        mixed
            .check("/rotation", 1., "one rotation type", |_| true)
            .unwrap_err()
            .pointer
            .as_deref(),
        Some("/rotation/keys/1/1")
    );
    let a = Rotation::Quaternion([0., 0., 0., 1.]);
    let b = Rotation::Quaternion([0., 0., 0., -1.]);
    assert!(a.mix(b, 0.5).quaternion().abs_diff_eq(Quat::IDENTITY, 1e-6));
}

#[test]
fn agx_contrast_defaults_and_interpolates() {
    assert_eq!(Display::default().at(0.).agx_contrast, 1.);
    let display: Display =
        serde_json::from_str(r#"{"agxContrast":{"keys":[[0,0.5],[2,2]]}}"#).unwrap();
    display.check(2., "/output/display").unwrap();
    assert_eq!(display.at(1.).agx_contrast, 1.25);
}

#[test]
fn display_grades_interpolate_and_validate_channel_ranges() {
    let display: Display = serde_json::from_str(
        r#"{
        "contrast":1.1,"saturation":0.9,"temperature":{"keys":[[0,-1],[2,0.5]]},
        "tint":0.12,"vignette":0.2,"bloomIntensity":0.03,"bloomThreshold":2,"bloomRadius":0.4
    }"#,
    )
    .unwrap();
    display.check(2., "/output/display").unwrap();
    let d = display.at(1.);
    assert_eq!(
        [d.contrast, d.saturation, d.temperature, d.tint, d.vignette],
        [1.1, 0.9, -0.25, 0.12, 0.2]
    );
    assert_eq!(
        [d.bloom_intensity, d.bloom_threshold, d.bloom_radius],
        [0.03, 2., 0.4]
    );
    assert_eq!(
        Display::default().at(0.),
        mutracer_native::api::DisplaySettings::default()
    );
    for (field, value) in [("contrast", -0.1), ("tint", -1.1), ("bloomRadius", 1.01)] {
        let invalid: Display = serde_json::from_value(serde_json::json!({(field):value})).unwrap();
        let error = invalid.check(1., "/output/display").unwrap_err();
        assert_eq!(error.pointer, Some(format!("/output/display/{field}")));
    }
}

#[test]
fn display_accepts_zero_linear_exposure_and_rejects_duplicate_units() {
    let black: Display =
        serde_json::from_str(r#"{"toneMapping":"cineon","toneMappingExposure":0}"#).unwrap();
    black.check(1., "/output/display").unwrap();
    assert_eq!(black.at(0.).tone_mapping_exposure, 0.);
    let duplicate: Display =
        serde_json::from_str(r#"{"exposure":0,"toneMappingExposure":1}"#).unwrap();
    assert!(duplicate.check(1., "/output/display").is_err());
}

#[test]
fn image_and_sequence_limits_are_checked() {
    assert!(check_size([8192, 8192]).is_err());
    assert!(check_size([4096, 4096]).is_ok());
    assert!(check_samples(0, 0).is_err());
    assert!(check_samples(2, u32::MAX).is_err());
    assert_eq!(frame_count(1., 24).unwrap(), 24);
    assert_eq!(frame_count(0.1, 24).unwrap(), 3);
}

#[test]
fn auto_exposure_uses_shot_time_and_validates_limits() {
    let display: Display = serde_json::from_str(
        r#"{"autoExposure":{"maxEV":2,"metering":"focus","focusPoint":[0.2,0.5]}}"#,
    )
    .unwrap();
    display.check(2., "/output/display").unwrap();
    let o = display.at(1.25).auto_exposure.unwrap();
    assert_eq!(o.time, Some(1.25));
    assert_eq!(o.max_ev, 2.);
    assert_eq!(o.focus_point, [0.2, 0.5]);
    let invalid: Display = serde_json::from_str(r#"{"autoExposure":{"minEV":8}}"#).unwrap();
    assert!(invalid.check(2., "/output/display").is_err());
}
