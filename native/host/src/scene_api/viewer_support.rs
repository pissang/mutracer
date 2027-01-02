//! Indexed scene adapters for the native viewer.
pub use super::descriptor::Descriptor;
pub use super::encoder::{Environment, Material, Mesh, SceneData, Texture, material_values};
pub use super::gltf::{Animation, Clip, Model};
pub use crate::profiling::frame::{PendingFrame, profile_frame};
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
    let bytes = crate::api::display::png_encode::linear_rgba8(&image);
    let pixels = image::RgbaImage::from_raw(image.width, image.height, bytes)
        .ok_or("Incomplete temporal readback")?;
    let mut out = std::io::Cursor::new(Vec::new());
    pixels.write_to(&mut out, image::ImageFormat::Png)?;
    Ok(out.into_inner())
}

// Poll an already submitted sample without queuing another display of the
// same image. The next tick handles publication, cancellation or an error.
pub fn service_flight(render: &crate::api::Render) -> crate::api::Result<bool> {
    render.service_flight()
}

// A graph query may need to publish a new scene, including while paused.
// A camera-only edit belongs to the next RenderLoop tick. Committing it here
// would invalidate the preview being traced or filtered for presentation.
pub fn graph_diagnostics(
    engine: &crate::api::Engine,
) -> crate::api::Result<crate::api::Diagnostics> {
    if engine.scene_pending() {
        engine.update()?;
    }
    Ok(engine.diagnostics())
}
