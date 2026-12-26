use super::*;
use std::io::Cursor;

#[test]
fn empty_temporal_flush_has_no_payload_prefix() {
    let mut session = Session::default();
    let mut out = Vec::new();
    session
        .handle(Request::Hello { id: 1, protocol: 1 }, vec![], &mut out)
        .unwrap();
    let hello: Value = serde_json::from_slice(&out).unwrap();
    assert!(
        hello["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("temporal-offline"))
    );
    out.clear();
    session
        .handle(Request::Flush { id: 2 }, vec![], &mut out)
        .unwrap();
    let batch: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(batch["frames"], json!([]));
    assert_eq!(batch["done"], true);
    assert!(batch.get("bytes").is_none());
    assert!(
        session
            .handle(Request::Cut { id: 3 }, vec![], &mut out)
            .is_err()
    );
}

#[test]
fn follows_binary_payloads_with_another_header() {
    let mut bytes = b"{\"bytes\":5}\n\x05\0\0\0x\n\0\ny".to_vec();
    bytes.extend(b"{\"id\":8}\n");
    let mut reader = Cursor::new(bytes);
    assert_eq!(
        read_packet(&mut reader).unwrap().unwrap().bytes,
        b"x\n\0\ny"
    );
    assert_eq!(read_packet(&mut reader).unwrap().unwrap().header["id"], 8);
    assert!(read_packet(&mut reader).unwrap().is_none());
}

#[test]
fn rejects_mismatched_or_truncated_lengths() {
    for bytes in [
        b"{\"bytes\":2}\n\x03\0\0\0ab",
        b"{\"bytes\":3}\n\x03\0\0\0ab",
    ] {
        assert_eq!(
            read_packet(&mut Cursor::new(bytes))
                .err()
                .unwrap()
                .pointer
                .as_deref(),
            Some("/bytes")
        );
    }
}

#[test]
fn materialx_validation_error_includes_xml_location_and_keeps_session_open() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("bad.mtlx"),
        r#"<materialx>
  <mystery name="shader" type="surfaceshader"/>
  <surfacematerial name="surface" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="shader"/>
  </surfacematerial>
</materialx>"#,
    )
    .unwrap();
    let mut shot = json!({
        "version": 1, "output": {"duration": 1},
        "objects": [{"name": "subject", "shape": "sphere"}],
        "camera": {"position": [0, 0, 3], "target": "subject"},
    });
    let scene = |id, shot: &Value| {
        let bytes = serde_json::to_vec(shot).unwrap();
        Packet {
            header: json!({
                "type":"scene","id":id,"format":"shot-json","bytes":bytes.len(),"baseDir":dir.path(),
            }),
            bytes,
        }
    };
    let good = scene(2, &shot);
    shot["assets"] = json!({"surface": {"materialx": "bad.mtlx"}});
    shot["objects"][0]["material"] = json!({"asset": "surface"});
    let mut requests = [
        Packet {
            header: json!({"type":"hello","id":1,"protocol":1}),
            bytes: vec![],
        },
        good,
        scene(3, &shot),
        Packet {
            header: json!({"type":"check","id":4,"frame":0}),
            bytes: vec![],
        },
    ]
    .into_iter();
    let mut output = Vec::new();
    run(|| Ok(requests.next()), &mut output).unwrap();
    let mut output = Cursor::new(output);
    assert_eq!(
        read_packet(&mut output).unwrap().unwrap().header["type"],
        "ok"
    );
    assert_eq!(
        read_packet(&mut output).unwrap().unwrap().header["type"],
        "ok"
    );
    let error = read_packet(&mut output).unwrap().unwrap().header;
    assert_eq!(error["id"], 3);
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], 2);
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("bad.mtlx:2:3: shader (<mystery>)")
    );
    assert!(error["hint"].as_str().unwrap().contains("open_pbr_surface"));
    assert_eq!(
        read_packet(&mut output).unwrap().unwrap().header["type"],
        "ok"
    );
}

#[test]
fn camera_requires_a_descriptor_and_resets_with_the_scene() {
    let mut session = Session {
        hello: true,
        ..Default::default()
    };
    let mut out = Vec::new();
    let camera = mutracer_native::api::Camera::default().to_bytes().to_vec();
    let request = |id| Request::Camera { id, bytes: 128 };
    let error = session
        .handle(request(1), camera.clone(), &mut out)
        .unwrap_err();
    assert!(error.message.contains("descriptor scene"));
    let shot = json!({
        "version": 1, "output": {"duration": 1},
        "objects": [{"name": "subject", "shape": "sphere"}],
        "camera": {"position": [0, 0, 3], "target": "subject"},
    });
    let input = Input::from_bytes(&serde_json::to_vec(&shot).unwrap(), Path::new(".")).unwrap();
    let descriptor = input.prepared.scene.descriptor().unwrap();
    let scene = |id| Request::Scene {
        id,
        format: SceneFormat::DescriptorV9,
        bytes: descriptor.len() as u32,
        base_dir: None,
        skip_scene_hash: false,
    };
    session
        .handle(scene(2), descriptor.to_vec(), &mut out)
        .unwrap();
    assert!(
        session
            .handle(
                Request::Camera { id: 3, bytes: 64 },
                camera[..64].to_vec(),
                &mut out
            )
            .is_err()
    );
    assert!(session.camera.is_none());
    session
        .handle(request(4), camera.clone(), &mut out)
        .unwrap();
    assert!(session.camera.is_some());
    session
        .handle(scene(5), descriptor.to_vec(), &mut out)
        .unwrap();
    assert!(session.camera.is_none());
}

#[test]
fn hello_and_recoverable_errors_keep_the_session_in_sync() {
    let mut bytes = Cursor::new(b"{\"id\":1,\"type\":\"hello\",\"protocol\":1}\n{\"id\":2,\"type\":\"render\",\"frame\":0}\n");
    let mut output = Vec::new();
    run(|| read_packet(&mut bytes), &mut output).unwrap();
    let mut output = Cursor::new(output);
    let hello = read_packet(&mut output).unwrap().unwrap().header;
    assert_eq!(hello["protocol"], 1);
    assert_eq!(hello["id"], 1);
    let error = read_packet(&mut output).unwrap().unwrap().header;
    assert_eq!(error["type"], "error");
    assert_eq!(error["id"], 2);
    assert_eq!(error["code"], 2);
}
