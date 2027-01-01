use super::*;
#[test]
#[ignore = "requires a real GPU; run npm run native:ci:gpu"]
fn retired_indices_are_reused_for_every_geometry_size() {
    let gpu = crate::GpuDevice::with_backend(1).expect("GPU validation requires a working device");
    assert!(gpu.hardware_ray_query, "GPU validation requires HWRT");
    let mut assets = HashMap::new();
    let triangle = [-1f32, 0., 0., 1., 0., 0., 0., 1., 0.];
    assets.insert(
        AssetId::Diagnostic(110),
        triangle.iter().flat_map(|v| v.to_le_bytes()).collect(),
    );
    assets.insert(
        AssetId::Diagnostic(111),
        triangle
            .repeat(2)
            .iter()
            .flat_map(|v| v.to_le_bytes())
            .collect(),
    );
    assets.insert(
        AssetId::Diagnostic(112),
        (0..6u32).flat_map(u32::to_le_bytes).collect(),
    );
    assets.insert(
        AssetId::Diagnostic(113),
        [2u32, 3, 10, 11, 12]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect(),
    );
    let capture = Capture {
        eligible: true,
        authoritative: true,
        indexed: false,
        reason: None,
        shader: None,
        triangle_map: Some(AssetId::Diagnostic(113)),
        geometries: [3, 6]
            .into_iter()
            .enumerate()
            .map(|(i, count)| Geometry {
                positions: AssetId::Diagnostic(110 + i),
                indices: Some(AssetId::Diagnostic(112)),
                vertex_count: count,
                vertex_stride: 12,
                ..Default::default()
            })
            .collect(),
        instances: (0..2)
            .map(|geometry| Instance {
                geometry,
                custom_index: geometry as u32,
                transform: [1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0.],
            })
            .collect(),
    };
    let first = prepare(&gpu.device, &gpu.queue, &capture, &assets, None).unwrap();
    gpu.device
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(Duration::from_secs(30)),
        })
        .unwrap();
    let second = prepare_reusing(
        &gpu.device,
        &gpu.queue,
        &capture,
        &assets,
        None,
        Some(&first.inputs),
    )
    .unwrap();
    gpu.device
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(Duration::from_secs(30)),
        })
        .unwrap();
    // Both BLASes read the same source index array, with different lengths.
    // A cache keyed only by that source name loses one of these buffers.
    for i in 0..2 {
        assert_eq!(first._indices[i], second._indices[i]);
        assert_eq!(first._vertices[i], second._vertices[i]);
    }
    assert_eq!(first.mapping, second.mapping);
}
