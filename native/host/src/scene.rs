//! Validated raw scene boundary. Only returned AOT bytes are retained by Rust.
use super::*;
mod compact_kernel;
mod geometry_kernels;
mod geometry_validation;
pub(crate) mod material_graph;
use crate::layout::{
    WORD_BYTES, batch as b, camera as cam, extension as ext, geometry as g, header as h, kind,
    light as l, material as mat, mesh as m, packet_entry as pe, packet_header as ph,
    resource as res, sampler, texture as t,
};
unsafe extern "C" {
    fn mt_core_graph_fold(
        input: *const u8,
        length: usize,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_graph_fallback(previous: u32, token: u32, output: *mut *const u8, size: *mut usize);
    fn mt_core_compact_kernel(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_surface_hit(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_preparation_profile(on: u32, output: *mut *const u8, size: *mut usize);
    fn mt_core_geometry_kernel_hints(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_configure(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );

    fn mt_core_native_hardware_scene(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_native_scene_begin(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_native_scene_blas(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_native_scene_finish(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_release(token: u32, output: *mut *const u8, size: *mut usize);
    fn mt_core_scene_sync(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_sync_hints(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_accept_sync(token: u32, output: *mut *const u8, size: *mut usize);
    fn mt_core_scene_release_sync(token: u32, output: *mut *const u8, size: *mut usize);
    fn mt_core_scene_light_list(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_instance_colors(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_atlas(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_material(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_native_geometry_begin(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_native_geometry_finish(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_accept_geometry(token: u32, output: *mut *const u8, size: *mut usize);
    fn mt_core_native_transform_begin(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_native_transform_finish(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_accept_transform(token: u32, output: *mut *const u8, size: *mut usize);
    fn mt_core_scene_accept_lighting(token: u32, output: *mut *const u8, size: *mut usize);
    fn mt_core_scene_light(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_environment(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_aov(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_target(
        input: *const u8,
        length: usize,
        token: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
    fn mt_core_scene_camera(
        input: *const u8,
        length: usize,
        width: u32,
        height: u32,
        output: *mut *const u8,
        size: *mut usize,
    );
}
/// Header-only graph presence query for retained interactive sampling. Invalid
/// spans return false; the ordinary preparation validator reports their errors.
pub(crate) fn has_material_graphs(bytes: &[u8]) -> bool {
    let word = |i: usize| {
        bytes
            .get(i * 4..i * 4 + 4)
            .map(|b| u32::from_le_bytes(b.try_into().unwrap()) as usize)
    };
    let Some(version) = word(h::VERSION) else {
        return false;
    };
    if version < 8 {
        return false;
    }
    let (Some(count), Some(offset)) = (word(h::MATERIAL_COUNT), word(h::MATERIAL_OFFSET)) else {
        return false;
    };
    if count
        .checked_mul(mat::WORDS)
        .and_then(|n| offset.checked_add(n))
        .is_none_or(|end| end > bytes.len() / 4)
    {
        return false;
    }
    (0..count).any(|i| word(offset + i * mat::WORDS + mat::GRAPH).is_some_and(|at| at != 0))
}
pub(crate) const MAX_BYTES: usize = crate::memory_budget::SCENE_WIRE_BYTES;
const MAX_PREPARED_BYTES: usize = crate::memory_budget::RESOURCE_WIRE_BYTES;

// Invertibility is independent of scene units. A fixed determinant threshold
// rejects valid millimetre/small-unit glTFs such as Khronos ToyCar.
pub(crate) fn invertible_affine(matrix: &[f32; 16]) -> bool {
    if !matrix.iter().all(|v| v.is_finite())
        || [3, 7, 11].iter().any(|i| matrix[*i] != 0.)
        || matrix[15] != 1.
    {
        return false;
    }
    let column =
        |i: usize| glam::DVec3::new(matrix[i] as f64, matrix[i + 1] as f64, matrix[i + 2] as f64);
    let (a, b, c) = (column(0), column(4), column(8));
    let scale = a.length() * b.length() * c.length();
    scale > 0.
        && a.dot(b.cross(c)).abs() / scale >= 1e-12
        && glam::Mat4::from_cols_array(matrix).inverse().is_finite()
}
struct Words<'a>(&'a [u8]);
impl Words<'_> {
    fn len(&self) -> usize {
        self.0.len() / 4
    }
    fn u(&self, i: usize) -> usize {
        u32::from_le_bytes(self.0[i * 4..i * 4 + 4].try_into().unwrap()) as usize
    }
    fn f(&self, i: usize) -> f32 {
        f32::from_bits(self.u(i) as u32)
    }
    fn span(&self, off: usize, count: usize) -> Result<()> {
        if off < h::WORDS || off > self.len() || count > self.len() - off {
            return Err("Scene span is out of bounds".into());
        }
        Ok(())
    }
    fn finite(&self, off: usize, count: usize) -> Result<()> {
        let bytes = &self.0[off * 4..(off + count) * 4];
        #[cfg(target_endian = "little")]
        if let Ok(floats) = bytemuck::try_cast_slice::<u8, f32>(bytes) {
            if !floats.iter().all(|v| v.is_finite()) {
                return Err("Scene contains non-finite values".into());
            }
            return Ok(());
        }
        if !(off..off + count).all(|i| self.f(i).is_finite()) {
            return Err("Scene contains non-finite values".into());
        }
        Ok(())
    }
    fn indices_in_range(&self, off: usize, count: usize, limit: usize) -> bool {
        let bytes = &self.0[off * 4..(off + count) * 4];
        #[cfg(target_endian = "little")]
        if let Ok(indices) = bytemuck::try_cast_slice::<u8, u32>(bytes) {
            return indices
                .iter()
                .copied()
                .max()
                .is_none_or(|m| (m as usize) < limit);
        }
        (0..count).all(|k| self.u(off + k) < limit)
    }
    fn affine(&self, off: usize) -> Result<()> {
        self.finite(off, 16)?;
        let matrix = std::array::from_fn(|i| self.f(off + i));
        if !invertible_affine(&matrix) {
            return Err("Scene requires invertible affine transforms".into());
        }
        Ok(())
    }
    fn reserved(&self, off: usize, count: usize) -> Result<()> {
        if (off..off + count).any(|i| self.u(i) != 0) {
            return Err("Unknown scene descriptor fields".into());
        }
        Ok(())
    }
}
// HWRT custom instance IDs have 24 bits. Every instance also needs a 160-byte
// traversal record, independent of the adapter's (checked later) TLAS limit.
pub(crate) fn instance_limit() -> usize {
    (crate::memory_budget::bytes() / 160).min(1 << 24)
}
pub(super) fn validate(bytes: &[u8]) -> Result<()> {
    validate_changed(bytes, &[])
}
/// Like `validate`, but skips per-element scans of geometries and textures
/// marked unchanged (`commit_plan::unchanged_records`) against a descriptor
/// that already passed validation; spans and references are still checked.
pub(super) fn validate_changed(bytes: &[u8], unchanged: &[u8]) -> Result<()> {
    if bytes.len() < h::WORDS * WORD_BYTES || bytes.len() > MAX_BYTES || bytes.len() % 4 != 0 {
        return Err("Invalid scene byte length".into());
    }
    crate::memory_budget::check(bytes.len(), "Scene descriptor")?;
    let w = Words(bytes);
    let version = w.u(h::VERSION);
    if !(5..=crate::layout::version::SCENE).contains(&version) || w.u(h::LENGTH) != w.len() {
        return Err("Scene descriptor version/length mismatch".into());
    }
    let texture_words = if version >= 7 { t::WORDS } else { t::WORDS - 1 };
    if !crate::image_limits::valid([w.u(h::WIDTH) as u32, w.u(h::HEIGHT) as u32]) {
        return Err("Scene image dimensions exceed probe limits".into());
    }
    if w.u(h::GEOMETRY_COUNT) == 0
        || w.u(h::GEOMETRY_COUNT) > 65536
        || w.u(h::MESH_COUNT) == 0
        || w.u(h::MESH_COUNT) > instance_limit()
        || w.u(h::MATERIAL_COUNT) == 0
        || w.u(h::MATERIAL_COUNT) > 65536
        || w.u(h::LIGHT_COUNT) > 1024
        || w.u(h::TEXTURE_COUNT) > 65536
    {
        return Err(format!("Scene counts exceed limits: geometries {}, meshes {}, materials {}, lights {}, textures {}; require 1..65536 geometry/material, meshes within memory/24-bit instance budget, 0..1024 lights, 0..65536 textures", w.u(h::GEOMETRY_COUNT), w.u(h::MESH_COUNT), w.u(h::MATERIAL_COUNT), w.u(h::LIGHT_COUNT), w.u(h::TEXTURE_COUNT)).into());
    }
    for (count, offset, stride) in [
        (h::GEOMETRY_COUNT, h::GEOMETRY_OFFSET, g::WORDS),
        (h::MESH_COUNT, h::MESH_OFFSET, m::WORDS),
        (h::MATERIAL_COUNT, h::MATERIAL_OFFSET, mat::WORDS),
        (h::TEXTURE_COUNT, h::TEXTURE_OFFSET, texture_words),
    ] {
        w.span(w.u(offset), w.u(count) * stride)?;
    }
    w.span(
        w.u(h::LIGHT_OFFSET),
        w.u(h::LIGHT_COUNT) * if version >= 6 { l::WORDS } else { 28 },
    )?;
    w.reserved(h::RESERVED, 1)?;

    w.reserved(h::RESERVED_END, h::WORDS - h::RESERVED_END)?;
    if w.u(h::GROUNDED_BACKGROUND) != 0 {
        let at = w.u(h::GROUNDED_BACKGROUND);
        w.span(at, 6)?;
        w.finite(at, 5)?;
        w.reserved(at + 5, 1)?;
        if w.f(at) <= 0. || w.f(at + 1) <= w.f(at) {
            return Err("Invalid grounded background dimensions".into());
        }
    }
    if w.u(h::ENVIRONMENT_SETTINGS) != 0 {
        let at = w.u(h::ENVIRONMENT_SETTINGS);
        w.span(at, 4)?;
        w.finite(at, 4)?;
        if w.f(at) < 0. || w.f(at + 2) < 0. {
            return Err("Environment intensity must be nonnegative".into());
        }
    }
    for (field, count) in [
        (h::MESH_AOV_IDS, h::MESH_COUNT),
        (h::MATERIAL_AOV_IDS, h::MATERIAL_COUNT),
    ] {
        let offset = w.u(field);
        if offset != 0 {
            w.span(offset, w.u(count))?;
            let mut ids = std::collections::HashSet::new();
            for i in 0..w.u(count) {
                let id = w.u(offset + i);
                if id == u32::MAX as usize || !ids.insert(id) {
                    return Err("AOV IDs must be unique and cannot equal UINT32_MAX".into());
                }
            }
        }
    }
    if w.u(h::BATCH_OFFSET) != 0 {
        w.span(w.u(h::BATCH_OFFSET), w.u(h::MESH_COUNT) * b::WORDS)?;
    }
    if w.u(h::QUALITY_FLAGS) & !7 != 0
        || w.u(h::QUALITY_FLAGS) & 4 != 0 && w.u(h::BACKGROUND_TEXTURE) != 0
    {
        return Err("Unknown/incompatible scene quality flags".into());
    }
    for field in [h::ENVIRONMENT_TEXTURE, h::BACKGROUND_TEXTURE] {
        let reference = w.u(field);
        if reference > w.u(h::TEXTURE_COUNT) {
            return Err("Environment/background texture reference is out of range".into());
        }
        if reference != 0
            && w.u(w.u(h::TEXTURE_OFFSET) + (reference - 1) * texture_words + t::STORAGE) != 1
        {
            return Err("Environment/background requires linear RGBA32F".into());
        }
    }

    w.finite(h::BACKGROUND_COLOR, 4)?;
    let (mut geometry_words, geometry_costs) = geometry_validation::validate(&w, unchanged)?;
    let mut expanded_instances = 0usize;
    for i in 0..w.u(h::MESH_COUNT) {
        let o = w.u(h::MESH_OFFSET) + i * m::WORDS;
        if w.u(o + m::GEOMETRY) >= w.u(h::GEOMETRY_COUNT)
            || w.u(o + m::MATERIAL) >= w.u(h::MATERIAL_COUNT)
        {
            return Err("Mesh geometry/material reference is out of range".into());
        }
        let material_count;

        material_count = w.u(o + m::MATERIAL_COUNT).max(1);
        if w.u(o + m::MATERIAL_COUNT) > 65536
            || w.u(o + m::MATERIAL_COUNT) == 0 && w.u(o + m::MATERIAL_TABLE) != 0
        {
            return Err("Invalid mesh material table".into());
        }
        if w.u(o + m::MATERIAL_COUNT) != 0 {
            w.span(w.u(o + m::MATERIAL_TABLE), w.u(o + m::MATERIAL_COUNT))?;
            if (0..w.u(o + m::MATERIAL_COUNT))
                .any(|k| w.u(w.u(o + m::MATERIAL_TABLE) + k) >= w.u(h::MATERIAL_COUNT))
            {
                return Err("Mesh material table reference is out of range".into());
            }
        }

        let geometry = w.u(h::GEOMETRY_OFFSET) + w.u(o + m::GEOMETRY) * g::WORDS;
        if w.u(geometry + g::MATERIAL_INDEX) != 0 {
            if (0..w.u(geometry + g::VERTEX_COUNT))
                .any(|k| w.u(w.u(geometry + g::MATERIAL_INDEX) + k) >= material_count)
            {
                return Err("Vertex material index is out of range".into());
            }
            geometry_words += geometry_costs[w.u(o + m::GEOMETRY)];
            if geometry_words > crate::memory_budget::bytes() / 4 {
                return Err("Multi-material geometry expansion exceeds probe budget".into());
            }
        }
        let mut instance_count = 1;
        if w.u(h::BATCH_OFFSET) != 0 {
            let io = w.u(h::BATCH_OFFSET) + i * b::WORDS;
            w.reserved(io + b::RESERVED, 1)?;
            if w.u(io + b::COUNT) == u32::MAX as usize {
                w.reserved(io + b::TRANSFORMS, 2)?;
            } else {
                instance_count = w.u(io + b::COUNT);
                if instance_count > instance_limit() {
                    return Err("Too many batch instances".into());
                }
                if instance_count == 0 {
                    w.reserved(io + b::TRANSFORMS, 2)?;
                } else {
                    w.span(w.u(io + b::TRANSFORMS), instance_count * 16)?;
                    for k in 0..instance_count {
                        w.affine(w.u(io + b::TRANSFORMS) + k * 16)?;
                    }
                    if w.u(io + b::COLORS) != 0 {
                        w.span(w.u(io + b::COLORS), instance_count * 3)?;
                        w.finite(w.u(io + b::COLORS), instance_count * 3)?;
                    }
                }
            }
        }
        expanded_instances += instance_count;
        if expanded_instances > instance_limit() {
            return Err(format!("Expanded scene requires {expanded_instances} instances; memory/24-bit instance limit is {}", instance_limit()).into());
        }
        if w.u(o + m::FLAGS) & !1 != 0 {
            return Err("Unknown mesh flags".into());
        }
        w.affine(o + m::TRANSFORM)?;
    }
    let mut displacement = Vec::new();
    for i in 0..w.u(h::MATERIAL_COUNT) {
        let mut disp = (u32::MAX as usize, 0.1f32, 0usize, 1f32, 0.01f32, 0f32);
        let o = w.u(h::MATERIAL_OFFSET) + i * mat::WORDS;
        w.finite(o + mat::BASE_COLOR, mat::THIN_WALLED - mat::BASE_COLOR)?;
        if [
            mat::ROUGHNESS,
            mat::METALNESS,
            mat::TRANSMISSION,
            mat::COAT_WEIGHT,
            mat::COAT_ROUGHNESS,
            mat::OPACITY,
        ]
        .iter()
        .any(|&k| !(0.0..=1.0).contains(&w.f(o + k)))
            || w.f(o + mat::IOR) < 1.0
            || w.u(o + mat::THIN_WALLED) > 1
            || [
                mat::BASE_COLOR,
                mat::BASE_COLOR + 1,
                mat::BASE_COLOR + 2,
                mat::EMISSION_COLOR,
                mat::EMISSION_COLOR + 1,
                mat::EMISSION_COLOR + 2,
                mat::EMISSION_LUMINANCE,
            ]
            .iter()
            .any(|&k| w.f(o + k) < 0.0)
        {
            return Err("Invalid material values".into());
        }
        for k in mat::MAP..mat::EXTENSION_COUNT {
            if w.u(o + k) != 0xffffffff && w.u(o + k) >= w.u(h::TEXTURE_COUNT) {
                return Err("Material texture reference is out of range".into());
            }
        }

        if version >= 8 {
            material_graph::validate(&w, w.u(o + mat::GRAPH), w.u(h::TEXTURE_COUNT))?;
        } else {
            w.reserved(o + mat::GRAPH, 1)?;
        }
        w.reserved(o + mat::RESERVED, 2)?;
        let count = w.u(o + mat::EXTENSION_COUNT);
        let offset = w.u(o + mat::EXTENSION_OFFSET);
        if count >= material_properties::MATERIAL_PROPERTIES.len() || count == 0 && offset != 0 {
            return Err("Invalid material extension count/offset".into());
        }
        if count != 0 {
            w.span(offset, count * ext::WORDS)?;
        }
        let mut seen = vec![false; material_properties::MATERIAL_PROPERTIES.len()];
        for i in 0..count {
            let entry = offset + i * ext::WORDS;
            let id = w.u(entry + ext::ID);
            let &(kind, variants) = material_properties::MATERIAL_PROPERTIES
                .get(id)
                .ok_or("Unknown material property ID")?;
            if kind == 6 || seen[id] {
                return Err("Unsupported or duplicate material property".into());
            }
            seen[id] = true;
            match id {
                57 => disp.2 = w.u(entry + ext::X),
                58 => disp.3 = w.f(entry + ext::X),
                59 => disp.0 = w.u(entry + ext::X),
                60 => disp.1 = w.f(entry + ext::X),
                61 => disp.4 = w.f(entry + ext::X),
                76 => disp.5 = w.f(entry + ext::X),
                _ => {}
            }
            let components = if kind == 1 {
                3
            } else if kind == 2 {
                2
            } else {
                1
            };
            w.reserved(entry + ext::X + components, 3 - components)?;
            if kind <= 2 {
                w.finite(entry + ext::X, components)?;
            } else if kind == 3 && w.u(entry + ext::X) > 1
                || kind == 4 && w.u(entry + ext::X) >= variants as usize
            {
                return Err("Invalid material boolean/enum".into());
            } else if kind == 5
                && w.u(entry + ext::X) != u32::MAX as usize
                && w.u(entry + ext::X) >= w.u(h::TEXTURE_COUNT)
            {
                return Err("Material extension texture reference is out of range".into());
            }
        }

        if disp.4 <= 0.0 {
            return Err("Displacement step size must be positive".into());
        }
        displacement.push(disp);
    }
    // Bound projective copies and numeric coordinate loops before entering AOT.
    for i in 0..w.u(h::MESH_COUNT) {
        let mesh = w.u(h::MESH_OFFSET) + i * m::WORDS;
        let material = if w.u(mesh + m::MATERIAL_COUNT) > 0 {
            w.u(w.u(mesh + m::MATERIAL_TABLE))
        } else {
            w.u(mesh + m::MATERIAL)
        };
        let (texture, scale, projection, uv_scale, _, bias) = displacement[material];
        if texture == u32::MAX as usize || (scale.abs() <= 1e-6 && bias == 0.) {
            continue;
        }
        if uv_scale.abs() > 1_000_000.0 {
            return Err("Displacement projection scale exceeds the preparation limit".into());
        }
        let geo = w.u(h::GEOMETRY_OFFSET) + w.u(mesh + m::GEOMETRY) * g::WORDS;
        let tex = w.u(h::TEXTURE_OFFSET) + texture * texture_words;
        let width = w.u(tex + t::WIDTH);
        if width == 0 || !width.is_power_of_two() || width != w.u(tex + t::HEIGHT) {
            return Err("Displacement requires a square power-of-two texture".into());
        }
        if projection == 0 && w.u(geo + g::UV) == 0 {
            return Err("UV displacement requires UV coordinates".into());
        }
        for (offset, count) in [
            (w.u(geo + g::POSITION), w.u(geo + g::VERTEX_COUNT) * 3),
            (w.u(geo + g::UV), w.u(geo + g::VERTEX_COUNT) * 2),
        ] {
            if offset != 0
                && (0..count)
                    .any(|k| (w.f(offset + k) as f64 * uv_scale as f64).abs() > 1_000_000.0)
            {
                return Err("Displacement coordinates exceed the preparation limit".into());
            }
        }
        if projection != 0 {
            geometry_words += geometry_costs[w.u(mesh + m::GEOMETRY)];
            if geometry_words > crate::memory_budget::bytes() / 4 {
                return Err("Displaced geometry expansion exceeds probe budget".into());
            }
        }
    }
    let mut pixels = 0u64;
    let mut image_spans = std::collections::HashSet::new();
    for i in 0..w.u(h::TEXTURE_COUNT) {
        let o = w.u(h::TEXTURE_OFFSET) + i * texture_words;
        let width = w.u(o + t::WIDTH);
        let height = w.u(o + t::HEIGHT);
        if width == 0
            || height == 0
            || width > 16384
            || height > 16384
            || w.u(o + t::STORAGE) > 1
            || w.u(o + t::FLIP_Y) > 1
            || w.u(o + t::UV_CHANNEL) > 1
            || w.u(o + t::WRAP_S) > 2
            || w.u(o + t::WRAP_T) > 2
            || version >= 7 && w.u(o + t::UDIM) > 1
            || version >= 7 && w.u(o + t::UDIM) == 1 && (width % 10 != 0 || height % 10 != 0)
        {
            return Err("Invalid raw texture descriptor".into());
        }
        if image_spans.insert((
            w.u(o + t::PIXELS),
            width,
            height,
            w.u(o + t::STORAGE),
            w.u(o + t::FLIP_Y),
        )) {
            pixels += width as u64 * height as u64;
        }
        if pixels > crate::texture_budget::texels() + 4_194_304 {
            return Err(
                "Raw textures exceed the configured material plus environment input budget".into(),
            );
        }
        let count = width * height * if w.u(o + t::STORAGE) == 0 { 1 } else { 4 };
        w.span(w.u(o + t::PIXELS), count)?;
        let scan = unchanged.get(w.u(h::GEOMETRY_COUNT) + i) != Some(&1);
        if scan && w.u(o + t::STORAGE) == 1 {
            w.finite(w.u(o + t::PIXELS), count)?;
        }
        w.finite(o + t::UV_SCALE, 4)?;
    }
    for i in 0..w.u(h::LIGHT_COUNT) {
        let stride = if version >= 6 { l::WORDS } else { 28 };
        let o = w.u(h::LIGHT_OFFSET) + i * stride;
        validate_light(&w, o, version)?;

        w.reserved(o + l::RESERVED, 1)?;
        let reference = w.u(o + l::TEXTURE);
        if reference > w.u(h::TEXTURE_COUNT) || reference != 0 && w.u(o + l::TYPE) != 0 {
            return Err("Rectangular light texture reference/type is invalid".into());
        }
        let (offset, length) = (w.u(o + l::IES_OFFSET), w.u(o + l::IES_BYTES));
        if length == 0 {
            if offset != 0 {
                return Err("Empty IES source has an offset".into());
            }
        } else {
            if w.u(o + l::TYPE) != 3 || length > 16384 {
                return Err("IES source requires a spot light and at most 16 KiB".into());
            }
            w.span(offset, length.div_ceil(4))?;
            std::str::from_utf8(&bytes[offset * 4..offset * 4 + length])?;
        }
    }
    let o = w.u(h::CAMERA_OFFSET);
    w.span(o, cam::WORDS)?;
    validate_camera(&w, o)
}
fn validate_light(w: &Words<'_>, o: usize, version: usize) -> Result<()> {
    let kind = w.u(o + l::TYPE);
    if kind > if version >= 6 { 5 } else { 3 } {
        return Err("Unsupported analytic light type".into());
    }
    w.finite(o + l::COLOR, 7)?;
    if (1..=5).any(|k| w.f(o + k) < 0.0) {
        return Err("Negative light color/intensity/size".into());
    }
    if w.u(o + l::TYPE) == 0
        && (w.f(o + l::SIZE) <= 0.0
            || w.f(o + l::HEIGHT_OR_INNER) <= 0.0
            || !(0.0..=1.0).contains(&w.f(o + l::SPREAD_OR_OUTER)))
    {
        return Err("Invalid rectangular light".into());
    }
    if w.u(o + l::TYPE) == 3
        && (w.f(o + l::HEIGHT_OR_INNER) < 0.0
            || w.f(o + l::HEIGHT_OR_INNER) > w.f(o + l::SPREAD_OR_OUTER)
            || w.f(o + l::SPREAD_OR_OUTER) <= 0.0
            || w.f(o + l::SPREAD_OR_OUTER) >= 90.0)
    {
        return Err("Invalid spot light angles".into());
    }
    if kind >= 4 {
        let radius = w.f(o + l::RADIUS);
        let length = w.f(o + l::LENGTH);
        if !radius.is_finite()
            || radius <= 0.0
            || kind == 5 && (!length.is_finite() || length <= 0.0)
            || w.u(o + l::NORMALIZE) > 1
            || w.u(o + l::TREAT_AS_LINE) > 1
        {
            return Err("Invalid disk/cylinder light dimensions or flags".into());
        }
    } else if version >= 6
        && (w.f(o + l::RADIUS) != 0.0
            || w.f(o + l::LENGTH) != 0.0
            || w.u(o + l::NORMALIZE) != 0
            || w.u(o + l::TREAT_AS_LINE) != 0)
    {
        return Err("Unused analytic light extension fields must be zero".into());
    }
    w.affine(o + l::TRANSFORM)
}
fn validate_camera(w: &Words<'_>, o: usize) -> Result<()> {
    w.finite(o + cam::FOV, 12)?;
    if w.u(o + cam::PROJECTION) > 1
        || w.f(o + cam::NEAR) <= 0.0
        || w.f(o + cam::FAR) <= w.f(o + cam::NEAR)
        || w.f(o + cam::ZOOM) <= 0.0
        || w.f(o + cam::F_STOP) < 0.0
        || w.f(o + cam::FOCUS_DISTANCE) <= 0.0
        || w.f(o + cam::SENSOR_HEIGHT) <= 0.0
        || w.f(o + cam::METERS_PER_UNIT) <= 0.0
    {
        return Err("Invalid camera lens".into());
    }
    if w.u(o + cam::PROJECTION) == 0 && !(w.f(o + cam::FOV) > 0.0 && w.f(o + cam::FOV) < 180.0)
        || w.u(o + cam::PROJECTION) == 1
            && (w.f(o + cam::LEFT) >= w.f(o + cam::RIGHT)
                || w.f(o + cam::BOTTOM) >= w.f(o + cam::TOP))
    {
        return Err("Invalid camera projection".into());
    }
    w.reserved(o + cam::RESERVED, 3)?;
    w.affine(o + cam::TRANSFORM)?;
    Ok(())
}
pub(super) fn prepare_camera(bytes: &[u8], width: u32, height: u32) -> Result<Vec<u8>> {
    let bytes = bytes.to_vec();
    let width = width;
    let height = height;
    runtime::call(move || prepare_camera_inner(&bytes, width, height))
}
fn prepare_camera_inner(bytes: &[u8], width: u32, height: u32) -> Result<Vec<u8>> {
    if bytes.len() != cam::WORDS * WORD_BYTES {
        return Err("Camera descriptor must contain exactly 128 bytes".into());
    }
    validate_camera(&Words(bytes), 0)?;
    let mut pointer = std::ptr::null();
    let mut size = 0;
    let packed = unsafe {
        mt_core_scene_camera(
            bytes.as_ptr(),
            bytes.len(),
            width,
            height,
            &mut pointer,
            &mut size,
        );
        let result = copy_core_result(pointer, size, 144);
        mt_core_reset();
        mt_core_collect();
        result?
    };
    if !packed
        .chunks_exact(4)
        .all(|b| f32::from_le_bytes(b.try_into().unwrap()).is_finite())
    {
        return Err("Camera produces non-finite GPU parameters".into());
    }
    Ok(packed)
}
// RAII lifetime matches the committed native scene, including failed candidates.
// Every AOT arena reset/collection leaves these explicitly rooted TS objects alive.
#[derive(Clone)]
pub(super) struct PreparedState(Arc<PreparedData>);
impl std::ops::Deref for PreparedState {
    type Target = PreparedData;
    fn deref(&self) -> &PreparedData {
        &self.0
    }
}
pub(super) struct PreparedData {
    token: u32,
    pub(super) settings: settings::RenderSettings,
    pub(super) texture_limits: [u32; 2],
    independent_texture_count: usize,
    indexed: bool,
    material_count: usize,
    light_count: std::sync::atomic::AtomicUsize,
    authoritative_shader: Vec<u8>,
    authoritative_indices: std::sync::Mutex<Vec<u8>>,
    authoritative_bounds: std::sync::Mutex<Vec<u8>>,
    /// Whether the TS sync state mirrors the committed descriptor.
    synced: std::sync::atomic::AtomicBool,
}
impl Drop for PreparedData {
    fn drop(&mut self) {
        let token = self.token;
        runtime::enqueue(move || {
            let mut pointer = std::ptr::null();
            let mut size = 0;
            unsafe {
                init_core();
                mt_core_scene_release(token, &mut pointer, &mut size);
                mt_core_reset();
                mt_core_collect();
            }
        });
    }
}
/// Target-owned uniforms; `shader` is a pattern/bevel-sample variant of the scene shader.
pub(super) struct TargetPacket {
    pub camera: Vec<u8>,
    pub trace: Vec<u8>,
    /// Prepared before GPU publication so it never waits for AOT under REGISTRY.
    pub frames: Vec<[u8; 16]>,
    pub shader: Option<String>,
    pub caustics: Option<crate::caustics::Packet>,
    pub capture_reflections: bool,
}
// Buffer records have zero dimensions; texture records carry their exact extent.
#[derive(Clone)]
pub(super) struct LightingUpdates {
    resources: Vec<(usize, u64, u32, u32, Vec<u8>)>,
    pub native_layout: Option<hardware::NativeLayout>,
    pub hardware_writes: Vec<(usize, u64, Vec<u8>)>,
    pub changed_blases: Option<Vec<usize>>,
}
impl std::ops::Deref for LightingUpdates {
    type Target = [(usize, u64, u32, u32, Vec<u8>)];
    fn deref(&self) -> &Self::Target {
        &self.resources
    }
}
impl<'a> IntoIterator for &'a LightingUpdates {
    type Item = &'a (usize, u64, u32, u32, Vec<u8>);
    type IntoIter = std::slice::Iter<'a, (usize, u64, u32, u32, Vec<u8>)>;
    fn into_iter(self) -> Self::IntoIter {
        self.resources.iter()
    }
}
/// Change packet from the descriptor sync; see native/src/scene-sync.ts.
pub(super) struct SceneSync {
    pub meshes: u32,
    pub lights: bool,
    pub background: bool,
    pub camera: bool,
    pub resolution: bool,
    pub quality: bool,
    pub visibility: Vec<usize>,
    pub transforms: Vec<usize>,
    pub colors: Vec<usize>,
    pub geometries: Vec<usize>,
    pub materials: Vec<usize>,
}
impl SceneSync {
    fn parse(packet: &[u8]) -> Result<Self> {
        let w = Words(packet);
        if packet.len() < 44 || packet.len() % 4 != 0 || w.u(0) != 1 || w.u(1) > 2 {
            return Err("Invalid native scene sync packet".into());
        }
        let mut at = 7;
        let list = |at: &mut usize| -> Result<Vec<usize>> {
            let count = if *at < w.len() { w.u(*at) } else { usize::MAX };
            if count > w.len() - *at - 1 {
                return Err("Invalid native scene sync list".into());
            }
            let items = (0..count).map(|i| w.u(*at + 1 + i)).collect();
            *at += 1 + count;
            Ok(items)
        };
        let transforms = list(&mut at)?;
        let colors = list(&mut at)?;
        let geometries = list(&mut at)?;
        let materials = list(&mut at)?;
        let visibility = list(&mut at)?;
        Ok(Self {
            meshes: w.u(1) as u32,
            lights: w.u(2) != 0,
            background: w.u(3) != 0,
            camera: w.u(4) != 0,
            resolution: w.u(5) != 0,
            quality: w.u(6) != 0,
            visibility,
            transforms,
            colors,
            geometries,
            materials,
        })
    }
}
impl PreparedState {
    /// Diffs `next` against the synced descriptor; the first call syncs `previous`.
    /// `unchanged` (see `commit_plan::unchanged_records`) lets the sync skip
    /// comparing records the host found identical to `previous`.
    pub(super) fn sync(
        &self,
        previous: Arc<Vec<u8>>,
        next: Arc<Vec<u8>>,
        unchanged: Vec<u8>,
    ) -> Result<SceneSync> {
        let state = self.clone();
        runtime::call(move || {
            struct SyncProfile;
            impl Drop for SyncProfile {
                fn drop(&mut self) {
                    let _ = preparation_profile(0);
                }
            }
            let _profile = if crate::profiling::enabled() {
                preparation_profile(1)?;
                Some(SyncProfile)
            } else {
                None
            };
            if !state.synced.load(std::sync::atomic::Ordering::Acquire) {
                state.sync_step(&previous)?;
                state.accept_sync_inner()?;
                state
                    .synced
                    .store(true, std::sync::atomic::Ordering::Release);
            }
            if !unchanged.is_empty() {
                let mut pointer = std::ptr::null();
                let mut size = 0;
                unsafe {
                    mt_core_scene_sync_hints(
                        unchanged.as_ptr(),
                        unchanged.len(),
                        state.token,
                        &mut pointer,
                        &mut size,
                    );
                }
                let packet = unsafe {
                    let result = copy_core_result(pointer, size, 16);
                    mt_core_collect();
                    result?
                };
                if packet[..4] != 1u32.to_le_bytes() {
                    return Err("Native sync hints rejected".into());
                }
            }
            SceneSync::parse(&state.sync_step(&next)?)
        })
    }
    fn sync_step(&self, bytes: &[u8]) -> Result<Vec<u8>> {
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_scene_sync(
                bytes.as_ptr(),
                bytes.len(),
                self.token,
                &mut pointer,
                &mut size,
            );
        }
        if pointer.is_null() || size < 16 || size > MAX_PREPARED_BYTES {
            return Err("Invalid AOT scene sync result".into());
        }
        let packet = unsafe {
            let result = copy_core_result(pointer, size, size);
            mt_core_collect();
            result?
        };
        exception_packet(&packet)?;
        Ok(packet)
    }
    /// Drops the sync state after an abandoned incremental commit; the next sync rebuilds it.
    pub(super) fn reset_sync(&self) -> Result<()> {
        let state = self.clone();
        runtime::call(move || {
            let mut pointer = std::ptr::null();
            let mut size = 0;
            unsafe {
                mt_core_scene_release_sync(state.token, &mut pointer, &mut size);
                let result = copy_core_result(pointer, size, 16);
                mt_core_collect();
                result?;
            }
            state
                .synced
                .store(false, std::sync::atomic::Ordering::Release);
            Ok(())
        })
    }
    /// Accepts the last sync once its changes have been applied.
    pub(super) fn accept_sync(&self) -> Result<()> {
        let state = self.clone();
        runtime::call(move || state.accept_sync_inner())
    }
    fn accept_sync_inner(&self) -> Result<()> {
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_scene_accept_sync(self.token, &mut pointer, &mut size);
        }
        let packet = unsafe {
            let result = copy_core_result(pointer, size, 16);
            mt_core_collect();
            result?
        };
        if packet[..4] != 1u32.to_le_bytes() {
            return Err("Native scene sync acceptance failed".into());
        }
        Ok(())
    }
    fn native_update(
        &self,
        begin: NativeStep,
        finish: NativeStep,
        bytes: &[u8],
        ids: &[usize],
    ) -> Result<LightingUpdates> {
        struct Profile;
        impl Drop for Profile {
            fn drop(&mut self) {
                let _ = preparation_profile(0);
            }
        }
        let _profile = if crate::profiling::enabled() {
            preparation_profile(1)?;
            Some(Profile)
        } else {
            None
        };
        let started = std::time::Instant::now();
        let mut requests = native_step(begin, bytes, self.token)?;
        let mut geometry_jobs = !self.indexed && Words(bytes).u(0) == 5;
        if crate::profiling::enabled() {
            native_log!(
                "{}",
                json!({"nativeUpdatePhase": {"backend": if self.indexed {"HWRT"} else {"Software"}, "stage": "begin", "ms": started.elapsed().as_secs_f64()*1000.}})
            );
        }
        for phase in 0..4 {
            let version = Words(&requests).u(ph::VERSION);
            if version == crate::layout::version::RESOURCE_WRITES || version == 2 {
                return lighting_packet(&requests, ids);
            }
            let started = std::time::Instant::now();
            let instances = !geometry_jobs;
            let tlas = if self.indexed {
                requests.clone()
            } else {
                geometry_jobs = false;
                tinybvh::jobs(&requests, instances)?
            };
            let built = started.elapsed();
            let mut pointer = std::ptr::null();
            let mut size = 0;
            unsafe {
                finish(
                    tlas.as_ptr(),
                    tlas.len(),
                    self.token,
                    &mut pointer,
                    &mut size,
                );
            }
            requests = unsafe {
                let result = copy_core_result(pointer, size, size);
                mt_core_collect();
                result?
            };
            if crate::profiling::enabled() {
                native_log!(
                    "{}",
                    json!({"nativeUpdatePhase": {"backend": if self.indexed {"HWRT"} else {"Software"}, "phase": phase, "stage": if instances {"TLAS"} else {"BLAS"}, "buildMs": built.as_secs_f64()*1000., "finishMs": (started.elapsed()-built).as_secs_f64()*1000.}})
                );
            }
        }
        Err("Native retained update exceeded preparation phases".into())
    }

    pub(super) fn geometry(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        let state = self.clone();
        let bytes = bytes.to_vec();
        runtime::call(move || state.geometry_inner(&bytes))
    }
    fn geometry_inner(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        if bytes.len() < 16 || bytes.len() > MAX_BYTES || bytes.len() % 4 != 0 {
            return Err("Invalid geometry update length".into());
        }
        let w = Words(bytes);
        let flags = w.u(3);
        let count = w.u(2);
        if w.u(0) != 1 || flags > 3 || count == 0 || count > 4_194_304 {
            return Err("Invalid geometry version/flags/vertex count".into());
        }
        if w.len()
            != 4 + count * (3 + usize::from(flags & 1 != 0) * 3 + usize::from(flags & 2 != 0) * 4)
        {
            return Err("Geometry attribute length mismatch".into());
        }
        w.finite(4, w.len() - 4)?;
        self.native_update(
            mt_core_native_geometry_begin,
            mt_core_native_geometry_finish,
            bytes,
            &[1, 2, 3, 7, 8, 24, 31, 38, 53],
        )
    }
    pub(super) fn accept_geometry(&self, updates: &LightingUpdates) -> Result<()> {
        let state = self.clone();
        let updates = updates.clone();
        runtime::call(move || state.accept_geometry_inner(&updates))
    }
    fn accept_geometry_inner(&self, updates: &LightingUpdates) -> Result<()> {
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_scene_accept_geometry(self.token, &mut pointer, &mut size);
        }
        let packet = unsafe {
            let result = copy_core_result(pointer, size, 16);
            mt_core_collect();
            result?
        };
        if packet[..4] != 1u32.to_le_bytes() {
            return Err("Native geometry acceptance failed".into());
        }
        for (id, destination, data) in &updates.hardware_writes {
            let mut target = match *id {
                35 => self
                    .authoritative_indices
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()),
                38 => self
                    .authoritative_bounds
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()),
                _ => continue,
            };
            let start = *destination as usize;
            let end = start
                .checked_add(data.len())
                .ok_or("Accepted HWRT metadata overflow")?;
            if end > target.len() {
                target.resize(end, 0);
            }
            target[start..end].copy_from_slice(data);
        }
        Ok(())
    }
    pub(super) fn hardware_geometry(
        &self,
        updates: &LightingUpdates,
    ) -> Result<(hardware::Capture, Assets)> {
        let mut assets: HashMap<_, _> = updates
            .iter()
            .map(|(id, _, _, _, data)| (AssetId::Packet(*id), data.clone()))
            .collect();
        assets.insert(AssetId::Packet(33), self.authoritative_shader.clone());
        let layout = updates
            .native_layout
            .as_ref()
            .ok_or("Missing geometry HWRT metadata")?;
        if layout.indexed && updates.changed_blases.is_some() {
            let instances = assets
                .get(&AssetId::Packet(2))
                .ok_or("Missing updated indexed instances")?;
            return Ok((hardware::indexed_capture(layout, instances)?, assets));
        }
        let mut indices = self
            .authoritative_indices
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for (id, destination, data) in &updates.hardware_writes {
            if *id == 35 {
                let start = *destination as usize;
                let end = start
                    .checked_add(data.len())
                    .ok_or("HWRT index offset overflow")?;
                if end > indices.len() {
                    indices.resize(end, 0);
                }
                indices[start..end].copy_from_slice(data);
            }
        }
        assets.insert(AssetId::Packet(35), indices);
        assets.insert(
            AssetId::Packet(38),
            self.authoritative_bounds
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
        );
        let vertex_end = layout
            .hardware_geometries
            .iter()
            .map(|g| {
                (g.vertex_offset as usize + g.vertex_count as usize) * layout.attribute_stride_bytes
            })
            .max()
            .unwrap_or(0);
        let mut attributes = vec![0; vertex_end];
        for (id, destination, data) in &updates.hardware_writes {
            if *id == 3 {
                let start = *destination as usize;
                let end = start
                    .checked_add(data.len())
                    .ok_or("HWRT attribute offset overflow")?;
                if end > attributes.len() {
                    return Err("HWRT attribute append exceeds layout".into());
                }
                attributes[start..end].copy_from_slice(data);
            }
        }
        assets.insert(AssetId::Packet(3), attributes);
        let capture = hardware::capture_from_resources(&mut assets, layout)?;
        Ok((capture, assets))
    }
    pub(super) fn transform(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        let state = self.clone();
        let bytes = bytes.to_vec();
        runtime::call(move || state.transform_inner(&bytes))
    }
    /// Version 1 carries one matrix in 80 bytes; version 2 is `[2, count, 0, 0]`
    /// followed by `count` 80-byte `[mesh, local + 1, 0, 0, matrix]` records.
    fn transform_inner(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        let w = Words(bytes);
        if bytes.len() < 16 || bytes.len() % 4 != 0 {
            return Err("Transform descriptor must contain 80 bytes per matrix".into());
        }
        match w.u(0) {
            1 => {
                if bytes.len() != 80 || w.u(3) != 0 {
                    return Err("Invalid transform length/reserved fields".into());
                }
                w.affine(4)?;
            }
            2 => {
                let count = w.u(1);
                if count == 0 || w.u(2) != 0 || w.u(3) != 0 || bytes.len() != 16 + count * 80 {
                    return Err("Invalid transform batch length/reserved fields".into());
                }
                for r in 0..count {
                    let at = 4 + r * 20;
                    if w.u(at + 2) != 0 || w.u(at + 3) != 0 {
                        return Err("Invalid transform batch reserved fields".into());
                    }
                    w.affine(at + 4)?;
                }
            }
            3 => {
                let count = w.u(1);
                if count == 0 || w.u(2) != 0 || w.u(3) != 0 || bytes.len() != 16 + count * 8 {
                    return Err("Invalid visibility update".into());
                }
                for i in 0..count {
                    if w.u(5 + i * 2) > 1 {
                        return Err("Unknown mesh flags".into());
                    }
                }
            }
            4 => {
                if w.u(1) != 0 || w.u(2) != 0 || w.u(3) != 0 || bytes.len() < 16 + h::WORDS * 4 {
                    return Err("Invalid membership update".into());
                }
            }
            5 => {
                if w.u(1) != 0 || w.u(2) != 0 || w.u(3) != 0 || bytes.len() < 16 + h::WORDS * 4 {
                    return Err("Invalid geometry append update".into());
                }
            }
            _ => return Err("Invalid transform version".into()),
        }
        self.native_update(
            mt_core_native_transform_begin,
            mt_core_native_transform_finish,
            bytes,
            &[1, 2, 3, 7, 8, 24, 31, 35, 38, 53],
        )
    }
    pub(super) fn accept_transform(&self) -> Result<()> {
        let state = self.clone();
        runtime::call(move || state.accept_transform_inner())
    }
    fn accept_transform_inner(&self) -> Result<()> {
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_scene_accept_transform(self.token, &mut pointer, &mut size);
        }
        let packet = unsafe {
            let result = copy_core_result(pointer, size, 16);
            mt_core_collect();
            result?
        };
        if packet[..4] != 1u32.to_le_bytes() {
            return Err("Native transform acceptance failed".into());
        }
        Ok(())
    }
    pub(super) fn environment(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        let state = self.clone();
        let bytes = bytes.to_vec();
        runtime::call(move || state.environment_inner(&bytes))
    }
    fn environment_inner(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        if bytes.len() < 48 || bytes.len() > MAX_BYTES || bytes.len() % 4 != 0 {
            return Err("Invalid environment descriptor length".into());
        }
        let w = Words(bytes);
        if ![1, 2, 3].contains(&w.u(0)) || w.u(3) > 1 || w.u(10) != 0 || w.u(11) != 0 {
            return Err("Invalid environment version/visibility/reserved fields".into());
        }
        let mut pixels = 0;
        for i in [1, 8] {
            let (width, height) = (w.u(i), w.u(i + 1));
            if (width == 0) != (height == 0)
                || width > 16382
                || height > 16382
                || width * height > 4_194_304
            {
                return Err("Environment dimensions exceed limits".into());
            }
            pixels += width * height;
        }
        let header = match w.u(0) {
            3 => 24,
            2 => 16,
            _ => 12,
        };
        if w.len() != header + pixels * 4 {
            return Err("Environment pixel length mismatch".into());
        }
        w.finite(4, 4)?;
        if header >= 16 {
            w.finite(12, 4)?;
            if w.f(12) < 0. || w.f(14) < 0. {
                return Err("Environment intensity must be nonnegative".into());
            }
        }
        if header == 24 {
            w.finite(16, 5)?;
            w.reserved(21, 3)?;
            if w.f(16) < 0. || w.f(16) > 0. && w.f(17) <= w.f(16) {
                return Err("Invalid grounded background dimensions".into());
            }
        }
        w.finite(header, pixels * 4)?;
        if (header..w.len()).any(|i| w.f(i) < 0.) {
            return Err("Environment pixels must be nonnegative".into());
        }
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_scene_environment(
                bytes.as_ptr(),
                bytes.len(),
                self.token,
                &mut pointer,
                &mut size,
            );
        }
        lighting_result(pointer, size, &[7, 8, 21, 22, 23, 24])
    }
    pub(super) fn light(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        let state = self.clone();
        let bytes = bytes.to_vec();
        runtime::call(move || state.light_inner(&bytes))
    }
    fn light_inner(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        if bytes.len() != (4 + l::WORDS) * WORD_BYTES {
            return Err("Light descriptor must contain exactly 144 bytes".into());
        }
        let w = Words(bytes);
        if w.u(0) != 1 || w.u(1) >= self.light_count.load(std::sync::atomic::Ordering::Acquire) {
            return Err("Invalid light descriptor version/index".into());
        }
        w.reserved(2, 2)?;
        w.reserved(12, 4)?;
        validate_light(&w, 4, 6)?;
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_scene_light(
                bytes.as_ptr(),
                bytes.len(),
                self.token,
                &mut pointer,
                &mut size,
            );
        }
        lighting_result(pointer, size, &[7, 8, 24])
    }
    /// Replaces the analytic light list from a validated full descriptor.
    pub(super) fn light_list(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        let state = self.clone();
        let bytes = bytes.to_vec();
        runtime::call(move || {
            let mut pointer = std::ptr::null();
            let mut size = 0;
            unsafe {
                mt_core_scene_light_list(
                    bytes.as_ptr(),
                    bytes.len(),
                    state.token,
                    &mut pointer,
                    &mut size,
                );
            }
            lighting_result(pointer, size, &[7, 8, 24])
        })
    }
    /// Instance color update for one batch: `[1, mesh, count, 0]` then RGB per instance.
    pub(super) fn instance_colors(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        let state = self.clone();
        let bytes = bytes.to_vec();
        runtime::call(move || {
            let w = Words(&bytes);
            if bytes.len() < 16
                || bytes.len() % 4 != 0
                || w.u(0) != 1
                || w.u(3) != 0
                || w.len() != 4 + w.u(2) * 3
            {
                return Err("Invalid instance color update".into());
            }
            w.finite(4, w.len() - 4)?;
            let mut pointer = std::ptr::null();
            let mut size = 0;
            unsafe {
                mt_core_scene_instance_colors(
                    bytes.as_ptr(),
                    bytes.len(),
                    state.token,
                    &mut pointer,
                    &mut size,
                );
            }
            lighting_result(pointer, size, &[1, 2, 7, 8, 24])
        })
    }
    /// Repacks the material table and atlas from the full descriptor's textures.
    pub(super) fn atlas(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        let state = self.clone();
        let bytes = bytes.to_vec();
        runtime::call(move || {
            let mut pointer = std::ptr::null();
            let mut size = 0;
            unsafe {
                mt_core_scene_atlas(
                    bytes.as_ptr(),
                    bytes.len(),
                    state.token,
                    &mut pointer,
                    &mut size,
                );
            }
            let mut ids = vec![4, 5, 7, 8, 20, 24];
            let count = state.independent_texture_count;
            ids.extend(
                crate::layout::resource::MATERIAL_TEXTURE_BASE
                    ..crate::layout::resource::MATERIAL_TEXTURE_BASE + count,
            );
            lighting_result(pointer, size, &ids)
        })
    }
    /// Records the committed analytic light count for single-light validation.
    pub(super) fn set_light_count(&self, count: usize) {
        self.light_count
            .store(count, std::sync::atomic::Ordering::Release);
    }
    /// Resolve a GPU hit against this retained preparation's source identities.
    pub(crate) fn surface_hit(&self, samples: [f32; 4]) -> Result<Option<[u32; 3]>> {
        let state = self.clone();
        let packet = runtime::call(move || {
            native_step(
                mt_core_scene_surface_hit,
                bytemuck::cast_slice(&samples),
                state.token,
            )
        })?;
        if packet.len() != 32 {
            return Err("Invalid surface identity result".into());
        }
        let words = Words(&packet);
        match words.u(1) {
            0 => Ok(None),
            1 => Ok(Some([
                words.u(2) as u32,
                words.u(3) as u32,
                words.u(4) as u32,
            ])),
            _ => Err("Invalid surface identity result".into()),
        }
    }
    /// Camera and trace uniforms of a render target on this scene, plus the
    /// production shader when the target's sampling pattern or bevel samples differ.
    pub(crate) fn aov_metadata(
        &self,
        camera: &[u8],
        size: [u32; 2],
        capture_positions: bool,
        window: Option<crate::api::RenderWindow>,
    ) -> Result<Vec<u32>> {
        let mut input: Vec<u8> = bytemuck::cast_slice(&size).to_vec();
        input.extend_from_slice(camera);
        if let Some(window) = window {
            input.extend_from_slice(bytemuck::cast_slice(&window.raster));
        }
        if capture_positions {
            input.extend_from_slice(&1u32.to_le_bytes());
        }
        let state = self.clone();
        let packet = runtime::call(move || native_step(mt_core_scene_aov, &input, state.token))?;
        if packet.len() < 80 || packet.len() % 4 != 0 {
            return Err("Invalid AOV metadata".into());
        }
        Ok(bytemuck::pod_collect_to_vec::<u8, u32>(&packet[16..]))
    }
    pub(super) fn target(
        &self,
        settings: &settings::RenderSettings,
        size: [u32; 2],
        quality: u32,
        alpha_blend_strategy: u32,
        hardware: bool,
        camera: &[u8],
        loss: &crate::device_loss::DeviceLossNotifier,
        frame_inputs: bool,
    ) -> Result<TargetPacket> {
        self.target_with_reflections(
            settings,
            size,
            quality,
            alpha_blend_strategy,
            hardware,
            camera,
            loss,
            frame_inputs,
            false,
            false,
            false,
            None,
        )
    }
    pub(super) fn target_with_reflections(
        &self,
        settings: &settings::RenderSettings,
        size: [u32; 2],
        quality: u32,
        alpha_blend_strategy: u32,
        hardware: bool,
        camera: &[u8],
        loss: &crate::device_loss::DeviceLossNotifier,
        frame_inputs: bool,
        capture_reflections: bool,
        center_material: bool,
        radiance_cache: bool,
        window: Option<crate::api::RenderWindow>,
    ) -> Result<TargetPacket> {
        if camera.len() != cam::WORDS * WORD_BYTES {
            return Err("Camera descriptor must contain exactly 128 bytes".into());
        }
        validate_camera(&Words(camera), 0)?;
        // The descriptor limits of a scene of this size.
        if !crate::image_limits::valid(size) || quality > 3 || alpha_blend_strategy > 1 {
            return Err(fail(
                Status::InvalidArgument,
                "Invalid render target size, quality or alpha strategy",
            ));
        }
        let mut variants = if frame_inputs { 31 } else { 15 };
        if radiance_cache {
            variants |= layout::radiance_cache::TARGET_VARIANT as u32;
        }
        let mut input = settings.wire(variants)?;
        let shader = if hardware {
            res::HWRT_SHADER
        } else {
            res::SOFTWARE_SHADER
        } as u32;
        input.extend_from_slice(bytemuck::cast_slice(&[
            size[0],
            size[1],
            quality,
            shader,
            1,
            alpha_blend_strategy,
            u32::from(capture_reflections),
            u32::from(center_material),
        ]));
        input.extend_from_slice(camera);
        if let Some(window) = window {
            input.extend_from_slice(bytemuck::cast_slice(&window.raster));
        }
        let state = self.clone();
        let packet = runtime::call_with_loss(loss, move || {
            native_step(mt_core_scene_target, &input, state.token)
        })?;
        if packet.len() < 16 {
            return Err("Invalid native render target header".into());
        }
        let w = Words(&packet);
        let (shader, camera, trace) = (w.u(1), w.u(2), w.u(3));
        let extended = w.u(0) == crate::layout::version::TARGET_PACKET;
        let header = if extended { 32 } else { 16 };
        if packet.len() < header {
            return Err("Invalid native render target header".into());
        }
        let extra = if extended {
            w.u(4) + w.u(5) + w.u(6) + w.u(7)
        } else {
            0
        };
        if camera != if window.is_some() { 160 } else { 144 }
            || trace != crate::layout::ray_uniform::BYTES
            || packet.len() != header + camera + trace + shader + extra
        {
            return Err("Invalid native render target packet".into());
        }
        let caustics = if extended {
            let base = header + camera + trace + shader;
            let meta = w.u(4);
            let distribution = w.u(5);
            let lighting = w.u(6);
            let uniform = w.u(7);
            let metadata: crate::caustics::Metadata =
                serde_json::from_slice(&packet[base..base + meta])?;
            if ![1, 2, 4, 8].contains(&metadata.workgroup_size) {
                return Err("Invalid caustic workgroup size".into());
            }
            Some(crate::caustics::Packet {
                metadata,
                distribution: packet[base + meta..base + meta + distribution].to_vec(),
                lighting: packet[base + meta + distribution..base + meta + distribution + lighting]
                    .to_vec(),
                uniform: packet[base + meta + distribution + lighting
                    ..base + meta + distribution + lighting + uniform]
                    .to_vec(),
            })
        } else {
            None
        };
        let camera_bytes = packet[header..header + camera].to_vec();
        if !camera_bytes
            .chunks_exact(4)
            .all(|b| f32::from_le_bytes(b.try_into().unwrap()).is_finite())
        {
            return Err("Camera produces non-finite GPU parameters".into());
        }
        let trace_bytes = packet[header + camera..header + camera + trace].to_vec();
        let word = |at: usize| -> [u8; 4] { trace_bytes[at..at + 4].try_into().unwrap() };
        let seed = u32::from_le_bytes(word(layout::ray_uniform::SEQUENCE_SEED));
        let bounces = i32::from_le_bytes(word(layout::ray_uniform::BOUNCES)) as f32;
        let frames = runtime::frames_with_loss(loss, bounces, seed)?;
        Ok(TargetPacket {
            caustics,
            capture_reflections,
            camera: camera_bytes,
            trace: trace_bytes,
            frames,
            shader: (shader > 0)
                .then(|| {
                    String::from_utf8(
                        packet[header + camera + trace..header + camera + trace + shader].to_vec(),
                    )
                })
                .transpose()?,
        })
    }
    pub(super) fn accept_lighting(&self) -> Result<()> {
        let state = self.clone();
        runtime::call(move || state.accept_lighting_inner())
    }
    fn accept_lighting_inner(&self) -> Result<()> {
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_scene_accept_lighting(self.token, &mut pointer, &mut size);
        }
        let packet = unsafe {
            let result = copy_core_result(pointer, size, 16);
            mt_core_collect();
            result?
        };
        if packet[..4] != 1u32.to_le_bytes() {
            return Err("Native lighting acceptance failed".into());
        }
        Ok(())
    }
    pub(super) fn materials_compatible(&self, mut bytes: Vec<u8>) -> Result<bool> {
        // Version 3 checks shader requirements without changing prepared state.
        bytes[..4].copy_from_slice(&3u32.to_le_bytes());
        let state = self.clone();
        runtime::call(move || {
            let packet = native_step(mt_core_scene_material, &bytes, state.token)?;
            Ok(packet[..4] == 1u32.to_le_bytes())
        })
    }
    /// Sparse OpenPBR records from a validated descriptor, using resource writes.
    pub(super) fn materials(&self, bytes: &[u8]) -> Result<LightingUpdates> {
        let state = self.clone();
        let bytes = bytes.to_vec();
        runtime::call(move || {
            let mut pointer = std::ptr::null();
            let mut size = 0;
            unsafe {
                mt_core_scene_material(
                    bytes.as_ptr(),
                    bytes.len(),
                    state.token,
                    &mut pointer,
                    &mut size,
                );
            }
            lighting_result(pointer, size, &[4, 7, 8, 24, 31])
        })
    }
    #[cfg(test)]
    pub(super) fn material(&self, bytes: &[u8]) -> Result<Vec<u8>> {
        let state = self.clone();
        let bytes = bytes.to_vec();
        runtime::call(move || state.material_inner(&bytes))
    }
    #[cfg(test)]
    fn material_inner(&self, bytes: &[u8]) -> Result<Vec<u8>> {
        if bytes.len() != 48 {
            return Err("Material descriptor must contain exactly 48 bytes".into());
        }
        let w = Words(bytes);
        if w.u(0) != 1
            || w.u(1) >= self.material_count
            || w.u(2) != 0
            || w.u(3) != 0
            || w.u(11) != 0
        {
            return Err("Invalid material descriptor version/index/reserved fields".into());
        }
        w.finite(4, 7)?;
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_scene_material(
                bytes.as_ptr(),
                bytes.len(),
                self.token,
                &mut pointer,
                &mut size,
            );
        }
        if pointer.is_null() || size < 16 || size > 64 * 1024 * 1024 {
            return Err("Invalid AOT material command".into());
        }
        let packet = unsafe {
            let result = copy_core_result(pointer, size, size);
            mt_core_collect();
            result?
        };
        exception_packet(&packet)?;
        let w = Words(&packet);
        if w.u(0) == 2 {
            let reason = match w.u(1) {
                1 => "Native retained material state is unavailable",
                2 => "Invalid source material reference",
                3 => "Full scene commit required: unused material",
                4 => "Full scene commit required: unlit material affects emission",
                5 => "Full scene commit required: medium shader feature changed",
                _ => "Invalid AOT material rejection",
            };
            return Err(reason.into());
        }
        if w.u(0) != 1
            || w.u(1) != packet.len() - 16
            || w.u(2) != 0
            || w.u(3) != 0
            || packet.len() % 4 != 0
        {
            return Err("Invalid AOT material payload".into());
        }
        w.finite(4, w.len() - 4)?;
        Ok(packet[16..].to_vec())
    }
}
// Decode a caught TS exception without losing its operation code or message.
fn exception_packet(packet: &[u8]) -> Result<()> {
    use layout::error_packet as e;
    let header = e::WORDS * WORD_BYTES;
    if packet.len() < header {
        return Ok(());
    }
    let words = Words(packet);
    if words.u(e::STATUS) != e::REJECTED || words.u(e::TAG) != e::MAGIC {
        return Ok(());
    }
    let length = words.u(e::LENGTH);
    if length > packet.len() - header {
        return Err("Invalid native exception packet length".into());
    }
    let message = std::str::from_utf8(&packet[header..header + length])?;
    if message.starts_with("Full scene commit required:") {
        return Err(format!("{message} (native code {})", words.u(e::CODE)).into());
    }
    Err(format!("Native scene error {}: {message}", words.u(e::CODE)).into())
}

fn lighting_result(pointer: *const u8, size: usize, ids: &[usize]) -> Result<LightingUpdates> {
    if pointer.is_null() || size < 16 || size > MAX_PREPARED_BYTES || size % 4 != 0 {
        return Err("Invalid AOT scene write command".into());
    }
    let packet = unsafe {
        let result = copy_core_result(pointer, size, size);
        mt_core_collect();
        result?
    };
    lighting_packet(&packet, ids)
}
fn lighting_packet(packet: &[u8], ids: &[usize]) -> Result<LightingUpdates> {
    use crate::layout::write_entry as we;
    exception_packet(packet)?;
    let w = Words(packet);
    if w.u(ph::VERSION) == 2 {
        return Err(if w.u(ph::COUNT) == 2 {
            "Full scene commit required: resource shape or shader feature changed"
        } else {
            "Invalid or unavailable retained scene reference"
        }
        .into());
    }
    let count = w.u(ph::COUNT);
    let header_length = (ph::WORDS + count * we::WORDS) * WORD_BYTES;
    if w.u(ph::VERSION) != crate::layout::version::RESOURCE_WRITES || header_length > packet.len() {
        return Err("Invalid AOT scene write resources".into());
    }
    let mut updates = Vec::new();
    let mut native_layout = None;
    let mut hardware_writes = Vec::new();
    let mut changed_blases = None;
    for i in 0..count {
        let o = ph::WORDS + i * we::WORDS;
        let (id, length, offset, destination) = (
            w.u(o + we::ID),
            w.u(o + we::LENGTH),
            w.u(o + we::BYTE_OFFSET),
            w.u(o + we::DESTINATION),
        );
        let metadata = matches!(id, 31 | 35 | 38 | 53);
        // Texture destinations are array layers; the atlas is RGBA8 or RGBA16F.
        let texture = !metadata && id >= crate::layout::resource::ATLAS;
        let atlas = id == crate::layout::resource::ATLAS
            || id >= crate::layout::resource::MATERIAL_TEXTURE_BASE;
        let format = w.u(o + we::FORMAT);
        if !ids.contains(&id)
            || offset < header_length
            || offset % WORD_BYTES != 0
            || (!texture && destination % WORD_BYTES != 0)
            || (id != 31 && length % WORD_BYTES != 0)
            || offset > packet.len()
            || length > packet.len() - offset
            || w.u(o + we::KIND) != if metadata { 3 } else { usize::from(texture) }
            || if atlas {
                format != crate::layout::format::RGBA8_UNORM
                    && format != crate::layout::format::RGBA16_FLOAT
            } else {
                format
                    != if metadata {
                        0
                    } else if id == 22 {
                        4
                    } else if texture {
                        2
                    } else {
                        0
                    }
            }
        {
            return Err("Invalid AOT scene write span/format".into());
        }
        if id == 53 {
            if destination != 0 || changed_blases.is_some() || length == 0 {
                return Err("Invalid changed BLAS list".into());
            }
            changed_blases = Some(
                (offset / WORD_BYTES..(offset + length) / WORD_BYTES)
                    .map(|at| w.u(at))
                    .collect(),
            );
            continue;
        }
        if id == 38 {
            w.finite(offset / WORD_BYTES, length / WORD_BYTES)?;
            hardware_writes.push((
                id,
                destination as u64,
                packet[offset..offset + length].to_vec(),
            ));
            continue;
        }
        if id == 35 {
            hardware_writes.push((
                id,
                destination as u64,
                packet[offset..offset + length].to_vec(),
            ));
            continue;
        }
        if id == 31 {
            if destination != 0 {
                return Err("Invalid metadata destination".into());
            }
            native_layout = Some(serde_json::from_slice::<hardware::NativeLayout>(
                &packet[offset..offset + length],
            )?);
            continue;
        }
        if id >= 7 && !atlas {
            w.finite(offset / WORD_BYTES, length / WORD_BYTES)?;
        }
        if id == 2 {
            if destination % 160 != 0 || length % 160 != 0 {
                return Err("Invalid instance write alignment".into());
            }
            for at in (offset / WORD_BYTES..(offset + length) / WORD_BYTES).step_by(40) {
                w.finite(at + 3, 37)?;
            }
        }
        if id == 3 {
            hardware_writes.push((
                id,
                destination as u64,
                packet[offset..offset + length].to_vec(),
            ));
        }
        updates.push((
            id,
            destination as u64,
            w.u(o + we::WIDTH) as u32,
            w.u(o + we::HEIGHT) as u32,
            packet[offset..offset + length].to_vec(),
        ));
    }
    // Full replacements still validate the TLAS graph. Dirty refits preserve its
    // topology and are checked against committed resource bounds before upload.
    if let Some(layout) = &native_layout {
        if let Some((_, _, _, _, data)) =
            updates.iter().find(|record| record.0 == 1 && record.1 == 0)
        {
            let limit = layout.blas_offset * 16;
            if limit > data.len() {
                return Err("Invalid geometry BLAS offset".into());
            }
            let mut stack = if limit == 0 || layout.is_empty {
                vec![]
            } else {
                vec![0usize]
            };
            let mut visited = 0;
            let bvh = Words(data);
            while let Some(node) = stack.pop() {
                let at = node * 4;
                visited += 1;
                if at + 8 > limit / 4 || visited > limit / 32 {
                    return Err("Invalid geometry TLAS".into());
                }
                bvh.finite(at, 3)?;
                bvh.finite(at + 4, 3)?;
                let child = bvh.u(at + 3) as u32 as i32;
                if child >= 0 {
                    stack.push(node + 2);
                    stack.push(child as usize);
                }
            }
        }
    }
    Ok(LightingUpdates {
        resources: updates,
        native_layout,
        hardware_writes,
        changed_blases,
    })
}

#[cfg(test)]
pub(super) fn prepare_retained(
    bytes: &[u8],
    hardware: bool,
) -> Result<(Scene, Assets, PreparedState)> {
    prepare_retained_with_settings(
        bytes,
        hardware,
        u32::from(hardware),
        &settings::RenderSettings::default(),
    )
}
#[cfg(test)]
pub(super) fn prepare_retained_with_settings(
    bytes: &[u8],
    hardware: bool,
    backend: u32,
    settings: &settings::RenderSettings,
) -> Result<(Scene, Assets, PreparedState)> {
    prepare_retained_shared_with_settings(
        Arc::new(bytes.to_vec()),
        hardware,
        backend,
        settings,
        [16384, 0],
    )
}
#[cfg(test)]
pub(super) fn prepare_retained_shared_with_settings(
    bytes: Arc<Vec<u8>>,
    hardware: bool,
    backend: u32,
    settings: &settings::RenderSettings,
    texture_limits: [u32; 2],
) -> Result<(Scene, Assets, PreparedState)> {
    prepare_retained_shared_with_graph_fallback(
        bytes,
        hardware,
        backend,
        settings,
        texture_limits,
        None,
    )
}
pub(super) fn prepare_retained_shared_with_graph_fallback(
    bytes: Arc<Vec<u8>>,
    hardware: bool,
    backend: u32,
    settings: &settings::RenderSettings,
    texture_limits: [u32; 2],
    previous: Option<PreparedState>,
) -> Result<(Scene, Assets, PreparedState)> {
    let settings = *settings;
    runtime::call(move || {
        prepare_retained_with_settings_inner(
            &bytes,
            hardware,
            backend,
            &settings,
            texture_limits,
            previous.as_ref().map(|p| p.token),
        )
    })
}
fn prepare_retained_with_settings_inner(
    bytes: &[u8],
    hardware: bool,
    backend: u32,
    settings: &settings::RenderSettings,
    texture_limits: [u32; 2],
    previous: Option<u32>,
) -> Result<(Scene, Assets, PreparedState)> {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    let token = NEXT
        .fetch_update(
            std::sync::atomic::Ordering::Relaxed,
            std::sync::atomic::Ordering::Relaxed,
            |v| v.checked_add(1),
        )
        .map_err(|_| "Native preparation token space exhausted")?;
    let mut state = PreparedData {
        token,
        settings: *settings,
        texture_limits,
        independent_texture_count: 0,
        indexed: hardware,
        authoritative_shader: Vec::new(),
        authoritative_indices: std::sync::Mutex::new(Vec::new()),
        authoritative_bounds: std::sync::Mutex::new(Vec::new()),
        synced: std::sync::atomic::AtomicBool::new(false),
        light_count: std::sync::atomic::AtomicUsize::new(if bytes.len() >= 32 {
            Words(bytes).u(7)
        } else {
            0
        }),
        material_count: if bytes.len() >= 28 {
            Words(bytes).u(6)
        } else {
            0
        },
    };
    if let Some(previous) = previous {
        init_core();
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_graph_fallback(previous, token, &mut pointer, &mut size);
        }
        let _ = unsafe { copy_core_result(pointer, size, 16) }?;
    }
    let (scene, assets) = prepare_impl_with_kernels_inner(
        bytes,
        token,
        hardware,
        false,
        settings,
        if backend == 1 { 2 } else { 1 },
        true,
        texture_limits,
    )?;
    state.independent_texture_count = scene
        .textures
        .iter()
        .filter(|t| t.id >= res::MATERIAL_TEXTURE_BASE)
        .count();
    state.authoritative_shader = assets
        .get(&AssetId::Packet(33))
        .cloned()
        .unwrap_or_default();
    *state.authoritative_bounds.get_mut().unwrap() = assets
        .get(&AssetId::Packet(38))
        .cloned()
        .unwrap_or_default();
    *state.authoritative_indices.get_mut().unwrap() = assets
        .get(&AssetId::Packet(35))
        .ok_or("Missing explicit HWRT indices")?
        .clone();
    Ok((scene, assets, PreparedState(Arc::new(state))))
}
pub(super) fn prepare_hardware(bytes: &[u8]) -> Result<(Scene, Assets)> {
    prepare_diagnostic(bytes, hardware::direct_input_enabled())
}
pub(super) fn prepare_diagnostic(bytes: &[u8], hardware: bool) -> Result<(Scene, Assets)> {
    prepare_impl(
        bytes,
        0,
        hardware,
        true,
        &settings::RenderSettings::default(),
        15,
    )
}
pub(super) fn prepare(bytes: &[u8]) -> Result<(Scene, Assets)> {
    prepare_impl(
        bytes,
        0,
        false,
        false,
        &settings::RenderSettings::default(),
        1,
    )
}
/// Explicit frame-input preparation; ordinary scenes do not generate this PSO.
#[cfg(test)]
pub(super) fn prepare_frame_inputs(
    bytes: &[u8],
    settings: &settings::RenderSettings,
) -> Result<(Scene, Assets)> {
    prepare_impl(bytes, 0, false, false, settings, 17)
}
type NativeStep = unsafe extern "C" fn(*const u8, usize, u32, *mut *const u8, *mut usize);
// The callback runs on the sole runtime owner, before any further AOT call.
// Only Rust-owned results may leave it. Reset/collection also runs on errors.
fn with_native_step<T>(
    step: NativeStep,
    bytes: &[u8],
    token: u32,
    read: impl FnOnce(&[u8]) -> Result<T>,
) -> Result<T> {
    struct Output;
    impl Drop for Output {
        fn drop(&mut self) {
            unsafe {
                mt_core_reset();
                mt_core_collect();
            }
        }
    }
    let mut pointer = std::ptr::null();
    let mut size = 0;
    unsafe {
        step(bytes.as_ptr(), bytes.len(), token, &mut pointer, &mut size);
    }
    let _output = Output;
    if pointer.is_null() || size < 16 || size > MAX_PREPARED_BYTES {
        return Err("Invalid native scene construction result".into());
    }
    let packet = unsafe { std::slice::from_raw_parts(pointer, size) };
    exception_packet(packet)?;
    let w = Words(packet);
    if w.u(0) != 1
        && w.u(0) != crate::layout::version::RESOURCE_WRITES
        && w.u(0) != crate::layout::version::TARGET_PACKET
    {
        return Err(match w.u(1) {
            2 => "Full scene commit required: resource shape or shader feature changed",
            1 | 3 => "Invalid or unavailable retained scene reference",
            _ => "Native scene preparation rejected the scene",
        }
        .into());
    }
    let started = crate::profiling::enabled().then(Instant::now);
    let result = read(packet);
    if let Some(started) = started {
        native_log!(
            "{}",
            json!({"nativeCoreReadProfile":{"bytes":size,
            "readMs":started.elapsed().as_secs_f64()*1000.,
            "epochMs":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64()*1000.}})
        );
    }
    result
}
fn native_step(step: NativeStep, bytes: &[u8], token: u32) -> Result<Vec<u8>> {
    with_native_step(step, bytes, token, |packet| Ok(packet.to_vec()))
}
fn preparation_profile(on: u32) -> Result<()> {
    let mut pointer = std::ptr::null();
    let mut size = 0;
    unsafe {
        mt_core_preparation_profile(on, &mut pointer, &mut size);
        let bytes = copy_core_result(pointer, size, size)?;
        mt_core_collect();
        if on == 0 {
            native_log!("{}", std::str::from_utf8(&bytes)?);
        }
    }
    Ok(())
}
fn prepare_impl(
    bytes: &[u8],
    token: u32,
    hardware: bool,
    diagnostic: bool,
    settings: &settings::RenderSettings,
    variants: u32,
) -> Result<(Scene, Assets)> {
    prepare_impl_with_kernels(bytes, token, hardware, diagnostic, settings, variants, true)
}
fn prepare_impl_with_kernels(
    bytes: &[u8],
    token: u32,
    hardware: bool,
    diagnostic: bool,
    settings: &settings::RenderSettings,
    variants: u32,
    native_kernels: bool,
) -> Result<(Scene, Assets)> {
    let bytes = bytes.to_vec();
    let token = token;
    let hardware = hardware;
    let diagnostic = diagnostic;
    let settings = *settings;
    let variants = variants;
    let native_kernels = native_kernels;
    runtime::call(move || {
        prepare_impl_with_kernels_inner(
            &bytes,
            token,
            hardware,
            diagnostic,
            &settings,
            variants,
            native_kernels,
            [16384, 0],
        )
    })
}
fn prepare_impl_with_kernels_inner(
    bytes: &[u8],
    token: u32,
    hardware: bool,
    diagnostic: bool,
    settings: &settings::RenderSettings,
    variants: u32,
    native_kernels: bool,
    texture_limits: [u32; 2],
) -> Result<(Scene, Assets)> {
    let profile = std::env::var_os("MUTRACER_NATIVE_PROFILE").is_some_and(|v| v == "1");
    let started = Instant::now();
    validate(bytes)?;
    let validated = Instant::now();
    // The export wrapper owns its inbound bytes. Retained geometry views root
    // that allocation; output resources are extracted before reset/collection.
    init_core();
    let configured = native_step(
        mt_core_scene_configure,
        &settings.wire_with_textures(variants, texture_limits)?,
        token,
    )?;
    if configured[..4] != 1u32.to_le_bytes() {
        return Err("Invalid render settings".into());
    }
    struct PreparationProfile;
    impl Drop for PreparationProfile {
        fn drop(&mut self) {
            // Clear diagnostic state on early hint rejection as well as success.
            let _ = preparation_profile(0);
        }
    }
    let _profile = if profile {
        preparation_profile(1)?;
        Some(PreparationProfile)
    } else {
        None
    };
    let compact = native_kernels && std::env::var("MUTRACER_NATIVE_COMPACT").as_deref() != Ok("ts");
    native_step(
        mt_core_compact_kernel,
        &u32::from(compact).to_le_bytes(),
        token,
    )?;
    struct CompactCommand(u32);
    impl Drop for CompactCommand {
        fn drop(&mut self) {
            let _ = native_step(mt_core_compact_kernel, &0u32.to_le_bytes(), self.0);
        }
    }
    let _compact_command = CompactCommand(token);
    let kernel_start = Instant::now();
    if let Some(hints) = native_kernels
        .then(|| geometry_kernels::packet(bytes, hardware))
        .flatten()
    {
        let accepted = native_step(mt_core_geometry_kernel_hints, &hints, token)?;
        if accepted[..4] != 1u32.to_le_bytes() {
            return Err("Native geometry kernel hints rejected".into());
        }
    }
    if profile {
        native_log!(
            "{}",
            json!({"nativeDataKernelProfile":{"completedWallMs":kernel_start.elapsed().as_secs_f64()*1000.}})
        );
    }
    let work = (|| -> Result<(Scene, Assets)> {
        if hardware {
            let result = with_native_step(mt_core_native_hardware_scene, bytes, token, |packet| {
                unpack_scene_packet(packet, texture_limits[1] as usize)
            })?;
            if profile {
                native_log!(
                    "{}",
                    json!({"nativePreparationProfile": {
                "validateMs": validated.duration_since(started).as_secs_f64()*1000.0,
                "hardwarePrepareComposeMs": validated.elapsed().as_secs_f64()*1000.0,
                "blasMs":0.0,"tlasMs":0.0}})
                );
            }
            return Ok(result);
        }
        let requests = native_step(mt_core_native_scene_begin, bytes, token)?;
        let decoded = Instant::now();
        let blases = tinybvh::jobs_with_ids(&requests, false, diagnostic)?;
        let built = Instant::now();
        let instances = native_step(mt_core_native_scene_blas, &blases, token)?;
        let packed = Instant::now();
        let tlas = tinybvh::jobs(&instances, true)?;
        let top = Instant::now();
        let result = with_native_step(mt_core_native_scene_finish, &tlas, token, |packet| {
            unpack_scene_packet(packet, texture_limits[1] as usize)
        })?;
        if profile {
            native_log!(
                "{}",
                json!({"nativePreparationProfile": {
                    "validateMs": validated.duration_since(started).as_secs_f64() * 1000.0,
                    "decodeMs": decoded.duration_since(validated).as_secs_f64() * 1000.0,
                    "blasMs": built.duration_since(decoded).as_secs_f64() * 1000.0,
                    "meshMs": packed.duration_since(built).as_secs_f64() * 1000.0,
                    "tlasMs": top.duration_since(packed).as_secs_f64() * 1000.0,
                    "composeMs": top.elapsed().as_secs_f64() * 1000.0,
                }})
            );
        }
        Ok(result)
    })();
    let work = work.and_then(|mut result| {
        if compact {
            let jobs = native_step(mt_core_compact_kernel, &2u32.to_le_bytes(), token)?;
            compact_kernel::apply(bytes, &jobs, &mut result.1)?;
        }
        Ok(result)
    });
    if work.is_err() {
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_scene_release(token, &mut pointer, &mut size);
            mt_core_reset();
            mt_core_collect();
        }
    }
    work
}
fn texture_array_bucket(count: usize, max_bindings: usize) -> usize {
    let bucket = match count {
        0 => 0,
        1..=16 => 16,
        17..=64 => 64,
        65..=256 => 256,
        257..=1024 => 1024,
        _ => count.next_power_of_two(),
    };
    if max_bindings > 0 {
        bucket.min(max_bindings).max(count)
    } else {
        count
    }
}
fn unpack_scene_packet(packet: &[u8], max_independent_textures: usize) -> Result<(Scene, Assets)> {
    let w = Words(packet);
    if w.u(ph::VERSION) == 2 {
        return Err("Native scene preparation rejected the scene".into());
    }
    let count = w.u(ph::COUNT);
    if w.u(ph::VERSION) != 1
        || !(19..=65563).contains(&count)
        || packet.len() < (ph::WORDS + count * pe::WORDS) * WORD_BYTES
    {
        return Err("Invalid native resource packet".into());
    }
    let mut assets = HashMap::new();
    let mut buffers = Vec::new();
    let mut textures = Vec::new();
    let mut shader = None;
    let mut native_layout = None;
    for i in 0..count {
        let o = ph::WORDS + i * pe::WORDS;
        let id = w.u(o + pe::ID);
        let kind = w.u(o + pe::KIND);
        let length = w.u(o + pe::LENGTH);
        let offset = w.u(o + pe::BYTE_OFFSET);
        if offset < (ph::WORDS + count * pe::WORDS) * WORD_BYTES
            || offset > packet.len()
            || length > packet.len() - offset
        {
            return Err("Native resource span exceeds packet".into());
        }
        let name = AssetId::Packet(id);
        let mut data = packet[offset..offset + length].to_vec();
        if kind == kind::BUFFER {
            // Runtime storage arrays require one complete element even for empty payloads.
            let minimum = 16;
            data.resize(data.len().max(minimum), 0);
            buffers.push(Buffer {
                id,
                size: data.len() as u64,
                usage: if id <= res::MATERIALS {
                    140
                } else if id == res::LIGHT_UNIFORM {
                    wgpu::BufferUsages::STORAGE.bits() | wgpu::BufferUsages::COPY_DST.bits()
                } else {
                    72
                },
                resource: name.clone(),
            });
        } else if kind == kind::TEXTURE {
            let (width, height, depth) = (
                w.u(o + pe::WIDTH) as u32,
                w.u(o + pe::HEIGHT) as u32,
                w.u(o + pe::LAYERS) as u32,
            );
            let (format, bpp) = crate::layout::texture_format(w.u(o + pe::FORMAT))
                .ok_or("Unknown native texture encoding")?;
            if data.len() != width as usize * height as usize * depth as usize * bpp {
                return Err("Native texture length mismatch".into());
            }
            textures.push(Texture {
                id,
                width,
                height,
                depth,
                format,
                usage: 6,
                writes: vec![TextureWrite {
                    resource: name,
                    origin: wgpu::Origin3d::ZERO,
                    size: wgpu::Extent3d {
                        width,
                        height,
                        depth_or_array_layers: depth,
                    },
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(width * bpp as u32),
                        rows_per_image: Some(height),
                    },
                }],
            });
        } else if kind == kind::WGSL {
            if id == res::SOFTWARE_SHADER {
                shader = Some(name);
            } else if id != res::HWRT_SHADER
                && id != res::HIT_SHADER
                && id != res::SOFTWARE_PATH_SHADER
                && id != res::HWRT_PATH_SHADER
                && id != res::SOFTWARE_HIT_SHADER
                && id != res::SOFTWARE_FRAME_SHADER
                && id != res::HWRT_FRAME_SHADER
            {
                return Err("Unknown native shader variant".into());
            }
        } else if kind == kind::METADATA && id == res::METADATA {
            native_layout = Some(serde_json::from_slice::<hardware::NativeLayout>(&data)?);
        } else if kind == kind::METADATA
            && (id == res::INDICES
                || id == res::DISPLACEMENT_BOUNDS
                || id == res::PRIMITIVE_IDS
                || id == res::AS_POSITIONS
                || id == res::AS_INDICES)
            && data.len() % 4 == 0
        {
            // CPU packet payload; uploaded only when HWRT is selected.
        } else {
            return Err("Unknown native resource command".into());
        }
        if assets.insert(name, data).is_some() {
            return Err("Duplicate native resource".into());
        }
    }
    if shader.is_none() && assets.contains_key(&AssetId::Packet(33)) {
        shader = Some(AssetId::Packet(33));
    }
    let shader = shader.ok_or("Missing requested production shader")?;
    let pixels = w.u(ph::WIDTH) * w.u(ph::HEIGHT);
    for id in res::COLOR..=res::SHADOW_CATCHER {
        let size = pixels * if id == res::SHADOW_CATCHER { 48 } else { 16 };
        let name = AssetId::Packet(id);
        assets.insert(name.clone(), vec![0; size]);
        buffers.push(Buffer {
            id,
            size: size as u64,
            usage: 140,
            resource: name,
        });
    }
    let mut groups = crate::layout::bind_groups();
    let independent = textures
        .iter()
        .filter(|t| t.id >= res::MATERIAL_TEXTURE_BASE)
        .count();
    if independent > 0 {
        let bucket = texture_array_bucket(independent, max_independent_textures);
        let group = &mut groups[crate::layout::group::TEXTURES];
        let map = group.layout.iter_mut().find(|e| e.binding == 1).unwrap();
        map.ty = wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable: true },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        };
        map.count = std::num::NonZeroU32::new(bucket as u32);
        *group.layout.iter_mut().find(|e| e.binding == 3).unwrap() = crate::storage_layout(3, true);
        let map = group.entries.iter_mut().find(|e| e.binding == 1).unwrap();
        map.kind = BindingKind::TextureArray(bucket);
        map.id = res::MATERIAL_TEXTURE_BASE;
        buffers
            .iter_mut()
            .find(|b| b.id == res::MAP_INFO)
            .unwrap()
            .usage = 140;
    }
    Ok((
        Scene {
            width: w.u(ph::WIDTH) as u32,
            height: w.u(ph::HEIGHT) as u32,
            shader,
            native_layout,
            entry_point: "main".into(),
            buffers,
            textures,
            samplers: vec![sampler::MATERIAL],
            bind_groups: groups,
            rt_uniform: res::TRACE_UNIFORM,
            hwrt: None,
        },
        assets,
    ))
}

/// Raw scene descriptors; paths and all bytes are borrowed for the call.
/// # Safety
/// `input` must be readable for `length` bytes and output/error strings follow
/// mutracer-debug.h. Concurrent blocking probes return a busy error.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mt_probe_render_scene(
    input: *const u8,
    length: usize,
    output: *const c_char,
    samples: u32,
    error: *mut c_char,
    error_capacity: usize,
) -> i32 {
    let result = std::panic::catch_unwind(|| -> Result<()> {
        if input.is_null() || output.is_null() || length > MAX_BYTES {
            return Err(fail(
                Status::InvalidArgument,
                "Null scene input or oversized descriptor",
            ));
        }
        if samples == 0 || samples > 16384 {
            return Err(fail(Status::InvalidArgument, "Samples must be 1..16384"));
        }
        let _entry = crate::try_entry_lock()
            .map_err(|_| fail(Status::Busy, "Native probe is already active"))?;
        let bytes = unsafe { std::slice::from_raw_parts(input, length) };
        let output = unsafe { CStr::from_ptr(output) }
            .to_str()
            .map_err(|e| fail(Status::InvalidArgument, format!("Output directory: {e}")))?;
        let (scene, assets) = prepare(bytes).map_err(rejected)?;
        render_scene(
            scene,
            Path::new(output),
            &RenderOptions {
                samples,
                ..Default::default()
            },
            &assets,
        )
    });
    let (status, message) = match result {
        Ok(Ok(())) => (Status::Ok, String::new()),
        Ok(Err(e)) => (classify(e.as_ref(), Status::Error), e.to_string()),
        Err(_) => (Status::Error, "Native scene renderer panicked".into()),
    };
    status::write(error, error_capacity, status, &message)
}

#[cfg(test)]
pub(super) fn small_fixture() -> Vec<u8> {
    let mut words = vec![0u32; 133];
    words[..15].copy_from_slice(&[
        layout::version::SCENE as u32,
        133,
        8,
        8,
        1,
        1,
        1,
        0,
        0,
        32,
        44,
        65,
        89,
        89,
        89,
    ]);
    words[16..20].copy_from_slice(&[0, 0, 0, 1f32.to_bits()]);
    words[32..36].copy_from_slice(&[3, 3, 121, 130]);
    for off in [48, 105] {
        for k in [0, 5, 10, 15] {
            words[off + k] = 1f32.to_bits();
        }
    }
    for (k, x) in [(0, 0.8), (1, 0.8), (2, 0.8), (3, 0.3), (6, 1.5), (13, 1.)] {
        words[65 + k] = (x as f32).to_bits();
    }
    for k in 15..19 {
        words[65 + k] = u32::MAX;
    }
    for (k, x) in [
        (1, 45.),
        (2, 0.1),
        (3, 100.),
        (8, 1.),
        (10, 10.),
        (11, 24.),
        (12, 1.),
    ] {
        words[89 + k] = (x as f32).to_bits();
    }
    for (k, x) in [-1f32, 0., 0., 1., 0., 0., 0., 1., 0.].iter().enumerate() {
        words[121 + k] = x.to_bits();
    }
    words[130..].copy_from_slice(&[0, 1, 2]);
    words.into_iter().flat_map(u32::to_le_bytes).collect()
}
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    unsafe extern "C" {
        fn mt_core_shader_cache(output: *mut *const u8, size: *mut usize);
    }
    #[test]
    fn aov_id_tables_validate_spans_and_background_sentinel() {
        let original = small_fixture();
        for field in [h::MESH_AOV_IDS, h::MATERIAL_AOV_IDS] {
            let mut bytes = original.clone();
            let offset = (bytes.len() / 4) as u32;
            bytes.extend_from_slice(&42u32.to_le_bytes());
            bytes[field * 4..field * 4 + 4].copy_from_slice(&offset.to_le_bytes());
            let length = (bytes.len() / 4) as u32;
            bytes[4..8].copy_from_slice(&length.to_le_bytes());
            assert!(validate(&bytes).is_ok());
            bytes[offset as usize * 4..].copy_from_slice(&u32::MAX.to_le_bytes());
            assert!(validate(&bytes).is_err());
            bytes[field * 4..field * 4 + 4].copy_from_slice(&length.to_le_bytes());
            assert!(validate(&bytes).is_err());
        }
    }
    fn shader_stats() -> [u32; 3] {
        runtime::run(|| {
            let mut pointer = std::ptr::null();
            let mut size = 0;
            unsafe {
                mt_core_shader_cache(&mut pointer, &mut size);
            }
            let packet = unsafe { copy_core_result(pointer, size, 16).unwrap() };
            std::array::from_fn(|i| {
                u32::from_le_bytes(packet[i * 4..i * 4 + 4].try_into().unwrap())
            })
        })
    }
    #[test]
    fn aot_exception_preserves_configuration_failure_and_full_commit_class() {
        let _test = crate::abi_test_lock();
        let error = runtime::call(|| native_step(mt_core_scene_configure, &[], 0))
            .unwrap_err()
            .to_string();
        assert!(error.contains("Native scene error 101:"), "{error}");
        assert!(error.contains("Invalid render settings size"), "{error}");
        let message = "Full scene commit required: 数据形状 changed";
        let mut packet: Vec<u8> = [2, 105, message.len() as u32, 0x45525231]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect();
        packet.extend_from_slice(message.as_bytes());
        let error = exception_packet(&packet).unwrap_err().to_string();
        assert!(error.starts_with(message));
        packet[8..12].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(
            exception_packet(&packet)
                .unwrap_err()
                .to_string()
                .contains("length")
        );
    }
    #[test]
    fn retained_transform_accepts_range_writes_from_the_aot_call_chain() {
        let _test = crate::abi_test_lock();
        let _entry = crate::entry_lock();
        for hardware in [false, true] {
            let (_, _, retained) = prepare_retained(&input(), hardware).unwrap();
            for translation in [0.125f32, 0.0] {
                let mut words = [0u32; 20];
                words[0] = 1;
                for index in [0, 5, 10, 15] {
                    words[4 + index] = 1f32.to_bits();
                }
                words[16] = translation.to_bits();
                let bytes: Vec<_> = words.iter().flat_map(|v| v.to_le_bytes()).collect();
                let writes = retained.transform(&bytes).unwrap();
                let (_, offset, _, _, instance) =
                    writes.iter().find(|record| record.0 == 2).unwrap();
                assert_eq!(*offset, 0);
                assert_eq!(instance.len(), 160);
                assert_eq!(
                    f32::from_le_bytes(instance[128..132].try_into().unwrap()),
                    translation
                );
                assert!(writes.iter().all(|record| record.0 == 1 || record.0 == 2));
                retained.accept_transform().unwrap();
            }
        }
    }
    #[test]
    fn compact_hardware_inputs_preserve_source_vertices_and_indices() {
        let _test = crate::abi_test_lock();
        let _entry = crate::entry_lock();
        let bytes = input();
        let (scene, assets, _) = prepare_retained(&bytes, true).unwrap();
        let layout = scene.native_layout.as_ref().unwrap();
        assert_eq!(layout.attribute_stride_bytes, 16);
        assert_eq!(layout.position_offset_bytes, 0);
        assert!(!assets.contains_key(&AssetId::Packet(41)));
        assert!(!assets.contains_key(&AssetId::Packet(42)));
        let packed = &assets[&AssetId::Packet(3)];
        let source = Words(&bytes);
        let geometry = source.u(h::GEOMETRY_OFFSET);
        for i in 0..3 {
            for axis in 0..3 {
                let at = i * layout.attribute_stride_bytes + axis * 4;
                assert_eq!(
                    u32::from_le_bytes(packed[at..at + 4].try_into().unwrap()) as usize,
                    source.u(source.u(geometry + g::POSITION) + i * 3 + axis)
                );
            }
        }
        assert_eq!(
            assets[&AssetId::Packet(35)],
            [0u32, 1, 2]
                .into_iter()
                .flat_map(u32::to_le_bytes)
                .collect::<Vec<_>>()
        );
    }
    fn spectral_input() -> Vec<u8> {
        let mut words: Vec<u32> = input()
            .chunks_exact(4)
            .map(|v| u32::from_le_bytes(v.try_into().unwrap()))
            .collect();
        let material = words[h::MATERIAL_OFFSET] as usize;
        words[h::QUALITY_FLAGS] = 2;
        words[material + mat::TRANSMISSION] = 1f32.to_bits();
        words[material + mat::EXTENSION_COUNT] = 1;
        words[material + mat::EXTENSION_OFFSET] = words.len() as u32;
        // Frozen material-property ID 15: transmissionDispersionScale.
        words.extend_from_slice(&[15, 1f32.to_bits(), 0, 0]);
        words[h::LENGTH] = words.len() as u32;
        words.into_iter().flat_map(u32::to_le_bytes).collect()
    }

    #[test]
    fn generated_software_and_hardware_shaders_compile_for_vulkan_and_dx12() {
        let _test = crate::abi_test_lock();
        let _entry = crate::entry_lock();
        for (hardware, bytes) in [false, true].into_iter().flat_map(|hardware| {
            [input(), displacement_input(), spectral_input()].map(|bytes| (hardware, bytes))
        }) {
            let (scene, assets, _) = prepare_retained(&bytes, hardware).unwrap();
            let source = std::str::from_utf8(&assets[&scene.shader]).unwrap();
            let module = naga::front::wgsl::parse_str(source).unwrap();
            let info = naga::valid::Validator::new(
                naga::valid::ValidationFlags::all(),
                naga::valid::Capabilities::all(),
            )
            .validate(&module)
            .unwrap_or_else(|error| panic!("{}", error.emit_to_string(source)));
            let (module, info) = naga::back::pipeline_constants::process_overrides(
                &module,
                &info,
                Some((naga::ShaderStage::Compute, &scene.entry_point)),
                &Default::default(),
            )
            .unwrap();
            naga::back::spv::write_vec(
                &module,
                &info,
                &naga::back::spv::Options::default(),
                Some(&naga::back::spv::PipelineOptions {
                    shader_stage: naga::ShaderStage::Compute,
                    entry_point: scene.entry_point.clone(),
                }),
            )
            .unwrap();
            let options = naga::back::hlsl::Options {
                shader_model: naga::back::hlsl::ShaderModel::V6_8,
                ..Default::default()
            };
            let pipeline = naga::back::hlsl::PipelineOptions {
                entry_point: Some((naga::ShaderStage::Compute, scene.entry_point.clone())),
            };
            let mut output = String::new();
            let reflection = naga::back::hlsl::Writer::new(&mut output, &options, &pipeline)
                .write(&module, &info, None)
                .unwrap();
            assert!(
                reflection
                    .entry_point_names
                    .iter()
                    .all(|entry| entry.is_ok())
            );
            assert!(!output.is_empty());
        }
    }

    #[test]
    fn production_emits_one_backend_and_reuses_aot_shader_generation() {
        let _test = crate::abi_test_lock();
        let _entry = crate::entry_lock();
        runtime::init();
        let settings = settings::RenderSettings {
            seed: 67890,
            bounces: 0,
            direct_light_candidates: 99,
            bevel_samples: 17,
            sampling_pattern: 2,
            ..Default::default()
        };
        for backend in [0, 1] {
            let (scene, assets, retained) =
                prepare_retained_with_settings(&input(), backend == 1, backend, &settings).unwrap();
            let ids = [30, 33, 34, 36, 37, 39]
                .into_iter()
                .filter(|id| assets.contains_key(&AssetId::Packet(*id)))
                .collect::<Vec<_>>();
            assert_eq!(ids, vec![if backend == 0 { 30 } else { 33 }]);
            let uniform = &assets[&AssetId::Packet(7)];
            let word =
                |offset: usize| u32::from_le_bytes(uniform[offset..offset + 4].try_into().unwrap());
            assert_eq!(word(layout::ray_uniform::SEQUENCE_SEED), 67890);
            assert_eq!(word(layout::ray_uniform::BOUNCES), 1);
            assert_eq!(word(layout::ray_uniform::DIRECT_LIGHT_CANDIDATES), 16);
            let first = shader_stats();
            let (again, repeated, _) =
                prepare_retained_with_settings(&input(), backend == 1, backend, &settings).unwrap();
            assert_eq!(assets[&scene.shader], repeated[&again.shader]);
            let second = shader_stats();
            assert_eq!(second[0], first[0]);
            assert_eq!(second[1], first[1] + 1);
            drop(retained);
        }
        let (_, diagnostics) = prepare_diagnostic(&input(), false).unwrap();
        assert!(
            [30, 33, 34, 36, 37, 39]
                .into_iter()
                .all(|id| diagnostics.contains_key(&AssetId::Packet(id)))
        );
    }

    #[test]
    fn camera_rejects_finite_inputs_with_nonfinite_packing_and_recovers() {
        let _test = crate::abi_test_lock();
        let _entry = crate::entry_lock();
        runtime::init();
        let scene = input();
        let camera = &scene[89 * 4..121 * 4];
        let expected = prepare_camera(camera, 8, 8).unwrap();
        let mut extreme = camera.to_vec();
        extreme[28 * 4..29 * 4].copy_from_slice(&f32::MAX.to_le_bytes());
        assert!(validate_camera(&Words(&extreme), 0).is_ok());
        assert!(
            prepare_camera(&extreme, 8, 8)
                .unwrap_err()
                .to_string()
                .contains("non-finite")
        );
        assert_eq!(prepare_camera(camera, 8, 8).unwrap(), expected);
    }
    pub(crate) fn input() -> Vec<u8> {
        small_fixture()
    }
    pub(crate) fn translated_camera_input() -> Vec<u8> {
        let bytes = input();
        let camera = u32::from_le_bytes(
            bytes[h::CAMERA_OFFSET * 4..h::CAMERA_OFFSET * 4 + 4]
                .try_into()
                .unwrap(),
        ) as usize;
        change(
            &bytes,
            camera + crate::layout::camera::TRANSFORM + 14,
            3f32.to_bits(),
        )
    }
    fn change(bytes: &[u8], word: usize, value: u32) -> Vec<u8> {
        let mut result = bytes.to_vec();
        result[word * 4..word * 4 + 4].copy_from_slice(&value.to_le_bytes());
        result
    }
    #[test]
    fn raw_descriptor_validation_preserves_supported_input() {
        assert!(validate(&input()).is_ok());
        for version in [7, 8] {
            assert!(validate(&change(&input(), h::VERSION, version)).is_ok());
        }
    }
    #[test]
    fn retired_scene_versions_are_rejected() {
        for version in [1, 2, 3, 4] {
            assert!(validate(&change(&input(), h::VERSION, version)).is_err());
        }
    }
    fn light_scene(count: usize, version: u32) -> Vec<u8> {
        let mut bytes = input();
        let offset = bytes.len() / 4;
        let stride = if version == 5 { 28 } else { l::WORDS };
        let mut record = vec![0u32; stride];
        record[l::TYPE] = if version == 5 { 1 } else { 4 };
        for k in 1..=4 {
            record[k] = 1f32.to_bits();
        }
        record[l::INTENSITY] = 1f32.to_bits();
        for k in [0, 5, 10, 15] {
            record[l::TRANSFORM + k] = 1f32.to_bits();
        }
        if version >= 6 {
            record[l::RADIUS] = 0.5f32.to_bits();
            record[l::NORMALIZE] = 1;
        }
        for _ in 0..count {
            for word in &record {
                bytes.extend_from_slice(&word.to_le_bytes());
            }
        }
        let words = bytes.len() / 4;
        bytes[h::VERSION * 4..h::VERSION * 4 + 4].copy_from_slice(&version.to_le_bytes());
        bytes[h::LENGTH * 4..h::LENGTH * 4 + 4].copy_from_slice(&(words as u32).to_le_bytes());
        bytes[h::LIGHT_COUNT * 4..h::LIGHT_COUNT * 4 + 4]
            .copy_from_slice(&(count as u32).to_le_bytes());
        bytes[h::LIGHT_OFFSET * 4..h::LIGHT_OFFSET * 4 + 4]
            .copy_from_slice(&(offset as u32).to_le_bytes());
        bytes
    }
    #[test]
    fn auto_candidates_follow_accepted_light_edits_and_per_target_settings() {
        let _test = crate::abi_test_lock();
        let _entry = crate::entry_lock();
        runtime::init();
        let one = light_scene(1, 6);
        let sun = light_scene(1, 5);
        let sun = change(&sun, Words(&sun).u(h::LIGHT_OFFSET) as usize + l::TYPE, 2);
        let many = light_scene(16, 6);
        let auto = settings::RenderSettings {
            caustic_flags: settings::AUTO_DIRECT_LIGHT_CANDIDATES,
            ..Default::default()
        };
        let fixed = settings::RenderSettings {
            direct_light_candidates: 0,
            ..Default::default()
        };
        let count = |trace: &[u8]| {
            let offset = layout::ray_uniform::DIRECT_LIGHT_CANDIDATES;
            u32::from_le_bytes(trace[offset..offset + 4].try_into().unwrap())
        };
        for (base, expected) in [(auto, 1), (settings::RenderSettings::default(), 2)] {
            let (_, assets, scene) = prepare_retained_with_settings(&sun, false, 0, &base).unwrap();
            assert_eq!(
                count(&assets[&AssetId::Packet(res::TRACE_UNIFORM)]),
                expected
            );
            let camera = Words(&sun).u(h::CAMERA_OFFSET) as usize * 4;
            let target = |settings: &settings::RenderSettings| {
                count(
                    &scene
                        .target(
                            settings,
                            [8, 8],
                            0,
                            0,
                            false,
                            &sun[camera..camera + 128],
                            &Default::default(),
                            false,
                        )
                        .unwrap()
                        .trace,
                )
            };
            for (edit, before, after) in [(&many, 1, 8), (&one, 8, 4), (&sun, 4, 1)] {
                let updates = scene.light_list(edit).unwrap();
                let uniform = updates.iter().find(|u| u.0 == res::TRACE_UNIFORM).unwrap();
                assert_eq!(
                    count(&uniform.4),
                    if base.caustic_flags == 0 { 2 } else { after }
                );
                assert_eq!(target(&auto), before);
                scene.accept_lighting().unwrap();
                assert_eq!(target(&auto), after);
                assert_eq!(target(&fixed), 1);
            }
        }
    }

    #[test]
    fn scene_v5_light_records_remain_readable_and_v6_allows_1024_lights() {
        assert!(validate(&light_scene(1, 5)).is_ok());
        assert!(validate(&light_scene(1024, 6)).is_ok());
        assert!(validate(&light_scene(1025, 6)).is_err());
        let mut cylinder = light_scene(1, 6);
        let light = u32::from_le_bytes(
            cylinder[h::LIGHT_OFFSET * 4..h::LIGHT_OFFSET * 4 + 4]
                .try_into()
                .unwrap(),
        ) as usize;
        cylinder[light * 4..light * 4 + 4].copy_from_slice(&5u32.to_le_bytes());
        cylinder[(light + l::LENGTH) * 4..(light + l::LENGTH) * 4 + 4]
            .copy_from_slice(&1.5f32.to_bits().to_le_bytes());
        assert!(validate(&cylinder).is_ok());
        cylinder[(light + l::RADIUS) * 4..(light + l::RADIUS) * 4 + 4]
            .copy_from_slice(&0f32.to_bits().to_le_bytes());
        assert!(validate(&cylinder).is_err());
    }
    #[test]
    fn pre_udim_texture_records_remain_accepted() {
        // Versions 5 and 6 use 12-word texture records without the UDIM word.
        // Neither descriptor has lights, so the v5 light stride does not apply.
        for version in [5, 6] {
            let offset = input().len() / 4;
            let record = vec![
                1,
                1,
                0,
                (offset + 12) as u32,
                0,
                0,
                1f32.to_bits(),
                1f32.to_bits(),
                0,
                0,
                0,
                0,
            ];
            let mut bytes = extend(input(), &record);
            bytes = extend(bytes, &[u32::MAX]);
            bytes = change(
                &change(&change(&bytes, h::VERSION, version), h::TEXTURE_COUNT, 1),
                h::TEXTURE_OFFSET,
                offset as u32,
            );
            assert!(validate(&bytes).is_ok(), "version {version}");
        }
    }
    #[test]
    fn bad_spans_references_numbers_and_unknown_fields_are_recoverable() {
        let bytes = input();
        for (word, value) in [
            (0, 99),
            (1, 1),
            (2, 0),
            (4, 0),
            (7, 65),
            (9, u32::MAX),
            (34, 132),
            (35, 132),
            (44, 1),
            (45, 1),
            (46, 1),
            (48, 0),
            (80, 0),
            (89, 2),
            (90, 0),
            (91, 0),
            (97, 0),
            (102, 1),
            (121, f32::NAN.to_bits()),
            (130, 3),
            (20, 1),
        ] {
            assert!(
                validate(&change(&bytes, word, value)).is_err(),
                "word {word}"
            );
        }
        assert!(validate(&[]).is_err());
        assert!(validate(&bytes[..bytes.len() - 1]).is_err());
    }
    fn extend(mut bytes: Vec<u8>, words: &[u32]) -> Vec<u8> {
        for word in words {
            bytes.extend_from_slice(&word.to_le_bytes());
        }
        let count = (bytes.len() / 4) as u32;
        bytes[4..8].copy_from_slice(&count.to_le_bytes());
        bytes
    }
    #[test]
    fn environment_roles_validate_encoding_references_and_flags() {
        let mut descriptor = vec![0u32; 16];
        descriptor[..4].copy_from_slice(&[1, 1, 1, 145]);
        descriptor[6] = 1f32.to_bits();
        descriptor[7] = 1f32.to_bits();
        descriptor[15] = 1f32.to_bits();
        let mut bytes = extend(input(), &descriptor);
        for (word, value) in [(8, 1), (13, 133), (20, 1), (21, 1)] {
            bytes = change(&bytes, word, value);
        }
        assert!(validate(&bytes).is_ok());
        for (word, value) in [(20, 2), (21, 2), (22, 8), (22, 4), (135, 0), (136, 148)] {
            assert!(
                validate(&change(&bytes, word, value)).is_err(),
                "word {word}"
            );
        }
        assert!(validate(&change(&change(&bytes, 21, 0), 22, 4)).is_ok());
    }
    #[test]
    fn texture_wrap_modes_accept_zero_defaults_and_reject_unknown_values() {
        let bytes = change(&input(), h::VERSION, crate::layout::version::SCENE as u32);
        let offset = bytes.len() / 4;
        let record = [
            1,
            1,
            0,
            (offset + t::WORDS) as u32,
            0,
            0,
            1f32.to_bits(),
            1f32.to_bits(),
            0,
            0,
            0,
            0,
            0,
        ];
        let bytes = change(
            &change(
                &extend(extend(bytes, &record), &[u32::MAX]),
                h::TEXTURE_COUNT,
                1,
            ),
            h::TEXTURE_OFFSET,
            offset as u32,
        );
        for s in 0..3 {
            for t_mode in 0..3 {
                assert!(
                    validate(&change(
                        &change(&bytes, offset + t::WRAP_S, s),
                        offset + t::WRAP_T,
                        t_mode
                    ))
                    .is_ok()
                );
            }
        }
        for axis in [t::WRAP_S, t::WRAP_T] {
            assert!(validate(&change(&bytes, offset + axis, 3)).is_err());
            assert!(validate(&change(&bytes, offset + axis, u32::MAX)).is_err());
        }
    }

    #[test]
    fn material_extensions_validate_types_uniqueness_and_support() {
        let mut bytes = extend(input(), &[5, 0.6f32.to_bits(), 0, 0]);
        bytes = change(&bytes, 84, 1);
        bytes = change(&bytes, 85, 133);
        assert!(validate(&bytes).is_ok());
        assert!(validate(&change(&change(&bytes, 133, 76), 134, (-0.2f32).to_bits())).is_ok());
        for (word, value) in [
            (133, 0),
            (133, 59),
            (133, 77),
            (134, f32::NAN.to_bits()),
            (135, 1),
            (84, 77),
            (85, 136),
        ] {
            assert!(validate(&change(&bytes, word, value)).is_err());
        }
        for (id, payload) in [(37, 2), (41, 4), (39, 0)] {
            assert!(validate(&change(&change(&bytes, 133, id), 134, payload)).is_err());
        }
        assert!(validate(&change(&change(&bytes, 133, 39), 134, u32::MAX)).is_ok());
        let duplicate = change(&extend(bytes, &[5, 0.2f32.to_bits(), 0, 0]), 84, 2);
        assert!(validate(&duplicate).is_err());
    }
    #[test]
    fn vertex_attributes_and_material_tables_reject_invalid_spans_and_indices() {
        // Three RGB colors, three XYZW tangents, local material IDs and one material table.
        let mut payload = vec![0u32; 25];
        for i in 0..3 {
            payload[9 + i * 4] = 1f32.to_bits();
            payload[12 + i * 4] = 1f32.to_bits();
        }
        let mut bytes = extend(input(), &payload);
        for (word, value) in [(39, 133), (40, 142), (41, 154), (46, 157), (47, 1)] {
            bytes = change(&bytes, word, value);
        }
        assert!(validate(&bytes).is_ok());
        for (word, value) in [
            (39, 157),
            (40, 157),
            (41, 157),
            (154, 1),
            (157, 1),
            (47, 0),
            (133, f32::NAN.to_bits()),
            (145, f32::INFINITY.to_bits()),
        ] {
            assert!(
                validate(&change(&bytes, word, value)).is_err(),
                "word {word}"
            );
        }
    }
    #[test]
    fn batches_validate_transforms_colors_empty_and_ordinary_meshes() {
        let mut payload = vec![0u32; 23];
        payload[..4].copy_from_slice(&[1, 137, 153, 0]);
        for k in [0, 5, 10, 15] {
            payload[4 + k] = 1f32.to_bits();
        }
        payload[20..].fill(1f32.to_bits());
        let bytes = change(&extend(input(), &payload), 23, 133);
        assert!(validate(&bytes).is_ok());
        for (word, value) in [
            (133, 65537),
            (134, 155),
            (135, 155),
            (136, 1),
            (137, 0),
            (140, 1f32.to_bits()),
            (153, f32::NAN.to_bits()),
            (133, 0),
            (133, u32::MAX),
        ] {
            assert!(
                validate(&change(&bytes, word, value)).is_err(),
                "word {word}"
            );
        }
        let no_arrays = change(&change(&bytes, 134, 0), 135, 0);
        assert!(validate(&change(&no_arrays, 133, 0)).is_ok());
        assert!(validate(&change(&no_arrays, 133, u32::MAX)).is_ok());
    }
    fn displacement_input() -> Vec<u8> {
        let mut payload = vec![0u32; 54];
        payload[6..10].copy_from_slice(&[2, 2, 1, 151]);
        payload[12] = 1f32.to_bits();
        payload[13] = 1f32.to_bits();
        payload[34..].copy_from_slice(&[
            59,
            0,
            0,
            0,
            60,
            0.3f32.to_bits(),
            0,
            0,
            61,
            0.01f32.to_bits(),
            0,
            0,
            57,
            0,
            0,
            0,
            58,
            1f32.to_bits(),
            0,
            0,
        ]);
        let mut bytes = extend(input(), &payload);
        for (word, value) in [(8, 1), (13, 139), (37, 133), (84, 5), (85, 167)] {
            bytes = change(&bytes, word, value);
        }
        bytes
    }

    #[test]
    fn displacement_checks_projection_uv_texture_and_numeric_limits() {
        let bytes = displacement_input();
        assert!(validate(&bytes).is_ok());
        for (word, value) in [
            (0, 2),
            (37, 0),
            (139, 3),
            (140, 1),
            (176, 0),
            (180, 4),
            (184, 1e30f32.to_bits()),
            (121, 1e30f32.to_bits()),
        ] {
            assert!(
                validate(&change(&bytes, word, value)).is_err(),
                "word {word}"
            );
        }
        assert!(validate(&change(&change(&bytes, 37, 0), 180, 1)).is_ok());
        let mut zero_coordinates = bytes.clone();
        for word in 121..130 {
            zero_coordinates = change(&zero_coordinates, word, 0);
        }
        assert!(validate(&change(&zero_coordinates, 184, 1e30f32.to_bits())).is_err());
        // Zero amplitude does not require UVs or a square texture.
        assert!(validate(&change(&change(&change(&bytes, 37, 0), 172, 0), 140, 1)).is_ok());
    }
    #[test]
    fn light_extensions_validate_roles_utf8_and_byte_spans() {
        let mut light = vec![0u32; l::WORDS];
        light[0] = 3;
        for k in 1..=7 {
            light[k] = 1f32.to_bits();
        }
        light[6] = 20f32.to_bits();
        light[7] = 40f32.to_bits();
        light[l::IES_OFFSET] = 165;
        light[10] = 4;
        for k in [0, 5, 10, 15] {
            light[12 + k] = 1f32.to_bits();
        }
        light.push(u32::from_le_bytes(*b"test"));
        let mut bytes = extend(input(), &light);
        bytes = change(&change(&bytes, h::LIGHT_COUNT, 1), h::LIGHT_OFFSET, 133);
        bytes = change(&bytes, 165, u32::from_le_bytes(*b"test"));
        assert!(validate(&bytes).is_ok()); // Syntax is checked by the original AOT IES parser.
        for (word, value) in [
            (0, 2),
            (141, 1),
            (142, u32::MAX),
            (143, 0),
            (143, 16385),
            (144, 1),
            (161, u32::MAX),
        ] {
            assert!(
                validate(&change(&bytes, word, value)).is_err(),
                "word {word}"
            );
        }
    }
}

#[cfg(test)]
mod affine_scale_tests {
    #[test]
    fn invertibility_is_independent_of_uniform_units_and_rejects_degeneracy() {
        for scale in [0.00001, 0.0001, 0.001, 1., 1000., 1e10] {
            let matrix = glam::Mat4::from_scale_rotation_translation(
                glam::Vec3::splat(scale),
                glam::Quat::from_rotation_y(0.7),
                glam::Vec3::new(1., 2., 3.),
            );
            assert!(super::invertible_affine(&matrix.to_cols_array()), "{scale}");
        }
        for scale in [glam::Vec3::ZERO, glam::Vec3::new(1., 0., 1.)] {
            assert!(!super::invertible_affine(
                &glam::Mat4::from_scale(scale).to_cols_array()
            ));
        }
        let mut matrix = glam::Mat4::IDENTITY.to_cols_array();
        matrix[3] = 0.1;
        assert!(!super::invertible_affine(&matrix));
    }
}

/// Serialized AOT call used by CPU material importers; no device is created.
pub(crate) fn fold_material_graph(bytes: Vec<u8>) -> Result<Vec<u8>> {
    runtime::call(move || {
        init_core();
        let mut pointer = std::ptr::null();
        let mut size = 0;
        unsafe {
            mt_core_graph_fold(bytes.as_ptr(), bytes.len(), &mut pointer, &mut size);
            let result = copy_core_result(pointer, size, size);
            mt_core_reset();
            mt_core_collect();
            result
        }
    })
}

#[cfg(test)]
#[test]
fn viewer_scene_descriptor_contract() {
    let Some(directory) = std::env::var_os("MUTRACER_WEBVIEW_DESCRIPTOR_FIXTURES") else {
        eprintln!("Skip viewer descriptors: MUTRACER_WEBVIEW_DESCRIPTOR_FIXTURES unset");
        return;
    };
    let mut count = 0;
    for entry in std::fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|s| s.to_str()) != Some("bin") {
            continue;
        }
        let bytes = std::fs::read(&path).unwrap();
        validate(&bytes).unwrap_or_else(|error| panic!("{}: {error:?}", path.display()));
        count += 1;
    }
    assert!(
        count >= 2,
        "Generate viewer fixtures before this contract check"
    );
}
