//! Standalone single-scene offline render entry used by probe commands.
use crate::*;

pub(crate) fn render_scene(
    scene: Scene,
    output: &Path,
    options: &RenderOptions,
    assets: &Assets,
) -> Result<()> {
    let samples = options.samples;
    if samples == 0 || samples > 16384 {
        return Err("Samples must be 1..16384".into());
    }
    fs::create_dir_all(output)?;
    let start = Instant::now();
    let use_hwrt = options.flags & 4 != 0;
    let gpu = GpuDevice::new(use_hwrt)?;
    let (gpu_scene, mut target) = GpuScene::new(scene, options, assets, gpu)?;
    let compile_seconds = gpu_scene.compile_seconds;
    let hardware_ray_query = gpu_scene.gpu.hardware_ray_query;
    native_log!("Native pipeline ready in {compile_seconds:.2}s; tracing {samples} samples...");
    let render_started = Instant::now();
    gpu_scene.add_samples(&mut target, samples)?;
    let scene = &gpu_scene.scene;
    let info = &gpu_scene.gpu.info;
    let averaged = gpu_scene.read_target(&target, 0)?;
    let mapped = &averaged;
    let mut aov_outputs = Vec::new();
    for (name, id) in [
        ("normal", layout::resource::NORMAL),
        ("albedo", layout::resource::ALBEDO),
    ] {
        let values = read_average(
            &gpu_scene.gpu.device,
            &gpu_scene.gpu.queue,
            target.buffers.get(&id).ok_or("Missing AOV buffer")?,
            scene.width,
            scene.height,
            samples,
        )?;
        fs::write(output.join(format!("{name}.rgba32f")), values)?;
        aov_outputs.push(name);
    }
    let hdr = mapped.clone();
    let mut rgb = Vec::with_capacity(scene.width as usize * scene.height as usize * 3);
    let mut minimum = f32::INFINITY;
    let mut maximum = f32::NEG_INFINITY;
    let mut mean = 0.0f64;
    for pixel in mapped.chunks_exact(16) {
        for channel in 0..4 {
            let v = f32::from_le_bytes(pixel[channel * 4..channel * 4 + 4].try_into()?);
            if !v.is_finite() {
                return Err("Non-finite native HDR pixel".into());
            }
            if channel < 3 {
                minimum = minimum.min(v);
                maximum = maximum.max(v);
                mean += v as f64;
                // Preview only: Reinhard plus sRGB. HDR is the comparison artifact.
                let linear = v.max(0.0) / (1.0 + v.max(0.0));
                let srgb = if linear <= 0.0031308 {
                    12.92 * linear
                } else {
                    1.055 * linear.powf(1.0 / 2.4) - 0.055
                };
                rgb.push((srgb.clamp(0.0, 1.0) * 255.0 + 0.5) as u8);
            }
        }
    }
    let render_seconds = render_started.elapsed().as_secs_f64();
    fs::write(output.join("render.rgba32f"), &hdr)?;
    // MuTracer's tracing coordinates have a bottom-left origin; PNG is top-left.
    let row_bytes = scene.width as usize * 3;
    for y in 0..scene.height as usize / 2 {
        let opposite = scene.height as usize - 1 - y;
        let (top, bottom) = rgb.split_at_mut(opposite * row_bytes);
        top[y * row_bytes..(y + 1) * row_bytes].swap_with_slice(&mut bottom[..row_bytes]);
    }
    let mut png = png::Encoder::new(
        fs::File::create(output.join("render.png"))?,
        scene.width,
        scene.height,
    );
    png.set_color(png::ColorType::Rgb);
    png.set_depth(png::BitDepth::Eight);
    png.write_header()?.write_image_data(&rgb)?;
    fs::write(
        output.join("result.json"),
        serde_json::to_vec_pretty(&json!({
            "width": scene.width, "height": scene.height, "samples": samples,
            "adapter": info.name, "backend": format!("{:?}", info.backend),
            "hardwareRayQuerySupported": hardware_ray_query, "hardwareRayTracingUsed": use_hwrt,
            "intersectionBackend": if use_hwrt { "authoritative HWRT" } else { "software BVH" },
            "shaderCompileSeconds": compile_seconds, "renderReadbackSeconds": render_seconds,
            "totalSeconds": start.elapsed().as_secs_f64(), "rgbMin": minimum, "rgbMax": maximum,
            "rgbMean": mean / (scene.width as f64 * scene.height as f64 * 3.0),
            "finitePixels": scene.width as u64 * scene.height as u64,
            "nativeSceneConstruction": true,
            "aot": "native input decoding, shared scene assembly/BLAS/TLAS/attributes/materials/atlas/lights/camera/full WGSL, sampling and frame packing",
            "nativeOptions": options,
            "buildTimeJavaScript": "none for scene construction or rendering",
            "runtime": "native Rust + scriptc machine code + wgpu; no Node/JS engine",
            "preview": "Reinhard + sRGB; compare render.rgba32f for numerical validation",
            "aovOutputs": aov_outputs,
            "hdrLayout": "little-endian f32 RGBA, bottom row first; linear sample average",
            "wholeLibraryNative": false
        }))?,
    )?;
    native_log!("Saved {}", output.join("render.png").display());
    Ok(())
}
