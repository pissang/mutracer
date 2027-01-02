use serde_json::Value;
use std::{
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

fn fixture(path: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(path)
}

fn validate(path: &str) -> (i32, Value) {
    let result = Command::new(env!("CARGO_BIN_EXE_mutracer"))
        .arg("validate")
        .arg(fixture(path))
        .output()
        .unwrap();
    let output = if result.status.success() {
        let events = String::from_utf8(result.stdout)
            .unwrap()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .collect::<Vec<_>>();
        events
            .into_iter()
            .rev()
            .find(|event| event["event"] != "warning")
            .map(|event| serde_json::to_vec(&event).unwrap())
            .expect("successful validation emits a non-warning event")
    } else {
        result.stderr
    };
    (
        result.status.code().unwrap(),
        serde_json::from_slice(&output).unwrap(),
    )
}

#[test]
fn validate_checks_sidecars_and_reports_located_errors() {
    let (status, result) = validate("tests/fixtures/sidecar-shot.json");
    assert_eq!(status, 0);
    assert_eq!(result["cost"]["frames"], 3);
    assert_eq!(result["cost"]["pixelSamples"], 36864);
    let (status, result) = validate("tests/fixtures/bad-sidecar.json");
    assert_eq!(status, 2);
    assert_eq!(result["pointer"], "/objects/0/geometry/positions");
    let (status, result) = validate("tests/fixtures/unknown-key.json");
    assert_eq!(status, 2);
    assert_eq!(result["pointer"], "/output/fpss");
}

#[test]
fn validate_rejects_unused_temporal_fields_and_reports_planned_settings() {
    let mut shot: Value =
        serde_json::from_slice(&fs::read(fixture("examples/temporal-orbit.json")).unwrap())
            .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("temporal.json");
    let check = |shot: &Value| {
        fs::write(&path, serde_json::to_vec(shot).unwrap()).unwrap();
        validate(path.to_str().unwrap())
    };
    shot["output"]["temporal"]["strength"] = 1.into();
    for invalid in [
        serde_json::json!([120]),
        serde_json::json!({}),
        serde_json::json!({"shutterAngle": -1}),
        serde_json::json!({"shutterAngle": 361}),
        serde_json::json!({"shutterAngle": 120, "mode": "physical"}),
    ] {
        shot["output"]["temporal"]["motionBlur"] = invalid;
        assert_eq!(check(&shot).0, 2);
    }
    shot["output"]["temporal"]["motionBlur"] = serde_json::json!({"shutterAngle": 120});
    for key in ["taa", "historyRadius", "stabilizationRadius", "other/key"] {
        shot["output"]["temporal"][key] = 32.into();
        let (code, error) = check(&shot);
        assert_eq!(code, 2, "{error}");
        let key_path = key.replace('/', "~1");
        assert_eq!(error["pointer"], format!("/output/temporal/{key_path}"));
        shot["output"]["temporal"]
            .as_object_mut()
            .unwrap()
            .remove(key);
    }
    let (code, valid) = check(&shot);
    assert_eq!(code, 0, "{valid}");
    let plan = &valid["cost"]["temporal"];
    assert_eq!(plan["selected"]["motionBlur"]["shutterAngle"], 120.);
    assert_eq!(plan["selected"]["historyRadius"]["max"], 16);
    assert_eq!(plan["selected"]["stabilizationRadius"], 16);
    assert_eq!(valid["cost"]["latency"], 35);
    assert_eq!(plan["selected"]["postRadius"], 3);
    assert_eq!(plan["requested"]["reflectionMotion"], "auto");
    // Validation budgets for smooth reflectors before the first scene is available.
    let mut expected = plan["requested"].clone();
    expected["reflectionMotion"] = true.into();
    assert_eq!(plan["selected"], expected);
    assert_eq!(plan["reduced"], false);
}

#[test]
fn example_shots_pass_native_cpu_preparation() {
    for path in ["examples/turntable.json", "examples/material-sweep.json"] {
        let (status, result) = validate(path);
        assert_eq!(status, 0, "{path}: {result}");
        assert_eq!(result["cost"]["frames"], 24);
    }
}

#[test]
fn frame_selection_accepts_one_index_and_inclusive_ranges() {
    let temp = tempfile::tempdir().unwrap();
    for (action, selection, count) in [
        ("render", "10", 1),
        ("render", "10-10", 1),
        ("render", "10-12", 3),
        ("preview", "10", 1),
        ("preview", "10-12", 2),
    ] {
        let result = Command::new(env!("CARGO_BIN_EXE_mutracer"))
            .arg(action)
            .arg(fixture("examples/turntable.json"))
            // Let validation and planning run, but expire before starting a GPU worker.
            .args([
                "--frames",
                selection,
                "--max-minutes",
                "0.00000000002",
                "-o",
            ])
            .arg(temp.path().join(format!("{action}.mp4")))
            .output()
            .unwrap();
        assert_eq!(
            result.status.code(),
            Some(4),
            "{action} --frames {selection}"
        );
        let events = String::from_utf8(result.stdout).unwrap();
        let events: Vec<Value> = events
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let kinds: Vec<_> = events
            .iter()
            .map(|e| e["event"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, ["start", "plan", "summary"]);
        assert_eq!(events[0]["command"], action);
        assert_eq!(events[1]["cost"]["frames"], count);
        let summary = &events[2];
        assert_eq!(summary["ok"], false);
        assert_eq!(summary["error"]["code"], 4);
        assert_eq!(summary["frames"]["total"], count);
        assert_eq!(summary["frames"]["rendered"], 0);
        let log = String::from_utf8(result.stderr).unwrap();
        assert!(
            log.contains(&format!("mutracer: {action} failed after")),
            "{log}"
        );
    }

    for selection in ["10-", "12-10", "24"] {
        let result = Command::new(env!("CARGO_BIN_EXE_mutracer"))
            .arg("render")
            .arg(fixture("examples/turntable.json"))
            .args(["--frames", selection, "-o"])
            .arg(temp.path().join("invalid.mp4"))
            .output()
            .unwrap();
        assert_eq!(result.status.code(), Some(2), "--frames {selection}");
        let kinds: Vec<Value> = String::from_utf8(result.stdout)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap()["event"].clone())
            .collect();
        assert!(
            !kinds.contains(&Value::from("plan")),
            "--frames {selection}"
        );
    }
}

#[test]
#[ignore = "requires a native GPU"]
fn a_still_reports_its_device_traversal_and_summary() {
    let temp = tempfile::tempdir().unwrap();
    let result = Command::new(env!("CARGO_BIN_EXE_mutracer"))
        .arg("still")
        .arg(fixture("examples/turntable.json"))
        .args(["--size", "64x36", "--spp", "1", "-o"])
        .arg(temp.path().join("still.png"))
        .output()
        .unwrap();
    assert!(result.status.success());
    let events: Vec<Value> = String::from_utf8(result.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let find = |kind: &str| events.iter().find(|e| e["event"] == kind).unwrap();
    let device = find("device");
    assert!(!device["adapter"]["name"].as_str().unwrap().is_empty());
    assert_eq!(device["settings"]["size"], serde_json::json!([64, 36]));
    let traversal = find("traversal")["traversal"].as_str().unwrap();
    assert!(["hardware", "software"].contains(&traversal));
    let summary = events.last().unwrap();
    assert_eq!(summary["event"], "summary");
    assert_eq!(summary["ok"], true);
    assert_eq!(summary["frames"]["rendered"], 1);
    assert_eq!(summary["adapter"], device["adapter"]["name"]);
    assert_eq!(summary["traversal"], traversal);
    let log = String::from_utf8(result.stderr).unwrap();
    assert!(log.contains("mutracer: GPU "), "{log}");
    assert!(log.contains("mutracer: still finished in"), "{log}");
}

#[test]
#[ignore = "requires a native GPU"]
fn killing_only_the_supervisor_stops_the_worker_and_reuses_frames() {
    let temp = tempfile::tempdir().unwrap();
    let output = temp.path().join("result.mp4");
    let cache = temp.path().join("result.mp4.frames");
    let first_frame = cache.join("frame_000000.png");
    let mut command = Command::new(env!("CARGO_BIN_EXE_mutracer"));
    command
        .arg("render")
        .arg(fixture("examples/turntable.json"))
        .args(["--size", "640x360", "--spp", "32", "--frames", "0-7", "-o"])
        .arg(&output);
    let mut supervisor = command.stdout(Stdio::piped()).spawn().unwrap();
    let stdout = supervisor.stdout.take().unwrap();
    let (send, events) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let line = line.unwrap();
            let event: Value = serde_json::from_str(&line).unwrap();
            if send.send(event).is_err() {
                break;
            }
        }
    });

    let until = Instant::now() + Duration::from_secs(45);
    let mut worker = None;
    let ready = loop {
        match events.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Ok(event) if event["event"] == "worker" => worker = event["pid"].as_u64(),
            Ok(event) if event["event"] == "frame" && event["frame"] == 0 => break true,
            Ok(_) => {}
            Err(_) => break false,
        }
    };
    supervisor.kill().unwrap();
    supervisor.wait().unwrap();
    assert!(ready, "the worker must finish frame 0 before interruption");
    assert_ne!(worker.unwrap(), u64::from(supervisor.id()));

    // The supervisor and worker both own stdout. EOF after killing only
    // the supervisor verifies that the worker closed its inherited handle.
    let until = Instant::now() + Duration::from_secs(2);
    loop {
        match events.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => panic!("worker kept running after supervisor died"),
            Ok(event) => assert_ne!(event["event"], "encoded"),
        }
    }
    assert!(!cache.join("frame_000007.png").exists());
    assert!(fs::read_dir(&cache).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".tmp")
    }));
    let complete = fs::read(&first_frame).unwrap();

    let result = command.output().unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let events: Vec<Value> = BufReader::new(result.stdout.as_slice())
        .lines()
        .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
        .collect();
    assert!(
        events
            .iter()
            .any(|event| event["event"] == "reused" && event["frame"] == 0)
    );
    assert!(
        events
            .iter()
            .any(|event| event["event"] == "frame" && event["frame"] == 7)
    );
    assert_eq!(fs::read(first_frame).unwrap(), complete);
}

#[test]
#[ignore = "requires a real GPU"]
fn temporal_resume_uses_the_selected_long_window() {
    let mut shot: Value =
        serde_json::from_slice(&fs::read(fixture("examples/temporal-orbit.json")).unwrap())
            .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("shot.json");
    let frames = dir.path().join("frames");
    let video = dir.path().join("clip.mp4");
    let output = &mut shot["output"];
    output["size"] = serde_json::json!([96, 64]);
    output["spp"] = 2.into();
    output["temporal"] = serde_json::json!({});
    shot["objects"][0]["material"]["specularRoughness"] = 0.01.into();
    let render_range = |range: &str, frames: &Path, video: &Path| {
        let result = Command::new(env!("CARGO_BIN_EXE_mutracer"))
            .arg("render")
            .arg(&path)
            .args(["--tracer", "software", "--frames", range, "--keep-frames"])
            .arg(frames)
            .arg("-o")
            .arg(video)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>()
    };
    // The validation estimate has no committed IDs. Use the actual full
    // allocation plan to put this device just below the first tier.
    fs::write(&path, serde_json::to_vec(&shot).unwrap()).unwrap();
    let probe = render_range(
        "0-1",
        &dir.path().join("probe"),
        &dir.path().join("probe.mp4"),
    );
    let full = probe.iter().find(|e| e["event"] == "temporal").unwrap();
    assert_eq!(full["temporal"]["reduced"], false);
    shot["output"]["temporal"]["memoryBudget"] = (full["gpuBytes"].as_u64().unwrap() - 1).into();
    fs::write(&path, serde_json::to_vec(&shot).unwrap()).unwrap();
    let render = || {
        let events = render_range("4-17", &frames, &video);
        let plan = events.iter().find(|e| e["event"] == "temporal").unwrap();
        assert_eq!(plan["traversal"], "Software");
        assert_eq!(plan["latency"], 21);
        assert_eq!(plan["temporal"]["requested"]["reflectionMotion"], "auto");
        assert_eq!(plan["temporal"]["selected"]["reflectionMotion"], true);
        assert_eq!(plan["temporal"]["selected"]["strength"], 0.35);
        assert_eq!(plan["temporal"]["requested"]["stabilizationRadius"], 4);
        assert_eq!(plan["temporal"]["selected"]["stabilizationRadius"], 2);
        assert_eq!(plan["temporal"]["reduced"], true);
        events
            .into_iter()
            .filter(|e| e["event"] == "frame")
            .map(|e| e["frame"].as_u64().unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(render(), (4..=17).collect::<Vec<_>>());
    let gap = frames.join("frame_000005.png");
    let full = fs::read(&gap).unwrap();
    fs::remove_file(&gap).unwrap();
    assert_eq!(render(), [5]);
    assert_eq!(fs::read(gap).unwrap(), full);
}

#[test]
#[ignore = "requires a real GPU and ffmpeg"]
fn temporal_resume_without_stabilization_checks_the_window_and_times_new_frames() {
    let dir = tempfile::tempdir().unwrap();
    let video = dir.path().join("clip.mp4");
    let frames = dir.path().join("clip.mp4.frames");
    let shot = dir.path().join("auto.json");
    let mut scene: Value =
        serde_json::from_slice(&fs::read(fixture("examples/temporal-orbit.json")).unwrap())
            .unwrap();
    scene["objects"][0]["material"]["specularRoughness"] = 0.01.into();
    scene["output"]["temporal"]["strength"] = 0.15.into();
    assert!(
        scene["output"]["temporal"]
            .get("reflectionMotion")
            .is_none()
    );
    fs::write(&shot, serde_json::to_vec(&scene).unwrap()).unwrap();
    let render = || {
        Command::new(env!("CARGO_BIN_EXE_mutracer"))
            .arg("render")
            .arg(&shot)
            .args(["--fps", "1", "--size", "128x96", "--spp", "1", "-o"])
            .arg(&video)
            .output()
            .unwrap()
    };
    let result = render();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let events: Vec<Value> = String::from_utf8(result.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let times: Vec<_> = events
        .iter()
        .filter(|e| e["event"] == "frame")
        .map(|e| e["elapsedMs"].as_f64().unwrap())
        .collect();
    assert_eq!(times.len(), 2);
    assert!(times.iter().all(|ms| *ms > 0.));
    let summary = events.last().unwrap();
    let total = times.iter().sum::<f64>();
    assert!((summary["renderMs"].as_f64().unwrap() - total).abs() < 0.001);
    assert!((summary["msPerFrame"].as_f64().unwrap() - total / 2.).abs() < 0.001);
    let plan = frames.join("temporal-plan.json");
    let saved = fs::read(&plan).unwrap();
    let mut changed: Value = serde_json::from_slice(&saved).unwrap();
    assert_eq!(changed["stabilizationRadius"], 0);
    assert_eq!(changed["reflectionMotion"], true);
    // Changing only the adaptive minimum leaves latency unchanged.
    changed["historyRadius"]["min"] = 1.into();
    fs::write(&plan, serde_json::to_vec(&changed).unwrap()).unwrap();
    let gap = frames.join("frame_000001.png");
    fs::remove_file(&gap).unwrap();
    let rejected = render();
    assert_eq!(rejected.status.code(), Some(2), "{rejected:?}");
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("temporal-plan.json"));
    assert!(!gap.exists());
    fs::write(plan, saved).unwrap();
    assert!(render().status.success());
    assert!(gap.exists());
}
