#ifndef MUTRACER_SCENE_H
#define MUTRACER_SCENE_H
#include <stddef.h>
#include <stdint.h>
#include "mutracer-material-properties.h"
#include "mutracer-layout.h"
#include "mutracer-material-graph.h"
/* Raw scene descriptor v9 records (historical _v4 C type names). The format,
 * validation rules and limits are in native/docs/scene-format.md.
 * mt_context_commit (mutracer-context.h) consumes the descriptor. Every record is a run of little-endian 32-bit words:
 * uint32_t fields, float fields as IEEE binary32. Offsets are word offsets from
 * the start of the descriptor, and offset 0 omits an optional array. Reserved
 * fields must be zero. The descriptor defaults to an 8192 MiB admission budget
 * (MUTRACER_NATIVE_MEMORY_BUDGET_MIB, positive integer MiB) and must fit uint32_t
 * word offsets. Prepared resources must also fit the selected GPU's buffers.
 * The structs below have no padding and match the MT_*
 * word offsets in mutracer-layout.h; copy them into the descriptor with memcpy
 * (mutracer-scene-builder.h does this) rather than casting the word buffer.
 */

/* Named field values. */
#define MT_NO_TEXTURE UINT32_MAX /* Material texture slots and extension textures. */
#define MT_BATCH_ORDINARY_MESH UINT32_MAX /* mt_batch_v4.count for a non-instanced mesh. */
enum { MT_LIGHT_TYPE_RECT = 0, MT_LIGHT_TYPE_SPHERE = 1, MT_LIGHT_TYPE_DIRECTIONAL = 2,
  MT_LIGHT_TYPE_SPOT = 3, MT_LIGHT_TYPE_DISK = 4, MT_LIGHT_TYPE_CYLINDER = 5 };
enum { MT_TEXTURE_STORAGE_RGBA8_SRGB = 0, MT_TEXTURE_STORAGE_RGBA32F = 1 };
enum { MT_TEXTURE_WRAP_REPEAT = 0, MT_TEXTURE_WRAP_CLAMP_TO_EDGE = 1, MT_TEXTURE_WRAP_MIRRORED_REPEAT = 2 };
enum { MT_CAMERA_PROJECTION_PERSPECTIVE = 0, MT_CAMERA_PROJECTION_ORTHOGRAPHIC = 1 };
enum { MT_QUALITY_BEVEL = 1, MT_QUALITY_DISPERSION = 2, MT_QUALITY_HIDE_BACKGROUND = 4 };

typedef struct mt_scene_header_v4 {
  uint32_t version; /* MT_VERSION_SCENE */
  uint32_t total_words; /* Descriptor length in words. */
  uint32_t width, height; /* Output pixels. */
  uint32_t geometry_count, mesh_count, material_count, light_count, texture_count;
  uint32_t geometry_offset, mesh_offset, material_offset, light_offset, texture_offset;
  uint32_t camera_offset; /* One mt_camera_v4. */
  uint32_t reserved0;
  float background_color[4]; /* Linear RGBA when no background map is visible. */
  uint32_t environment_texture_plus_one, background_texture_plus_one; /* 0 = none. */
  uint32_t quality_flags; /* MT_QUALITY_* bits. */
  uint32_t batch_offset; /* 0, or mesh_count mt_batch_v4 records. */
  uint32_t mesh_aov_ids_offset; /* Optional mesh_count stable uint32_t object IDs; 0 uses descriptor indices. */
  uint32_t material_aov_ids_offset; /* Optional material_count stable uint32_t material IDs; 0 uses descriptor indices. */
  uint32_t environment_settings_offset; /* 0 = defaults, or four floats: lighting intensity,
    * lighting yaw, background intensity, background yaw. Yaw is radians about +Y;
    * intensities are finite and nonnegative. Defaults 1,0,1,0. */
  uint32_t grounded_background_offset; /* 0 disables projection, or six floats: height, radius, floor Y, center X/Z, 0. Height > 0, radius > height; all finite. */
  uint32_t volumes_offset; /* 0 for no fog, or one mt_volume_table. */
  /* v9 reserved_end[0] and [1] hold optional mt_material_graph_v8 word offsets
   * for environment lighting and camera rays. Both default to 0. A camera graph
   * requires a lighting graph, which requires an environment map. Keep [2] zero. */
  uint32_t reserved_end[3];
} mt_scene_header_v4;

/* All values finite. Set has_* flags to 0 or 1 and zero the fields of disabled options.
 * Overlapping volumes add extinction. Fog attenuates
 * surface caustics. */
typedef struct mt_volume {
  float min[3], max[3]; /* Local bounds, min < max on each axis. */
  float color[3]; /* Single-scattering albedo in [0,1]. */
  float density; /* Extinction per world unit, nonnegative. Zero disables the volume. */
  float anisotropy; /* Henyey–Greenstein g in [-0.999,0.999], 0 for isotropic. */
  uint32_t shape; /* MT_VOLUME_SHAPE_BOX or MT_VOLUME_SHAPE_ELLIPSOID (inscribed in bounds). */
  uint32_t has_transform;
  float transform[16]; /* Invertible affine column-major local-to-world matrix. Omitted means identity. */
  float height_falloff; /* Nonnegative exponential decay per unit along world +Y. */
  uint32_t has_base_height;
  float base_height; /* World Y at the specified density. Omitted means the shape's lowest world Y. */
  float edge_fade; /* Inward fraction of radius or half-extent in [0,1]. */
  uint32_t has_noise; /* 1 requires all noise fields from size through warp. */
  float size[3]; /* Positive largest feature sizes in world units. */
  uint32_t octaves; /* 1..6 layers. */
  float coverage, softness; /* Filled fraction and transition width, both in [0,1]. */
  float offset[3]; /* World-space noise offset. */
  float warp; /* Nonnegative distortion in multiples of size. */
  uint32_t reserved[MT_VOLUME_WORDS - MT_VOLUME_RESERVED]; /* Must be zero. */
} mt_volume;
#define MT_MAX_VOLUMES ((MT_VOLUME_TABLE_WORDS - MT_VOLUME_TABLE_DATA) / MT_VOLUME_WORDS)
typedef struct mt_volume_table {
  uint32_t count; /* 1..MT_MAX_VOLUMES. Zero unused entries. */
  mt_volume boxes[MT_MAX_VOLUMES];
} mt_volume_table;

typedef struct mt_geometry_v4 {
  uint32_t vertex_count, index_count;
  uint32_t position_offset; /* float XYZ per vertex. */
  uint32_t index_offset; /* uint32_t, three per triangle. */
  uint32_t normal_offset; /* Optional float XYZ; generated when 0. */
  uint32_t uv_offset, uv1_offset; /* Optional float XY. */
  uint32_t color_offset; /* Optional float RGB. */
  uint32_t tangent_offset; /* Optional float XYZW; generated when 0. */
  uint32_t material_index_offset; /* Optional uint32_t per vertex into the mesh table. */
  uint32_t reserved[2];
} mt_geometry_v4;

typedef struct mt_mesh_v4 {
  uint32_t geometry_index, material_index;
  uint32_t material_table_offset, material_table_count; /* 0 count uses material_index. */
  float world_matrix[16]; /* Column-major affine local-to-world. */
  uint32_t flags; /* Bit 0 hides the entire mesh/batch; other bits must be zero. */
} mt_mesh_v4;

typedef struct mt_material_v4 {
  float base_color[3], roughness, metalness, transmission, ior;
  float emission_color[3], emission_luminance;
  float coat_weight, coat_roughness, opacity;
  uint32_t thin_walled; /* 0 or 1. */
  uint32_t base_texture, normal_texture, metallic_roughness_texture, emissive_texture;
  uint32_t extension_count, extension_offset; /* mt_material_extension_v4 array. */
  uint32_t graph_offset; /* v8: optional mt_material_graph_v8; 0 uses constants/maps. Must be 0 in v5–v7. */
  uint32_t reserved[2];
} mt_material_v4;

typedef struct mt_material_extension_v4 {
  uint32_t id; /* enum mt_material_property */
  union { float f[3]; uint32_t u[3]; } value; /* Unused components zero. */
} mt_material_extension_v4;

typedef struct mt_texture_v4 {
  uint32_t width, height;
  uint32_t storage; /* MT_TEXTURE_STORAGE_* */
  uint32_t pixel_offset; /* RGBA8 words or RGBA32F floats, row-major. */
  uint32_t flip_y, uv_channel; /* 0 or 1. */
  float uv_scale[2], uv_offset[2];
  uint32_t wrap_s, wrap_t; /* MT_TEXTURE_WRAP_*, independently per axis; default repeat. */
  uint32_t udim; /* v7: 0 ordinary image, 1 sparse 10×10 tile grid. */
} mt_texture_v4;

typedef struct mt_light_v4 {
  uint32_t type; /* MT_LIGHT_TYPE_* */
  float color[3], intensity;
  float size_or_radius; /* Rect width, sphere/spot radius, or directional angular diameter in radians (v6+, zero for sharp shadows). */
  float height_or_inner_angle; /* Rect height, spot inner angle in degrees. */
  float spread_or_outer_angle; /* Rect spread, spot outer angle in degrees. */
  uint32_t texture_plus_one; /* Rect lights only; 0 = none. */
  uint32_t ies_offset, ies_bytes; /* Spot lights only; LM-63 text, byte length. */
  uint32_t reserved;
  float world_matrix[16];
  float radius; /* Disk/cylinder radius; zero for v5-compatible light types. */
  float length; /* Cylinder length; zero for other light types. */
  uint32_t normalize; /* Disk/cylinder area normalization, 0 or 1. */
  uint32_t treat_as_line; /* Cylinder hint, 0 or 1; ignored by MuTracer. */
} mt_light_v4;

typedef struct mt_camera_v4 {
  uint32_t projection; /* MT_CAMERA_PROJECTION_* */
  float fov; /* Vertical, degrees. */
  float near_clip, far_clip, left, right, bottom, top, zoom;
  float f_stop, focus_distance, sensor_height, meters_per_unit;
  uint32_t reserved[3];
  float world_matrix[16]; /* Camera-to-world; the camera looks down -Z. */
} mt_camera_v4;

typedef struct mt_batch_v4 {
  uint32_t count; /* MT_BATCH_ORDINARY_MESH, 0 (empty) or instance count. */
  uint32_t transforms_offset; /* count column-major float[16] local matrices. */
  uint32_t colors_offset; /* Optional count float RGB multipliers. */
  uint32_t reserved;
} mt_batch_v4;

/* Compile-time agreement between the structs and mutracer-layout.h. */
#if defined(__cplusplus) && __cplusplus >= 201103L
#define MT_SCENE_ASSERT(name, test) static_assert(test, #name)
#elif defined(__STDC_VERSION__) && __STDC_VERSION__ >= 201112L
#define MT_SCENE_ASSERT(name, test) _Static_assert(test, #name)
#else
#define MT_SCENE_ASSERT(name, test) typedef char mt_scene_assert_##name[(test) ? 1 : -1]
#endif
#define MT_SCENE_FIELD(type, field, word) (offsetof(type, field) == (word) * MT_WORD_BYTES)
MT_SCENE_ASSERT(header_size, sizeof(mt_scene_header_v4) == MT_HEADER_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(header_background, MT_SCENE_FIELD(mt_scene_header_v4, background_color, MT_HEADER_BACKGROUND_COLOR));
MT_SCENE_ASSERT(header_volumes, MT_SCENE_FIELD(mt_scene_header_v4, volumes_offset, MT_HEADER_VOLUMES));
MT_SCENE_ASSERT(volume_size, sizeof(mt_volume) == MT_VOLUME_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(volume_min, MT_SCENE_FIELD(mt_volume, min, MT_VOLUME_MIN));
MT_SCENE_ASSERT(volume_max, MT_SCENE_FIELD(mt_volume, max, MT_VOLUME_MAX));
MT_SCENE_ASSERT(volume_color, MT_SCENE_FIELD(mt_volume, color, MT_VOLUME_COLOR));
MT_SCENE_ASSERT(volume_density, MT_SCENE_FIELD(mt_volume, density, MT_VOLUME_DENSITY));
MT_SCENE_ASSERT(volume_anisotropy, MT_SCENE_FIELD(mt_volume, anisotropy, MT_VOLUME_ANISOTROPY));
MT_SCENE_ASSERT(volume_shape, MT_SCENE_FIELD(mt_volume, shape, MT_VOLUME_SHAPE));
MT_SCENE_ASSERT(volume_has_transform, MT_SCENE_FIELD(mt_volume, has_transform, MT_VOLUME_HAS_TRANSFORM));
MT_SCENE_ASSERT(volume_transform, MT_SCENE_FIELD(mt_volume, transform, MT_VOLUME_TRANSFORM));
MT_SCENE_ASSERT(volume_height_falloff, MT_SCENE_FIELD(mt_volume, height_falloff, MT_VOLUME_HEIGHT_FALLOFF));
MT_SCENE_ASSERT(volume_has_base_height, MT_SCENE_FIELD(mt_volume, has_base_height, MT_VOLUME_HAS_BASE_HEIGHT));
MT_SCENE_ASSERT(volume_base_height, MT_SCENE_FIELD(mt_volume, base_height, MT_VOLUME_BASE_HEIGHT));
MT_SCENE_ASSERT(volume_edge_fade, MT_SCENE_FIELD(mt_volume, edge_fade, MT_VOLUME_EDGE_FADE));
MT_SCENE_ASSERT(volume_has_noise, MT_SCENE_FIELD(mt_volume, has_noise, MT_VOLUME_HAS_NOISE));
MT_SCENE_ASSERT(volume_noise_size, MT_SCENE_FIELD(mt_volume, size, MT_VOLUME_SIZE));
MT_SCENE_ASSERT(volume_octaves, MT_SCENE_FIELD(mt_volume, octaves, MT_VOLUME_OCTAVES));
MT_SCENE_ASSERT(volume_coverage, MT_SCENE_FIELD(mt_volume, coverage, MT_VOLUME_COVERAGE));
MT_SCENE_ASSERT(volume_softness, MT_SCENE_FIELD(mt_volume, softness, MT_VOLUME_SOFTNESS));
MT_SCENE_ASSERT(volume_offset, MT_SCENE_FIELD(mt_volume, offset, MT_VOLUME_OFFSET));
MT_SCENE_ASSERT(volume_warp, MT_SCENE_FIELD(mt_volume, warp, MT_VOLUME_WARP));
MT_SCENE_ASSERT(volume_reserved, MT_SCENE_FIELD(mt_volume, reserved, MT_VOLUME_RESERVED));
MT_SCENE_ASSERT(volume_table_count, MT_SCENE_FIELD(mt_volume_table, count, MT_VOLUME_TABLE_COUNT));
MT_SCENE_ASSERT(volume_table_data, MT_SCENE_FIELD(mt_volume_table, boxes, MT_VOLUME_TABLE_DATA));
MT_SCENE_ASSERT(volume_table_size, sizeof(mt_volume_table) == MT_VOLUME_TABLE_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(header_batch, MT_SCENE_FIELD(mt_scene_header_v4, batch_offset, MT_HEADER_BATCH_OFFSET));
MT_SCENE_ASSERT(geometry_size, sizeof(mt_geometry_v4) == MT_GEOMETRY_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(geometry_material_index, MT_SCENE_FIELD(mt_geometry_v4, material_index_offset, MT_GEOMETRY_MATERIAL_INDEX));
MT_SCENE_ASSERT(mesh_size, sizeof(mt_mesh_v4) == MT_MESH_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(mesh_flags, MT_SCENE_FIELD(mt_mesh_v4, flags, MT_MESH_FLAGS));
MT_SCENE_ASSERT(mesh_transform, MT_SCENE_FIELD(mt_mesh_v4, world_matrix, MT_MESH_TRANSFORM));
MT_SCENE_ASSERT(material_size, sizeof(mt_material_v4) == MT_MATERIAL_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(material_thin_walled, MT_SCENE_FIELD(mt_material_v4, thin_walled, MT_MATERIAL_THIN_WALLED));
MT_SCENE_ASSERT(material_extensions, MT_SCENE_FIELD(mt_material_v4, extension_offset, MT_MATERIAL_EXTENSION_OFFSET));
MT_SCENE_ASSERT(extension_size, sizeof(mt_material_extension_v4) == MT_EXTENSION_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(texture_size, sizeof(mt_texture_v4) == MT_TEXTURE_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(texture_uv_offset, MT_SCENE_FIELD(mt_texture_v4, uv_offset, MT_TEXTURE_UV_OFFSET));
MT_SCENE_ASSERT(texture_wrap_s, MT_SCENE_FIELD(mt_texture_v4, wrap_s, MT_TEXTURE_WRAP_S));
MT_SCENE_ASSERT(texture_wrap_t, MT_SCENE_FIELD(mt_texture_v4, wrap_t, MT_TEXTURE_WRAP_T));
MT_SCENE_ASSERT(light_size, sizeof(mt_light_v4) == MT_LIGHT_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(light_ies, MT_SCENE_FIELD(mt_light_v4, ies_bytes, MT_LIGHT_IES_BYTES));
MT_SCENE_ASSERT(light_transform, MT_SCENE_FIELD(mt_light_v4, world_matrix, MT_LIGHT_TRANSFORM));
MT_SCENE_ASSERT(camera_size, sizeof(mt_camera_v4) == MT_CAMERA_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(camera_units, MT_SCENE_FIELD(mt_camera_v4, meters_per_unit, MT_CAMERA_METERS_PER_UNIT));
MT_SCENE_ASSERT(camera_transform, MT_SCENE_FIELD(mt_camera_v4, world_matrix, MT_CAMERA_TRANSFORM));
MT_SCENE_ASSERT(batch_size, sizeof(mt_batch_v4) == MT_BATCH_WORDS * MT_WORD_BYTES);
MT_SCENE_ASSERT(batch_colors, MT_SCENE_FIELD(mt_batch_v4, colors_offset, MT_BATCH_COLORS));
#undef MT_SCENE_FIELD
#undef MT_SCENE_ASSERT
#endif
