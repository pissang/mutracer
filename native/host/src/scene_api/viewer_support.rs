//! Indexed scene adapters for the native viewer.
pub use super::descriptor::Descriptor;
pub use super::encoder::{Environment, Material, Mesh, SceneData, Texture, material_values};
pub use super::gltf::{Animation, Clip, Model};
pub use crate::profiling::viewer::{Capture, Pending, Times};

pub fn scene_from_gltf_model(model: &Model) -> crate::api::Result<super::ImportedScene> {
    super::gltf::import(model)
        .map_err(|error| crate::api::error(crate::api::Status::InvalidArgument, error.to_string()))
}

// Create the viewer's shared device through the SDK's Metal queue observer too.
// A plain adapter.request_device + Engine::on_device cannot see execution errors.
pub fn request_device(
    adapter: &wgpu::Adapter,
    descriptor: &wgpu::DeviceDescriptor<'_>,
) -> crate::api::Result<(wgpu::Device, wgpu::Queue)> {
    crate::native_completion::request_device(adapter, descriptor)
        .map_err(|e| crate::api::error(crate::api::Status::Unavailable, e.to_string()))
}

// The offline OIDN output is already display-linear.
pub fn encode_temporal_png(image: crate::api::Image) -> crate::Result<Vec<u8>> {
    let mut bytes = Vec::with_capacity(image.data.len());
    for p in image.data.chunks_exact(4) {
        for &v in &p[..3] {
            let s = if v <= 0.0031308 {
                12.92 * v
            } else {
                1.055 * v.powf(1. / 2.4) - 0.055
            };
            bytes.push((s.clamp(0., 1.) * 255.).round() as u8);
        }
        bytes.push((p[3].clamp(0., 1.) * 255.).round() as u8);
    }
    let pixels = image::RgbaImage::from_raw(image.width, image.height, bytes)
        .ok_or("Incomplete temporal readback")?;
    let mut out = std::io::Cursor::new(Vec::new());
    pixels.write_to(&mut out, image::ImageFormat::Png)?;
    Ok(out.into_inner())
}
