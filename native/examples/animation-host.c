/* Four frames of OIDN 3 export with a camera cut. Link against mutracer. */
#include "mutracer-engine.h"
#include "mutracer-scene-builder.h"
#include <stdio.h>

#define CHECK(call) do { if ((call) != MT_OK) { \
    fprintf(stderr, "%s: %s\n", #call, error); goto cleanup; } } while (0)

int main(void) {
    char error[1024] = "";
    mt_engine engine = 0;
    mt_render render = 0;
    int active = 0, result = 1;
    mt_scene_builder builder;
    mt_scene_builder_init(&builder);
    const float positions[] = {-0.7f,-0.5f,0, 0.7f,-0.5f,0, 0,0.5f,0};
    const uint32_t indices[] = {0,1,2};
    mt_geometry_v4 geometry = {0};
    geometry.vertex_count = geometry.index_count = 3;
    geometry.position_offset = mt_scene_builder_append(&builder, positions, sizeof positions);
    geometry.index_offset = mt_scene_builder_append(&builder, indices, sizeof indices);
    mt_mesh_v4 mesh = {0};
    mt_scene_identity(mesh.world_matrix);
    mt_material_v4 card = mt_material_v4_default();
    card.emission_color[0] = card.emission_luminance = 1;
    mt_camera_v4 camera = mt_camera_v4_default();
    mt_scene_header_v4 header = {0};
    header.width = 96;
    header.height = 64;
    header.geometry_count = header.mesh_count = header.material_count = 1;
    header.geometry_offset = mt_scene_builder_append(&builder, &geometry, sizeof geometry);
    header.mesh_offset = mt_scene_builder_append(&builder, &mesh, sizeof mesh);
    header.material_offset = mt_scene_builder_append(&builder, &card, sizeof card);
    header.camera_offset = mt_scene_builder_append(&builder, &camera, sizeof camera);
    size_t bytes = mt_scene_builder_finish(&builder, &header);
    if (!bytes) goto cleanup;

    mt_engine_options device;
    mt_render_options options;
    mt_converge_options converge;
    CHECK(mt_engine_options_default(&device));
    CHECK(mt_render_options_default(&options));
    CHECK(mt_converge_options_default(1, &converge));
    options.width = header.width;
    options.height = header.height;
    CHECK(mt_engine_create(&device, &engine, error, sizeof error));
    CHECK(mt_engine_set_scene(engine, mt_scene_builder_bytes(&builder), bytes, error, sizeof error));
    CHECK(mt_render_create(engine, &options, &render, error, sizeof error));
    CHECK(mt_render_begin_oidn3_temporal(render, NULL, 0, 0, error, sizeof error));
    active = 1;
    for (uint32_t i = 0; i < 4; i++) {
        const float eye[] = {0.1f * i, 0, i < 2 ? 2 : 3}, target[] = {0,0,0};
        mt_scene_look_at(camera.world_matrix, eye, target);
        uint32_t changed, samples, index;
        CHECK(mt_engine_set_camera(engine, &camera, error, sizeof error));
        CHECK(mt_engine_update(engine, &changed, error, sizeof error));
        if (i == 2) CHECK(mt_render_reset_temporal_history(render, error, sizeof error));
        CHECK(mt_render_converge(render, &converge, &samples, error, sizeof error));
        CHECK(mt_render_push_oidn3_temporal(render, &index, error, sizeof error));
        float pixels[96 * 64 * 4];
        size_t written;
        CHECK(mt_render_read_pixels(render, MT_IMAGE_DENOISED, pixels, sizeof pixels, &written, error, sizeof error));
        if (index != i || written != sizeof pixels) goto cleanup;
        printf("frame %u center red %.3f\n", index, pixels[(32 * 96 + 48) * 4]);
    }
    result = 0;
cleanup:
    if (active && mt_render_end_oidn3_temporal(render, error, sizeof error)) result = 1;
    if (render && mt_render_destroy(render, error, sizeof error)) result = 1;
    if (engine && mt_engine_destroy(engine, error, sizeof error)) result = 1;
    mt_scene_builder_free(&builder);
    return result;
}
