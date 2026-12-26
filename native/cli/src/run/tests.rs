use super::*;

#[test]
fn tracer_comes_from_the_shot_unless_overridden_and_keys_the_job() {
    let shot = |output: &str| {
        shot::parse(
            format!(
                r#"{{"version":1,"output":{{"duration":1{output}}},
                "objects":[{{"name":"ball","shape":"sphere"}}],
                "camera":{{"position":[0,0,3],"target":[0,0,0]}}}}"#
            )
            .as_bytes(),
        )
        .unwrap()
    };
    let overrides = |tracer| Overrides {
        size: None,
        spp: None,
        upscale: None,
        seed: None,
        sample_sequence: None,
        bounces: None,
        denoise: None,
        format: Format::Png,
        aovs: false,
        tracer,
        gpu: None,
    };
    let resolve = |shot: &Shot, tracer| {
        Settings::resolve(shot, &overrides(tracer), None, false)
            .unwrap()
            .tracer
    };
    let default = shot("");
    let software = shot(r#","tracer":"software""#);
    assert_eq!(resolve(&default, None), Tracer::Hardware);
    assert_eq!(resolve(&software, None), Tracer::Software);
    assert_eq!(resolve(&software, Some(Tracer::Hardware)), Tracer::Hardware);
    assert_eq!(resolve(&default, Some(Tracer::Software)), Tracer::Software);
    let hardware = Settings::resolve(&default, &overrides(None), None, false).unwrap();
    let switched =
        Settings::resolve(&default, &overrides(Some(Tracer::Software)), None, false).unwrap();
    assert_ne!(json!(hardware), json!(switched));
    let invalid = shot::parse(
        br#"{"version":1,"output":{"duration":1,"tracer":"rtx"},
        "objects":[{"name":"ball","shape":"sphere"}],
        "camera":{"position":[0,0,3],"target":[0,0,0]}}"#,
    );
    assert!(invalid.is_err());
}
