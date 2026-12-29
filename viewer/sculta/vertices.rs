// Compiled inside Sculta 0.6.0's export module (MIT, see viewer/LICENSES/Sculta-MIT.txt).
// Reuse its Y-up packing and material slots without serializing a glTF container.
pub fn sketch_vertices(mesh: &PolyMesh, unit: Unit) -> Result<Vec<u8>, String> {
    let primitives = pack_glb_primitives(mesh, true, unit.meters_per_unit());
    if primitives.is_empty() {
        return Err("No renderable triangles".into());
    }
    let mut output = Vec::new();
    for part in primitives {
        let count = part.positions.len();
        if part.normals.len() != count || !(part.uvs.is_empty() || part.uvs.len() == count) {
            return Err("Incomplete Sculta attributes".into());
        }
        // Each record is word-aligned. The last record ends at the buffer boundary.
        push_le_u32_slice(
            &mut output,
            &[
                part.gid as u32,
                count as u32,
                part.uvs.len() as u32,
                part.indices.len() as u32,
            ],
        );
        extend_le_f32_arrays(&mut output, &part.positions);
        extend_le_f32_arrays(&mut output, &part.normals);
        extend_le_f32_arrays(&mut output, &part.uvs);
        push_le_u32_slice(&mut output, &part.indices);
    }
    Ok(output)
}
