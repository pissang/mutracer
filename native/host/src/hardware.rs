use crate::{AssetId, Assets};
use serde::Deserialize;
use std::{borrow::Cow, collections::HashMap, time::Duration};
use wgpu::util::DeviceExt;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
#[cfg(target_os = "macos")]
mod metal_refit;
#[cfg(target_os = "macos")]
mod metal_tlas;

// Explicit AOT packet metadata; units belong to the contract, not uniform words.
#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeLayout {
    #[serde(default)]
    pub material_graphs: Vec<crate::api::MaterialGraphDiagnostic>,
    #[serde(default)]
    pub deferred_materials: bool,
    #[serde(default)]
    pub surface_bytecode: bool,
    pub has_alpha: bool,
    pub attribute_stride_bytes: usize,
    pub position_offset_bytes: usize,
    pub blas_offset: usize,
    pub is_empty: bool,
    pub instance_count: Option<usize>,
    pub instance_capacity: Option<usize>,
    pub bvh_capacity_bytes: Option<usize>,
    pub attribute_capacity_bytes: Option<usize>,
    pub bevel: bool,
    pub has_displacement: bool,
    #[serde(default)]
    pub indexed: bool,
    #[serde(default)]
    pub hardware_geometries: Vec<IndexedGeometry>,
}

#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedGeometry {
    #[serde(default)]
    opaque: bool,
    index_offset: u32,
    index_count: u32,
    pub vertex_offset: u32,
    pub vertex_count: u32,
    procedural: bool,
    dynamic: bool,
    bounds_offset: u32,
}
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capture {
    pub eligible: bool,
    #[serde(default)]
    pub authoritative: bool,
    #[serde(default)]
    pub indexed: bool,
    pub reason: Option<String>,
    pub shader: Option<AssetId>,
    #[serde(default)]
    pub geometries: Vec<Geometry>,
    #[serde(default)]
    pub instances: Vec<Instance>,
    pub triangle_map: Option<AssetId>,
}
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[derive(Default)]
pub struct Geometry {
    positions: AssetId,
    #[serde(default)]
    indices: Option<AssetId>,
    vertex_count: u32,
    #[serde(default)]
    index_count: Option<u32>,
    #[serde(default)]
    index_offset: u32,
    #[serde(default)]
    first_vertex: u32,
    vertex_stride: u64,
    #[serde(default)]
    bounds_offset: u32,
    #[serde(default)]
    dynamic: bool,
    #[serde(default)]
    pub(super) procedural: bool,
    #[serde(default)]
    non_opaque: bool,
}
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    geometry: usize,
    custom_index: u32,
    transform: [f32; 12],
}

// Metal's indirect TLAS descriptors refer to BLAS resource IDs, which do not
// establish a driver-visible dependency. wgpu-hal 30's Metal AS barrier is empty.
// Finish BLAS GPU work before even encoding the dependent TLAS, not merely before
// submitting it. The exact submission fence includes all earlier queue work.
pub(super) fn wait_for_as(device: &wgpu::Device, submission: wgpu::SubmissionIndex) -> Result<()> {
    device.poll(wgpu::PollType::Wait {
        submission_index: Some(submission),
        timeout: Some(Duration::from_secs(30)),
    })?;
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum HardwareBufferId {
    Packet(usize),
    Vertices(usize),
    Indices(usize),
    Mapping,
}
pub struct Resources {
    pub inputs: HashMap<HardwareBufferId, wgpu::Buffer>,
    indexed: bool,
    pub tlas: wgpu::Tlas,
    pub mapping: wgpu::Buffer,
    _blases: Vec<wgpu::Blas>,
    _vertices: Vec<wgpu::Buffer>,
    _indices: Vec<Option<wgpu::Buffer>>,
    raw_instances: Option<HashMap<(u32, u32), (usize, u32)>>,
    #[cfg(target_os = "macos")]
    metal_instances: Option<metal_tlas::Inputs>,
    pub(super) metal_refit_opt_in: bool,
    updatable_blases: Vec<bool>,
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) used_metal_refit: bool,
}

// HAL TLAS refits require update-capable storage from the first build.
fn tlas_flags() -> wgpu::AccelerationStructureFlags {
    wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE
        | if cfg!(target_os = "macos") {
            wgpu::AccelerationStructureFlags::ALLOW_UPDATE
        } else {
            wgpu::AccelerationStructureFlags::empty()
        }
}
#[cfg(target_os = "macos")]
fn metal_instance_inputs(
    device: &wgpu::Device,
    blases: &[wgpu::Blas],
    capture: &Capture,
) -> Result<Option<metal_tlas::Inputs>> {
    if capture.instances.is_empty()
        || !metal_refit::available(device)
        || std::env::var_os("MUTRACER_NATIVE_METAL_TLAS").is_some_and(|v| v == "0")
    {
        return Ok(None);
    }
    metal_tlas::Inputs::new(device, blases, capture).map(Some)
}

fn blas_refit_enabled(device: &wgpu::Device) -> bool {
    #[cfg(target_os = "macos")]
    {
        metal_refit::available(device)
            && std::env::var_os("MUTRACER_NATIVE_METAL_REFIT").is_none_or(|v| v != "0")
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = device;
        false
    }
}

// Source-order indexed compact vertices build AS inputs without a software BVH. The
// opt-out retains leaf-order inputs for explicit regression diagnostics.
pub(super) fn direct_input_enabled() -> bool {
    std::env::var_os("MUTRACER_NATIVE_DIRECT_AS").is_none_or(|v| v != "0")
}

pub fn prepare(
    device: &wgpu::Device,
    queue: &crate::GpuQueue,
    capture: &Capture,
    assets: &Assets,
    buffers: Option<&HashMap<usize, wgpu::Buffer>>,
) -> Result<Resources> {
    prepare_reusing(device, queue, capture, assets, buffers, None)
}
pub fn prepare_reusing(
    device: &wgpu::Device,
    queue: &crate::GpuQueue,
    capture: &Capture,
    assets: &Assets,
    buffers: Option<&HashMap<usize, wgpu::Buffer>>,
    reusable: Option<&HashMap<HardwareBufferId, wgpu::Buffer>>,
) -> Result<Resources> {
    let read = |name: &AssetId| -> Result<Cow<'_, [u8]>> {
        assets
            .get(name)
            .map(|data| Cow::Borrowed(data.as_slice()))
            .ok_or_else(|| format!("Missing HWRT resource {name:?}").into())
    };
    if !capture.eligible {
        return Err(capture
            .reason
            .clone()
            .unwrap_or("Unsupported hardware capture".into())
            .into());
    }
    let preparation_started = std::time::Instant::now();
    if capture.instances.len() > device.limits().max_tlas_instance_count as usize {
        return Err("HWRT TLAS instance count exceeds device limit".into());
    }
    if capture.geometries.iter().any(|g| {
        g.index_count.unwrap_or(g.vertex_count) / 3 > device.limits().max_blas_primitive_count
    }) {
        return Err("HWRT BLAS primitive count exceeds device limit".into());
    }
    let mut inputs = HashMap::new();
    let mut reused_bytes = 0u64;
    let mut payload_bytes = 0u64;
    let mut vertex_payload_bytes = 0u64;
    let mut upload = |name: HardwareBufferId,
                      data: &[u8],
                      usage: wgpu::BufferUsages,
                      vertex: bool| {
        let usage = usage | wgpu::BufferUsages::COPY_DST;
        let previous = reusable
            .and_then(|b| b.get(&name))
            .filter(|b| b.size() == data.len() as u64 && b.usage() == usage);
        let buffer = if let Some(previous) = previous {
            crate::write_scene_buffer(queue, previous, data);
            reused_bytes += previous.size();
            previous.clone()
        } else {
            crate::create_scene_buffer(device, queue, &format!("MuTracer {name:?}"), data, usage)
        };
        payload_bytes += data.len() as u64;
        if vertex {
            vertex_payload_bytes += data.len() as u64;
        }
        inputs.insert(name, buffer.clone());
        buffer
    };
    let direct_indices = if capture.indexed {
        Some(upload(
            HardwareBufferId::Packet(35),
            &read(&AssetId::Packet(35))?,
            wgpu::BufferUsages::BLAS_INPUT
                | wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_SRC
                | wgpu::BufferUsages::COPY_DST,
            false,
        ))
    } else {
        None
    };
    let direct_bounds = if capture.indexed && capture.geometries.iter().any(|g| g.procedural) {
        Some(upload(
            HardwareBufferId::Packet(38),
            &read(&AssetId::Packet(38))?,
            wgpu::BufferUsages::BLAS_INPUT,
            true,
        ))
    } else {
        None
    };
    let direct_positions = if capture.indexed && capture.geometries.iter().any(|g| !g.procedural) {
        Some(
            buffers
                .and_then(|b| b.get(&3))
                .ok_or("Missing resident compact attributes")?
                .clone(),
        )
    } else {
        None
    };
    let mut vertices = Vec::new();
    let mut sizes = Vec::new();
    let mut indices = Vec::new();
    let mut blases = Vec::new();
    for (geometry_id, geometry) in capture.geometries.iter().enumerate() {
        let data = if capture.indexed {
            Cow::Borrowed(&[] as &[u8])
        } else {
            read(&geometry.positions)?
        };
        if !capture.indexed
            && data.len()
                != if geometry.procedural {
                    geometry.vertex_count as usize / 3 * 24
                } else {
                    geometry.vertex_count as usize * 12
                }
        {
            return Err("Invalid hardware vertex bytes".into());
        }
        vertices.push(if capture.indexed {
            if geometry.procedural {
                direct_bounds
                    .as_ref()
                    .ok_or("Missing direct AABBs")?
                    .clone()
            } else {
                direct_positions
                    .as_ref()
                    .ok_or("Missing compact positions")?
                    .clone()
            }
        } else {
            upload(
                HardwareBufferId::Vertices(geometry_id),
                &data,
                wgpu::BufferUsages::BLAS_INPUT,
                true,
            )
        });
        indices.push(if capture.indexed {
            if geometry.procedural {
                None
            } else {
                direct_indices.clone()
            }
        } else {
            geometry
                .indices
                .as_ref()
                .map(|name| -> Result<wgpu::Buffer> {
                    let data = read(name)?;
                    if data.len() < geometry.vertex_count as usize * 4 {
                        return Err("HWRT explicit index buffer is too short".into());
                    }
                    Ok(upload(
                        HardwareBufferId::Indices(geometry_id),
                        &data[..geometry.vertex_count as usize * 4],
                        wgpu::BufferUsages::BLAS_INPUT,
                        false,
                    ))
                })
                .transpose()?
        });
        let flags = if geometry.non_opaque {
            wgpu::AccelerationStructureGeometryFlags::empty()
        } else {
            wgpu::AccelerationStructureGeometryFlags::OPAQUE
        };
        let descriptors = if geometry.procedural {
            wgpu::BlasGeometrySizeDescriptors::AABBs {
                descriptors: vec![wgpu::BlasAABBGeometrySizeDescriptor {
                    primitive_count: geometry.index_count.unwrap_or(geometry.vertex_count) / 3,
                    flags: wgpu::AccelerationStructureGeometryFlags::empty(),
                }],
            }
        } else {
            wgpu::BlasGeometrySizeDescriptors::Triangles {
                descriptors: vec![wgpu::BlasTriangleGeometrySizeDescriptor {
                    vertex_format: wgpu::VertexFormat::Float32x3,
                    vertex_count: geometry.vertex_count,
                    index_format: geometry.indices.as_ref().map(|_| wgpu::IndexFormat::Uint32),
                    index_count: geometry
                        .indices
                        .as_ref()
                        .map(|_| geometry.index_count.unwrap_or(geometry.vertex_count)),
                    flags,
                }],
            }
        };
        blases.push(device.create_blas(
            &wgpu::CreateBlasDescriptor {
                label: Some("MuTracer hardware BLAS"),
                flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE
                    | if blas_refit_enabled(device) {
                        wgpu::AccelerationStructureFlags::ALLOW_UPDATE
                    } else {
                        wgpu::AccelerationStructureFlags::empty()
                    },
                update_mode: wgpu::AccelerationStructureUpdateMode::Build,
            },
            descriptors.clone(),
        ));
        sizes.push(descriptors);
    }
    let instance_capacity = assets
        .get(&AssetId::Packet(31))
        .and_then(|bytes| serde_json::from_slice::<NativeLayout>(bytes).ok())
        .and_then(|l| l.instance_capacity)
        .unwrap_or(capture.instances.len())
        .max(1);
    if instance_capacity > device.limits().max_tlas_instance_count as usize {
        return Err("Resident HWRT instance count exceeds device limit".into());
    }
    let mut tlas = device.create_tlas(&wgpu::CreateTlasDescriptor {
        label: Some("MuTracer hardware TLAS"),
        max_instances: instance_capacity as u32,
        flags: tlas_flags(),
        update_mode: wgpu::AccelerationStructureUpdateMode::Build,
    });
    for (index, instance) in capture.instances.iter().enumerate() {
        tlas[index] = Some(wgpu::TlasInstance::new(
            blases
                .get(instance.geometry)
                .ok_or("Invalid BLAS reference")?,
            instance.transform,
            instance.custom_index,
            255,
        ));
    }
    let entries: Vec<_> = blases
        .iter()
        .zip(&sizes)
        .zip(&vertices)
        .enumerate()
        .map(|(i, ((blas, size), vertex_buffer))| wgpu::BlasBuildEntry {
            blas,
            geometry: match size {
                wgpu::BlasGeometrySizeDescriptors::Triangles { descriptors } => {
                    wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
                        size: &descriptors[0],
                        vertex_buffer,
                        first_vertex: capture.geometries[i].first_vertex,
                        vertex_stride: capture.geometries[i].vertex_stride,
                        index_buffer: indices[i].as_ref(),
                        first_index: indices[i]
                            .as_ref()
                            .map(|_| capture.geometries[i].index_offset),
                        transform_buffer: None,
                        transform_buffer_offset: None,
                    }])
                }
                wgpu::BlasGeometrySizeDescriptors::AABBs { descriptors } => {
                    wgpu::BlasGeometries::AabbGeometries(vec![wgpu::BlasAabbGeometry {
                        size: &descriptors[0],
                        stride: 24,
                        aabb_buffer: vertex_buffer,
                        primitive_offset: capture.geometries[i].bounds_offset * 24,
                    }])
                }
            },
        })
        .collect();
    let setup_ms = preparation_started.elapsed().as_secs_f64() * 1000.0;
    // All AS input uploads above must complete before the AS wall clock starts.
    // Metal does not expose encoder timestamps through this wgpu version.
    let drain_started = std::time::Instant::now();
    if super::profiling::gpu_enabled() {
        queue.submit([]);
        crate::GpuDevice::wait(device)?;
    }
    let upload_drain_ms = drain_started.elapsed().as_secs_f64() * 1000.0;
    let as_started = std::time::Instant::now();
    let timer = super::profiling::GpuTimer::new(device, 1, true);
    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("MuTracer initial BLAS build"),
    });
    if let Some(t) = &timer {
        t.stamp(&mut encoder, 0);
    }
    encoder.build_acceleration_structures(entries.iter(), std::iter::empty::<&wgpu::Tlas>());
    encoder.insert_debug_marker("MuTracer initial BLAS build complete");
    let blas_submission = queue.submit([encoder.finish()]);
    wait_for_as(device, blas_submission)?;
    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("MuTracer initial TLAS build"),
    });
    encoder.build_acceleration_structures(std::iter::empty::<&wgpu::BlasBuildEntry<'_>>(), [&tlas]);
    encoder.insert_debug_marker("MuTracer initial TLAS build complete");
    if let Some(t) = &timer {
        t.stamp(&mut encoder, 1);
        t.resolve(&mut encoder);
    }
    queue.submit([encoder.finish()]);
    let build_submit_ms = as_started.elapsed().as_secs_f64() * 1000.0;
    let completed_wall_ms = if super::profiling::gpu_enabled() {
        crate::GpuDevice::wait(device)?;
        Some(as_started.elapsed().as_secs_f64() * 1000.0)
    } else {
        None
    };
    #[cfg(target_os = "macos")]
    let as_storage_bytes = if super::profiling::enabled() {
        metal_refit::storage_bytes(
            device,
            &vertices,
            &indices,
            &capture.geometries,
            capture.instances.len() as u32,
        )
        .ok()
    } else {
        None
    };
    #[cfg(not(target_os = "macos"))]
    let as_storage_bytes: Option<u64> = None;

    let data = read(
        capture
            .triangle_map
            .as_ref()
            .ok_or("Missing HWRT triangle map")?,
    )?;
    let mapping = if let Some(buffer) = direct_indices {
        buffer
    } else {
        upload(
            HardwareBufferId::Mapping,
            &data,
            wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            false,
        )
    };
    drop(upload);
    if super::profiling::enabled() || super::profiling::gpu_enabled() {
        let gpu_ms = timer
            .as_ref()
            .and_then(|t| t.optional_milliseconds(device, queue));
        native_log!(
            "{}",
            serde_json::json!({"nativeAsProfile": {"inputSetupMs": setup_ms,"uploadDrainMs":upload_drain_ms,"cpuBuildSubmitMs": build_submit_ms,"completedWallMs": completed_wall_ms,"gpuMs": gpu_ms,"gpuTimestampUnavailable": if super::profiling::gpu_enabled() && timer.is_none() { Some("Encoder timestamp queries unavailable") } else { None },"blasCount": blases.len(),"instanceCount": capture.instances.len(),"vertexUploadBytes":vertex_payload_bytes,"asStorageRequiredBytes":as_storage_bytes}})
        );
    }
    if super::profiling::enabled() {
        native_log!(
            "{}",
            serde_json::json!({"nativeHardwareUploadProfile": {"kind":"geometry","writeBytes":payload_bytes, "vertexUploadBytes":vertex_payload_bytes, "bufferCapacityBytes":inputs.values().map(|b|b.size()).sum::<u64>(), "asStorageRequiredBytes":as_storage_bytes,"instanceCount":capture.instances.len()}})
        );
    }
    if super::profiling::enabled() {
        native_log!(
            "{}",
            serde_json::json!({"nativeHardwareReuseProfile": {"reusedBytes": reused_bytes}})
        );
    }
    // Software TLAS rebuilds may reorder instances. Match BLAS root/vertex region
    // rather than the previous instance index, preserving primitive identity.
    let mut raw_instances = assets.get(&AssetId::Packet(2)).map(|bytes| {
        bytes
            .chunks_exact(160)
            .zip(&capture.instances)
            .enumerate()
            .map(|(i, (record, instance))| {
                let word =
                    |offset| u32::from_le_bytes(record[offset..offset + 4].try_into().unwrap());
                (
                    (word(0), word(4)),
                    (
                        instance.geometry,
                        if capture.indexed {
                            word(0)
                        } else {
                            u32::from_le_bytes(data[i * 4..i * 4 + 4].try_into().unwrap())
                        },
                    ),
                )
            })
            .collect()
    });
    if capture.indexed {
        // Include hidden-at-creation BLASes: instance records are a visible subset.
        let roots = raw_instances.get_or_insert_with(HashMap::new);
        for (i, g) in capture.geometries.iter().enumerate() {
            roots.insert(
                (g.index_offset / 3, g.first_vertex),
                (i, g.index_offset / 3),
            );
        }
    }
    #[cfg(target_os = "macos")]
    let metal_instances = metal_instance_inputs(device, &blases, capture)?;
    Ok(Resources {
        #[cfg(target_os = "macos")]
        metal_instances,
        inputs,
        indexed: capture.indexed,
        raw_instances,
        tlas,
        mapping,
        updatable_blases: vec![blas_refit_enabled(device); blases.len()],
        metal_refit_opt_in: blas_refit_enabled(device),
        used_metal_refit: false,
        _blases: blases,
        _vertices: vertices,
        _indices: indices,
    })
}

// A validated plan owns no GPU side effects; rejected updates preserve old ASes.
pub struct TransformPlan {
    pub(super) instances: Vec<(usize, Instance, u32)>,
    replacement: Option<usize>,
}
impl Resources {
    /// Stage independent replacement BLASes; unchanged BLASes and their input
    /// buffers stay shared. Validation precedes GPU work and accepted ASes are
    /// never mutated, so a rejected candidate leaves the scene usable.
    pub fn rebuild_changed(
        &self,
        device: &wgpu::Device,
        queue: &crate::GpuQueue,
        capture: &Capture,
        writes: &super::scene::LightingUpdates,
        scene_buffers: &HashMap<usize, wgpu::Buffer>,
    ) -> Result<Resources> {
        if !self.indexed || !capture.indexed {
            return Err("Partial AS rebuild requires indexed source inputs".into());
        }
        let changed = writes
            .changed_blases
            .as_ref()
            .ok_or("Missing changed BLAS list")?;
        let old_blas_count = self._blases.len();
        if capture.geometries.len() < old_blas_count {
            return Err("Geometry append cannot remove resident BLASes".into());
        }
        let added_blases = capture.geometries.len() - old_blas_count;
        let appended_indices = if added_blases != 0 {
            let started = std::time::Instant::now();
            let required = capture
                .geometries
                .iter()
                .map(|g| {
                    (g.index_offset as u64 + g.index_count.unwrap_or(g.vertex_count) as u64) * 4
                })
                .max()
                .unwrap_or(0);
            let old_bytes = self.mapping.size();
            let buffer = if required > old_bytes {
                let size = required
                    .max(old_bytes + (old_bytes / 2).min(64 * 1024 * 1024))
                    .div_ceil(256)
                    * 256;
                if size > device.limits().max_buffer_size {
                    return Err("HWRT index buffer growth exceeds device limit".into());
                }
                let buffer = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("MuTracer grown HWRT indices"),
                    size,
                    usage: self.mapping.usage(),
                    mapped_at_creation: false,
                });
                let mut encoder = device.create_command_encoder(&Default::default());
                encoder.copy_buffer_to_buffer(&self.mapping, 0, &buffer, 0, old_bytes);
                queue.submit([encoder.finish()]);
                buffer
            } else {
                self.mapping.clone()
            };
            // Destinations are source index offsets, never the buffer capacity.
            // Old BLASes keep their old buffer; new BLASes and shading share the
            // retained prefix copied above plus only the appended index spans.
            for (id, destination, bytes) in &writes.hardware_writes {
                if *id != 35 {
                    continue;
                }
                if destination
                    .checked_add(bytes.len() as u64)
                    .is_none_or(|end| end > buffer.size())
                {
                    return Err("HWRT index append exceeds buffer capacity".into());
                }
                queue.write_buffer(&buffer, *destination, bytes);
            }
            if super::profiling::enabled() {
                native_log!(
                    "{}",
                    serde_json::json!({"nativeIndexAppendProfile": {
                    "uploadBytes": writes.hardware_writes.iter().filter(|(id,_,_)| *id == 35).map(|(_,_,bytes)| bytes.len()).sum::<usize>(),
                    "copyBytes": if required > old_bytes {old_bytes} else {0}, "capacityBytes": buffer.size(),
                    "ms": started.elapsed().as_secs_f64()*1000.}})
                );
            }
            Some(buffer)
        } else {
            None
        };
        let mut unique = std::collections::HashSet::new();
        let mut plans = Vec::new();
        let mut used_writes = std::collections::HashSet::new();
        let empty_input = Vec::new();
        for &index in changed {
            if !unique.insert(index) {
                return Err("Duplicate changed BLAS".into());
            }
            let geometry = capture
                .geometries
                .get(index)
                .ok_or("Changed BLAS out of bounds")?;
            let added = index >= old_blas_count;
            if geometry.procedural {
                // Procedural AS builds consume AABBs, while shading still
                // uploads the changed compact vertices through resource 3.
                let offset = geometry.first_vertex as u64 * geometry.vertex_stride;
                let length = geometry.vertex_count as usize * geometry.vertex_stride as usize;
                for (i, (id, destination, data)) in writes.hardware_writes.iter().enumerate() {
                    if *id == 3
                        && *destination >= offset
                        && destination
                            .checked_add(data.len() as u64)
                            .is_some_and(|end| end <= offset + length as u64)
                    {
                        used_writes.insert(i);
                    }
                }
            }
            let (id, offset, length) = if geometry.procedural {
                (
                    38,
                    geometry.bounds_offset as u64 * 24,
                    geometry.index_count.unwrap_or(geometry.vertex_count) as usize / 3 * 24,
                )
            } else {
                (
                    3,
                    geometry.first_vertex as u64 * geometry.vertex_stride,
                    geometry.vertex_count as usize * geometry.vertex_stride as usize,
                )
            };
            let mut data = None;
            for (write_index, (resource, destination, payload)) in
                writes.hardware_writes.iter().enumerate()
            {
                if *resource == id
                    && *destination >= offset
                    && destination
                        .checked_add(payload.len() as u64)
                        .is_some_and(|end| end <= offset + length as u64)
                {
                    used_writes.insert(write_index);
                    data = Some(payload);
                }
            }
            if geometry.procedural && data.is_none_or(|data| data.len() != length) {
                return Err("Missing exact changed geometry AS span".into());
            }
            let data = data.unwrap_or(&empty_input);
            if added {
                let index_offset = geometry.index_offset as u64 * 4;
                let index_length =
                    geometry.index_count.unwrap_or(geometry.vertex_count) as usize * 4;
                let index_write = writes
                    .hardware_writes
                    .iter()
                    .enumerate()
                    .find(|(_, (resource, destination, data))| {
                        *resource == 35
                            && *destination == index_offset
                            && data.len() == index_length
                    })
                    .ok_or("Missing appended HWRT index span")?
                    .0;
                used_writes.insert(index_write);
            }
            plans.push((index, geometry, data));
        }
        if used_writes.len() != writes.hardware_writes.len() {
            return Err("Unexpected hardware geometry span".into());
        }
        #[cfg(target_os = "macos")]
        let allow_update = self.metal_refit_opt_in && metal_refit::available(device);
        #[cfg(not(target_os = "macos"))]
        let allow_update = false;
        let mut blases = self._blases.clone();
        let mut vertices = self._vertices.clone();
        let mut indices = self._indices.clone();
        if added_blases != 0 {
            let positions = scene_buffers
                .get(&3)
                .ok_or("Missing appended HWRT attributes")?
                .clone();
            let index_buffer = appended_indices.as_ref().unwrap().clone();
            for _ in 0..added_blases {
                vertices.push(positions.clone());
                indices.push(Some(index_buffer.clone()));
            }
        }
        let mut sizes = Vec::new();
        for (index, geometry, data) in &plans {
            let flags = if geometry.non_opaque {
                wgpu::AccelerationStructureGeometryFlags::empty()
            } else {
                wgpu::AccelerationStructureGeometryFlags::OPAQUE
            };
            let descriptors = if geometry.procedural {
                wgpu::BlasGeometrySizeDescriptors::AABBs {
                    descriptors: vec![wgpu::BlasAABBGeometrySizeDescriptor {
                        primitive_count: geometry.index_count.unwrap_or(geometry.vertex_count) / 3,
                        flags: wgpu::AccelerationStructureGeometryFlags::empty(),
                    }],
                }
            } else {
                wgpu::BlasGeometrySizeDescriptors::Triangles {
                    descriptors: vec![wgpu::BlasTriangleGeometrySizeDescriptor {
                        vertex_format: wgpu::VertexFormat::Float32x3,
                        vertex_count: geometry.vertex_count,
                        index_format: Some(wgpu::IndexFormat::Uint32),
                        index_count: geometry.index_count,
                        flags,
                    }],
                }
            };
            if *index < old_blas_count {
                vertices[*index] = if geometry.procedural {
                    device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                        label: Some("MuTracer changed AS input"),
                        contents: data,
                        usage: wgpu::BufferUsages::BLAS_INPUT | wgpu::BufferUsages::COPY_DST,
                    })
                } else {
                    // Keep the candidate independent of the accepted AS input.
                    // GPU copy preserves untouched vertices; the scene buffer
                    // already contains the sparse attribute writes above.
                    let length = geometry.vertex_count as u64 * geometry.vertex_stride;
                    let buffer = device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("MuTracer changed AS input"),
                        size: length,
                        usage: wgpu::BufferUsages::BLAS_INPUT | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    });
                    let mut encoder = device.create_command_encoder(&Default::default());
                    encoder.copy_buffer_to_buffer(
                        &scene_buffers[&3],
                        geometry.first_vertex as u64 * geometry.vertex_stride,
                        &buffer,
                        0,
                        length,
                    );
                    queue.submit([encoder.finish()]);
                    buffer
                };
            }
            let blas = device.create_blas(
                &wgpu::CreateBlasDescriptor {
                    label: Some("MuTracer changed BLAS"),
                    flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE
                        | if allow_update {
                            wgpu::AccelerationStructureFlags::ALLOW_UPDATE
                        } else {
                            wgpu::AccelerationStructureFlags::empty()
                        },
                    update_mode: wgpu::AccelerationStructureUpdateMode::Build,
                },
                descriptors.clone(),
            );
            if *index < old_blas_count {
                blases[*index] = blas;
            } else {
                blases.push(blas);
            }
            sizes.push(descriptors);
        }
        let instance_capacity = self.tlas.get().len().max(capture.instances.len() + 2);
        if instance_capacity > device.limits().max_tlas_instance_count as usize {
            return Err("HWRT TLAS growth exceeds device instance limit".into());
        }
        let mut tlas = device.create_tlas(&wgpu::CreateTlasDescriptor {
            label: Some("MuTracer changed geometry TLAS"),
            max_instances: instance_capacity as u32,
            flags: tlas_flags(),
            update_mode: wgpu::AccelerationStructureUpdateMode::Build,
        });
        for (index, instance) in capture.instances.iter().enumerate() {
            tlas[index] = Some(wgpu::TlasInstance::new(
                &blases[instance.geometry],
                instance.transform,
                instance.custom_index,
                255,
            ));
        }
        let mut metal_blas_wall_ms: Option<f64> = None;
        #[cfg(target_os = "macos")]
        if allow_update && added_blases == 0 && changed.iter().all(|&i| self.updatable_blases[i]) {
            match self.refit_metal_candidate(
                device,
                queue,
                &plans,
                &mut blases,
                &vertices,
                &indices,
            ) {
                Ok(elapsed) => metal_blas_wall_ms = Some(elapsed),
                Err(error) => native_log!(
                    "{}",
                    serde_json::json!({"nativeMetalRefitFallback":error.to_string()})
                ),
            }
        }
        let entries: Vec<_> = plans
            .iter()
            .zip(&sizes)
            .map(|((index, geometry, _), size)| wgpu::BlasBuildEntry {
                blas: &blases[*index],
                geometry: match size {
                    wgpu::BlasGeometrySizeDescriptors::Triangles { descriptors } => {
                        wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
                            size: &descriptors[0],
                            vertex_buffer: &vertices[*index],
                            first_vertex: if *index < old_blas_count {
                                0
                            } else {
                                geometry.first_vertex
                            },
                            vertex_stride: geometry.vertex_stride,
                            index_buffer: indices[*index].as_ref(),
                            first_index: Some(geometry.index_offset),
                            transform_buffer: None,
                            transform_buffer_offset: None,
                        }])
                    }
                    wgpu::BlasGeometrySizeDescriptors::AABBs { descriptors } => {
                        wgpu::BlasGeometries::AabbGeometries(vec![wgpu::BlasAabbGeometry {
                            size: &descriptors[0],
                            stride: 24,
                            aabb_buffer: &vertices[*index],
                            primitive_offset: 0,
                        }])
                    }
                },
            })
            .collect();
        let profile = super::profiling::gpu_enabled();
        if profile {
            queue.submit([]);
            crate::GpuDevice::wait(device)?;
        }
        let started = std::time::Instant::now();
        let mut blas_completed_wall_ms = metal_blas_wall_ms;
        let mut tlas_submit_ms = 0.;
        let mut tlas_completed_wall_ms = None;
        let completed_wall_ms = if let Some(elapsed) = metal_blas_wall_ms {
            // wgpu prohibits mixing raw and high-level encoding APIs. The raw
            // refit has completed; encode its dependent TLAS after that fence.
            let tlas_started = std::time::Instant::now();
            let mut encoder = device.create_command_encoder(&Default::default());
            encoder.build_acceleration_structures(
                std::iter::empty::<&wgpu::BlasBuildEntry<'_>>(),
                [&tlas],
            );
            queue.submit([encoder.finish()]);
            tlas_submit_ms = tlas_started.elapsed().as_secs_f64() * 1000.;
            crate::GpuDevice::wait(device)?;
            tlas_completed_wall_ms = Some(tlas_started.elapsed().as_secs_f64() * 1000.);
            Some(elapsed + started.elapsed().as_secs_f64() * 1000.0)
        } else {
            let mut encoder = device.create_command_encoder(&Default::default());
            encoder
                .build_acceleration_structures(entries.iter(), std::iter::empty::<&wgpu::Tlas>());
            let blas_submission = queue.submit([encoder.finish()]);
            wait_for_as(device, blas_submission)?;
            if super::profiling::enabled() || profile {
                blas_completed_wall_ms = Some(started.elapsed().as_secs_f64() * 1000.);
            }
            let tlas_started = std::time::Instant::now();
            let mut encoder = device.create_command_encoder(&Default::default());
            encoder.build_acceleration_structures(
                std::iter::empty::<&wgpu::BlasBuildEntry<'_>>(),
                [&tlas],
            );
            queue.submit([encoder.finish()]);
            if super::profiling::enabled() || profile {
                tlas_submit_ms = tlas_started.elapsed().as_secs_f64() * 1000.;
            }
            if profile {
                crate::GpuDevice::wait(device)?;
                tlas_completed_wall_ms = Some(tlas_started.elapsed().as_secs_f64() * 1000.);
                Some(started.elapsed().as_secs_f64() * 1000.0)
            } else {
                None
            }
        };
        if super::profiling::enabled() || profile {
            native_log!(
                "{}",
                serde_json::json!({"nativeGeometryAsProfile":{
                    "changedBlasCount":changed.len(),"totalBlasCount":blases.len(),"blasCompletedWallMs":blas_completed_wall_ms,"tlasCpuSubmitMs":tlas_submit_ms,"tlasCompletedWallMs":tlas_completed_wall_ms,"blasTlasCompletedWallMs":completed_wall_ms,
                    "inputUploadBytes":plans.iter().map(|(_,_,data)|data.len()).sum::<usize>(),"method":if metal_blas_wall_ms.is_some() {"metal-refit"} else {"wgpu-rebuild"}
                }})
            );
        }
        let mut updatable_blases = self.updatable_blases.clone();
        updatable_blases.resize(blases.len(), false);
        for &index in changed {
            updatable_blases[index] = allow_update;
        }
        let mut inputs = self.inputs.clone();
        let mapping = if let Some(buffer) = appended_indices {
            inputs.insert(HardwareBufferId::Packet(35), buffer.clone());
            buffer
        } else {
            self.mapping.clone()
        };
        let mut raw_instances = self.raw_instances.clone().unwrap_or_default();
        for (index, geometry) in capture.geometries.iter().enumerate() {
            raw_instances.insert(
                (geometry.index_offset / 3, geometry.first_vertex),
                (index, geometry.index_offset / 3),
            );
        }
        #[cfg(target_os = "macos")]
        let metal_instances = metal_instance_inputs(device, &blases, capture)?;
        Ok(Resources {
            #[cfg(target_os = "macos")]
            metal_instances,
            inputs,
            indexed: self.indexed,
            tlas,
            mapping,
            _blases: blases,
            _vertices: vertices,
            _indices: indices,
            raw_instances: Some(raw_instances),
            metal_refit_opt_in: self.metal_refit_opt_in,
            used_metal_refit: metal_blas_wall_ms.is_some(),
            updatable_blases,
        })
    }

    #[cfg(target_os = "macos")]
    fn refit_metal_candidate(
        &self,
        device: &wgpu::Device,
        queue: &crate::GpuQueue,
        plans: &[(usize, &Geometry, &Vec<u8>)],
        blases: &mut [wgpu::Blas],
        vertices: &[wgpu::Buffer],
        indices: &[Option<wgpu::Buffer>],
    ) -> Result<f64> {
        // Draining completes old source-AS builds and all new input uploads.
        // Every raw input, source/destination AS and scratch stays owned here
        // until the completion fence. Each destination is a fresh allocation.
        queue.submit([]);
        crate::GpuDevice::wait(device)?;
        let started = std::time::Instant::now();
        let mut encoder = device.create_command_encoder(&Default::default());
        let mut scratches = Vec::new();
        let mut sources = Vec::new();
        for (index, geometry, _) in plans {
            let mut local = (*geometry).clone();
            local.first_vertex = 0;
            local.bounds_offset = 0;
            let size = metal_refit::scratch_size(
                device,
                &vertices[*index],
                indices[*index].as_ref(),
                &local,
                true,
            )?;
            scratches.push(device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("MuTracer Metal refit scratch"),
                size,
                usage: wgpu::BufferUsages::STORAGE,
                mapped_at_creation: false,
            }));
            sources.push(self._blases[*index].clone());
            metal_refit::encode(
                device,
                &mut encoder,
                &mut blases[*index],
                sources.last_mut().unwrap(),
                &vertices[*index],
                indices[*index].as_ref(),
                &local,
                scratches.last().unwrap(),
            )?;
        }
        // Only the raw encoder touched these fresh destinations. Register every
        // encoded BLAS; dependent high-level TLAS work follows the completion fence.
        unsafe {
            encoder.mark_acceleration_structures_built(
                plans.iter().map(|(index, _, _)| &blases[*index]),
                std::iter::empty::<&wgpu::Tlas>(),
            );
        }
        queue.submit([encoder.finish()]);
        crate::GpuDevice::wait(device)?;
        Ok(started.elapsed().as_secs_f64() * 1000.0)
    }
    pub fn transform_plan(
        &self,
        capture: &Capture,
        writes: &super::scene::LightingUpdates,
    ) -> Result<TransformPlan> {
        let roots = self
            .raw_instances
            .as_ref()
            .ok_or("Full scene commit required: no raw hardware instance metadata")?;
        let replacement = writes.native_layout.as_ref().and_then(|l| l.instance_count);
        let mut instances = Vec::new();
        for (_, offset, _, _, bytes) in writes.iter().filter(|record| record.0 == 2) {
            let first = *offset as usize / 160;
            if *offset % 160 != 0
                || replacement.is_none()
                    && (bytes.len() % 160 != 0
                        || first + bytes.len() / 160 > capture.instances.len())
            {
                return Err(
                    "Full scene commit required: hardware instance membership changed".into(),
                );
            }
            for (local, record) in bytes
                .chunks_exact(160)
                .take(replacement.unwrap_or(usize::MAX))
                .enumerate()
            {
                let i = first + local;
                let word =
                    |offset| u32::from_le_bytes(record[offset..offset + 4].try_into().unwrap());
                let &(geometry, base) = roots
                    .get(&(word(0), word(4)))
                    .ok_or("Full scene commit required: hardware BLAS placement changed")?;
                let matrix: [f32; 16] = std::array::from_fn(|k| f32::from_bits(word(80 + k * 4)));
                if matrix.iter().any(|v| !v.is_finite()) {
                    return Err("Non-finite hardware instance matrix".into());
                }
                instances.push((
                    i,
                    Instance {
                        geometry,
                        custom_index: i as u32,
                        transform: [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14].map(|k| matrix[k]),
                    },
                    base,
                ));
            }
        }
        if let Some(count) = replacement {
            if count > self.tlas.get().len() || instances.len() != count {
                return Err("Invalid resident instance replacement".into());
            }
        }
        Ok(TransformPlan {
            instances,
            replacement,
        })
    }
    pub fn update_transforms(
        &mut self,
        device: &wgpu::Device,
        queue: &crate::GpuQueue,
        plan: TransformPlan,
        capture: &mut Capture,
    ) -> Result<()> {
        if plan.instances.is_empty() && plan.replacement.is_none() {
            return Ok(());
        }
        #[cfg(target_os = "macos")]
        let dependencies_changed = plan.replacement.is_some()
            || plan.instances.iter().any(|(index, instance, _)| {
                capture.instances[*index].geometry != instance.geometry
            });
        if let Some(count) = plan.replacement {
            if plan.instances.len() != count {
                return Err("Incomplete instance replacement".into());
            }
            // First try keeping inactive TLAS slots with mask=0. Custom indices
            // of active slots follow the same compact order as the instance buffer.
            for i in count..self.tlas.get().len() {
                if let Some(mut instance) = self.tlas.get()[i].clone() {
                    instance.mask = 0;
                    self.tlas[i] = Some(instance);
                }
            }
            capture.instances = plan.instances.iter().map(|(_, i, _)| i.clone()).collect();
        }
        // Also fence a preceding geometry edit before encoding a TLAS-only edit.
        wait_for_as(device, queue.submit([]))?;
        let bytes = if self.indexed {
            0
        } else {
            plan.instances.len() * 4
        };
        for (index, instance, base) in &plan.instances {
            capture.instances[*index] = instance.clone();
            self.tlas[*index] = Some(wgpu::TlasInstance::new(
                &self._blases[instance.geometry],
                instance.transform,
                instance.custom_index,
                255,
            ));
            if !self.indexed {
                queue.write_buffer(&self.mapping, *index as u64 * 4, &base.to_le_bytes());
            }
        }
        if super::profiling::enabled() {
            native_log!(
                "{}",
                serde_json::json!({"nativeHardwareUploadProfile":{"kind":"transform","writeBytes":bytes,"instanceCount":plan.instances.len()}})
            );
        }
        #[cfg(target_os = "macos")]
        {
            if dependencies_changed {
                // A tracked build must register new BLASes. After a shrink it
                // can include masked slots, so refit only if the descriptor
                // count will match the tracked build's count.
                self.metal_instances = if self.tlas.get()[capture.instances.len()..]
                    .iter()
                    .all(Option::is_none)
                {
                    metal_instance_inputs(device, &self._blases, capture)?
                } else {
                    None
                };
            } else if let Some(inputs) = &self.metal_instances {
                let started = std::time::Instant::now();
                // Refit through half the resident batch; dense complete edits
                // rebuild traversal quality. The override supports measured A/B runs.
                let rebuild = match std::env::var("MUTRACER_NATIVE_TLAS_BUILD").as_deref() {
                    Ok("refit") => false,
                    Ok("rebuild") => true,
                    _ => plan.instances.len() > capture.instances.len() / 2,
                };
                let (bytes, calls) = inputs.update(
                    device,
                    queue,
                    &mut self._blases,
                    &mut self.tlas,
                    plan.instances
                        .iter()
                        .map(|(index, instance, _)| (*index, instance.clone())),
                    rebuild,
                )?;
                if super::profiling::enabled() {
                    native_log!(
                        "{}",
                        serde_json::json!({"nativeTlasProfile":{
                        "method":if rebuild {"metal-rebuild"} else {"metal-refit"}, "instanceUploadBytes":bytes,
                        "instanceUploadCalls":calls,"changedInstances":plan.instances.len(),
                        "completedWallMs":started.elapsed().as_secs_f64()*1000.}})
                    );
                }
                return Ok(());
            }
        }
        // Membership edits rebuild through wgpu, which registers their BLASes
        // for both this build and subsequent trace passes.
        #[cfg(target_os = "macos")]
        let completion = crate::native_completion::Recording::new();
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("MuTracer retained TLAS build"),
        });
        encoder.build_acceleration_structures(
            std::iter::empty::<&wgpu::BlasBuildEntry<'_>>(),
            [&self.tlas],
        );
        let _submission = queue.submit([encoder.finish()]);
        #[cfg(target_os = "macos")]
        if metal_refit::available(device) {
            wait_for_as(device, _submission)?;
            completion.finish().require_success("retained TLAS build")?;
        }
        Ok(())
    }
}
// Source-order inputs use the shared TS geometry regions. Leaf-order extraction
// remains available for explicit regression diagnostics; both supply identity
// only, never a software recomputation of a hardware hit or miss.
pub fn capture_from_resources(assets: &mut Assets, layout: &NativeLayout) -> Result<Capture> {
    if layout.indexed {
        return from_indexed(assets, layout);
    }
    let source = assets
        .get(&AssetId::Packet(33))
        .ok_or("Missing authoritative HWRT shader")?
        .clone();
    let words = |name: &AssetId| -> Result<Vec<u32>> {
        let bytes = assets.get(name).ok_or("Missing packed HWRT input")?;
        if bytes.len() % 4 != 0 {
            return Err("Invalid packed HWRT input".into());
        }
        Ok(bytemuck::pod_collect_to_vec::<u8, u32>(bytes))
    };
    let blas_offset = layout.blas_offset;
    let instances = words(&AssetId::Packet(2))?;
    let bvh = words(&AssetId::Packet(1))?;
    let attributes = words(&AssetId::Packet(3))?;
    if layout.attribute_stride_bytes % 4 != 0 || layout.position_offset_bytes % 4 != 0 {
        return Err("Invalid native HWRT attribute alignment".into());
    }
    let stride = layout.attribute_stride_bytes / 4;
    let position = layout.position_offset_bytes / 4;
    if !layout.is_empty
        && (stride == 0 || layout.instance_count.is_none() && instances.len() % 40 != 0)
    {
        return Err("Invalid native HWRT layout".into());
    }
    let count = if layout.is_empty {
        0
    } else {
        layout.instance_count.unwrap_or(instances.len() / 40)
    };
    let mut mapping = vec![0u32; count];
    let mut geometries = Vec::new();
    let mut placements = Vec::new();
    let mut cache = HashMap::new();
    let mut generated = HashMap::new();
    for id in 0..count {
        let encoded = instances[id * 40];
        if encoded >> 30 != 0 {
            return Err("HWRT requires BVH2 packing".into());
        }
        let root = blas_offset + encoded as usize;
        let vertex_offset = instances[id * 40 + 1] as usize;
        let geometry = if let Some(&(index, _)) = cache.get(&(root, vertex_offset)) {
            index
        } else {
            let mut stack = vec![root];
            let mut positions = Vec::<u8>::new();
            let mut bounds = Vec::<u8>::new();
            let mut displaced = false;
            let mut triangle_count = 0u32;
            let base = mapping.len() as u32;
            let mut visited = 0;
            while let Some(node) = stack.pop() {
                visited += 1;
                if visited > bvh.len() / 4 {
                    return Err("Invalid cyclic BVH input".into());
                }
                let child = *bvh.get(node * 4 + 3).ok_or("BVH node out of bounds")? as i32;
                if child >= 0 {
                    stack.push(root + child as usize);
                    stack.push(node + 2);
                    continue;
                }
                for k in 0..child.unsigned_abs() as usize {
                    let record = node + 2 + k;
                    mapping.push(record as u32);
                    triangle_count += 1;
                    displaced |= f32::from_bits(instances[id * 40 + 3]).abs() > 0.0
                        && *bvh
                            .get(record * 4 + 3)
                            .ok_or("Missing displacement range")?
                            != 0;
                    for coordinate in [0, 1, 2, 4, 5, 6] {
                        bounds.extend(
                            bvh.get(node * 4 + coordinate)
                                .ok_or("Missing leaf bounds")?
                                .to_le_bytes(),
                        );
                    }
                    for corner in 0..3 {
                        let vertex = *bvh
                            .get(record * 4 + corner)
                            .ok_or("BVH triangle out of bounds")?
                            as usize
                            + vertex_offset;
                        let off = vertex
                            .checked_mul(stride)
                            .and_then(|v| v.checked_add(position))
                            .ok_or("Attribute offset overflow")?;
                        for &word in attributes
                            .get(off..off + 3)
                            .ok_or("HWRT vertex out of bounds")?
                        {
                            if !f32::from_bits(word).is_finite() {
                                return Err("Non-finite HWRT vertex".into());
                            }
                            positions.extend(word.to_le_bytes());
                        }
                    }
                }
            }
            if positions.is_empty() {
                return Err("Empty HWRT geometry".into());
            }
            let index = geometries.len();
            let name = AssetId::GeometryPositions(index);
            geometries.push(Geometry {
                positions: name.clone(),
                indices: (!displaced).then(|| AssetId::Packet(35)),
                vertex_count: triangle_count * 3,
                procedural: displaced,
                non_opaque: layout.has_alpha,
                vertex_stride: 12,
                ..Default::default()
            });
            generated.insert(name, if displaced { bounds } else { positions });
            cache.insert((root, vertex_offset), (index, base));
            index
        };
        mapping[id] = cache
            .get(&(root, vertex_offset))
            .ok_or("Missing HWRT map base")?
            .1;
        let m: Vec<_> = instances[id * 40 + 20..id * 40 + 36]
            .iter()
            .map(|v| f64::from(f32::from_bits(*v)))
            .collect();
        placements.push(Instance {
            geometry,
            custom_index: id as u32,
            transform: [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14].map(|i| m[i] as f32),
        });
    }
    generated.insert(
        AssetId::HardwareMap,
        bytemuck::cast_slice(&mapping).to_vec(),
    );
    generated.insert(AssetId::HardwareShader, source);
    assets.extend(generated);
    Ok(Capture {
        eligible: true,
        indexed: false,
        authoritative: true,
        reason: None,
        shader: Some(AssetId::HardwareShader),
        geometries,
        instances: placements,
        triangle_map: Some(AssetId::HardwareMap),
    })
}

// TS supplies compact geometry regions and local displacement AABBs. Rust only
// binds buffers and converts instance matrices for the wgpu API.
fn from_indexed(assets: &mut Assets, layout: &NativeLayout) -> Result<Capture> {
    if layout.position_offset_bytes != 0 || layout.attribute_stride_bytes < 12 {
        return Err("Unsupported HWRT position layout".into());
    }
    let attributes = assets
        .get(&AssetId::Packet(3))
        .ok_or("Missing indexed attributes")?;
    if attributes.len() < layout.attribute_stride_bytes && !layout.is_empty {
        return Err("Missing indexed attributes".into());
    }
    indexed_capture(
        layout,
        assets
            .get(&AssetId::Packet(2))
            .ok_or("Missing indexed instances")?,
    )
}

// Retained geometry edits need only layout and instance metadata. Their source
// spans are validated by the update packet and never reconstructed as full CPU arrays.
pub(super) fn indexed_capture(layout: &NativeLayout, instance_bytes: &[u8]) -> Result<Capture> {
    let geometries = layout
        .hardware_geometries
        .iter()
        .map(|g| Geometry {
            positions: AssetId::Packet(if g.procedural { 38 } else { 3 }),
            indices: (!g.procedural).then(|| AssetId::Packet(35)),
            vertex_count: g.vertex_count,
            first_vertex: g.vertex_offset,
            index_count: Some(g.index_count),
            index_offset: g.index_offset,
            vertex_stride: layout.attribute_stride_bytes as u64,
            bounds_offset: g.bounds_offset,
            dynamic: g.dynamic,
            procedural: g.procedural,
            // PDM keeps its accepted candidate order and AS flags. Its shared
            // random stream depends on traversal order, so the closest fast
            // path is conservatively disabled for a scene containing PDM.
            non_opaque: if layout.has_displacement {
                layout.has_alpha
            } else {
                !g.opaque
            },
        })
        .collect();
    let mut instances = Vec::new();
    if !layout.is_empty {
        for (i, record) in instance_bytes
            .chunks_exact(160)
            .take(layout.instance_count.unwrap_or(usize::MAX))
            .enumerate()
        {
            let word = |k: usize| u32::from_le_bytes(record[k * 4..k * 4 + 4].try_into().unwrap());
            let geometry = layout
                .hardware_geometries
                .iter()
                .position(|g| g.index_offset / 3 == word(0))
                .ok_or("Missing indexed geometry region")?;
            instances.push(Instance {
                geometry,
                custom_index: i as u32,
                transform: [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14]
                    .map(|k| f32::from_bits(word(20 + k))),
            });
        }
    }
    Ok(Capture {
        eligible: true,
        authoritative: true,
        indexed: true,
        reason: None,
        shader: Some(AssetId::Packet(33)),
        geometries,
        instances,
        triangle_map: Some(AssetId::Packet(35)),
    })
}

// Explicit diagnostic isolation; never called by commit/render entry points.
pub fn isolate_diagnostic(
    capture: &mut Capture,
    assets: &mut Assets,
    instance: u32,
    primitive: Option<usize>,
) -> Result<()> {
    capture.instances.retain(|i| i.custom_index == instance);
    let placement = capture
        .instances
        .first()
        .ok_or("Unknown diagnostic instance")?;
    if let Some(primitive) = primitive {
        let geometry = &mut capture.geometries[placement.geometry];
        if geometry.procedural {
            return Err("Diagnostic isolation expects triangles".into());
        }
        if capture.indexed {
            let base = geometry.index_offset / 3 + primitive as u32;
            geometry.index_offset += primitive as u32 * 3;
            geometry.index_count = Some(3);
            let records = assets
                .get_mut(&AssetId::Packet(2))
                .ok_or("Missing indexed instances")?;
            records[instance as usize * 160..instance as usize * 160 + 4]
                .copy_from_slice(&base.to_le_bytes());
            return Ok(());
        }
        let source = assets
            .get(&geometry.positions)
            .ok_or("Missing diagnostic vertices")?;
        let vertices = source
            .get(primitive * 36..primitive * 36 + 36)
            .ok_or("Unknown diagnostic primitive")?
            .to_vec();
        assets.insert(geometry.positions.clone(), vertices);
        geometry.vertex_count = 3;
        let name = capture
            .triangle_map
            .as_ref()
            .ok_or("Missing diagnostic mapping")?;
        let old = assets.get(name).ok_or("Missing diagnostic mapping")?;
        let read = |i: usize| u32::from_le_bytes(old[i * 4..i * 4 + 4].try_into().unwrap());
        let record = read(read(instance as usize) as usize + primitive);
        let mut mapping = vec![0u32; instance as usize + 2];
        mapping[instance as usize] = instance + 1;
        mapping[instance as usize + 1] = record;
        assets.insert(name.clone(), bytemuck::cast_slice(&mapping).to_vec());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires a real GPU; run npm run native:ci:gpu"]
    fn retired_indices_are_reused_for_every_geometry_size() {
        let gpu =
            crate::GpuDevice::with_backend(1).expect("GPU validation requires a working device");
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
}

#[cfg(test)]
mod as_sync_tests;
