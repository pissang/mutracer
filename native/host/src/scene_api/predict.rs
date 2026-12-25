use super::*;

/// Predicts the commit kind of `next` over `previous`; with `changes`, only the
/// listed records can differ.
pub(crate) fn predict_with(previous: &[u8], next: &[u8], changes: Option<&Changes>) -> CommitKind {
    predict_with_hints(previous, next, changes, &[])
}

pub(crate) fn textures_unchanged(next: &[u8], hints: &[u8]) -> bool {
    let word = |index: usize| {
        u32::from_le_bytes(next[index * 4..index * 4 + 4].try_into().unwrap()) as usize
    };
    let geometries = word(h::GEOMETRY_COUNT);
    let textures = word(h::TEXTURE_COUNT);
    hints.len() == geometries + textures && hints[geometries..].iter().all(|&v| v == 1)
}

pub(crate) fn predict_with_hints(
    previous: &[u8],
    next: &[u8],
    changes: Option<&Changes>,
    hints: &[u8],
) -> CommitKind {
    fn aligned(bytes: &[u8]) -> std::borrow::Cow<'_, [u32]> {
        match bytemuck::try_cast_slice(bytes) {
            Ok(words) => std::borrow::Cow::Borrowed(words),
            Err(_) => std::borrow::Cow::Owned(bytemuck::pod_collect_to_vec::<u8, u32>(bytes)),
        }
    }
    let a = aligned(previous);
    let b = aligned(next);
    let textures_unchanged = changes.is_some() || textures_unchanged(next, hints);
    if a[h::MATERIAL_COUNT] != b[h::MATERIAL_COUNT] || a[h::GEOMETRY_COUNT] > b[h::GEOMETRY_COUNT] {
        return CommitKind::Full;
    }
    let geometry_append = b[h::GEOMETRY_COUNT] > a[h::GEOMETRY_COUNT];
    if geometry_append {
        let old_geometry_count = a[h::GEOMETRY_COUNT] as usize;
        let old_mesh_count = a[h::MESH_COUNT] as usize;
        let new_mesh_count = b[h::MESH_COUNT] as usize;
        if new_mesh_count <= old_mesh_count || a[h::TEXTURE_COUNT] != b[h::TEXTURE_COUNT] {
            return CommitKind::Full;
        }
        if let Some(changes) = changes {
            if !changes.materials.is_empty()
                || changes.geometries.iter().any(|&i| i < old_geometry_count)
                || changes.meshes.iter().any(|&i| i < old_mesh_count)
            {
                return CommitKind::Full;
            }
        }
        // Existing geometry and mesh records must remain semantically identical.
        for i in 0..old_geometry_count {
            if crate::commit_plan::geometry_unchanged_payload(
                bytemuck::cast_slice(&a),
                bytemuck::cast_slice(&b),
                i,
            ) != Some(true)
            {
                return CommitKind::Full;
            }
        }
        let mut referenced_append = false;
        let mut referenced_geometries =
            vec![false; b[h::GEOMETRY_COUNT] as usize - old_geometry_count];
        for i in 0..new_mesh_count {
            let mo = b[h::MESH_OFFSET] as usize + i * m::WORDS;
            let geometry = b[mo + m::GEOMETRY] as usize;
            if geometry >= old_geometry_count {
                referenced_append = true;
                referenced_geometries[geometry - old_geometry_count] = true;
                let material_count = b[mo + m::MATERIAL_COUNT];
                if i < old_mesh_count || material_count > 1 {
                    return CommitKind::Full;
                }
                let material_index = if material_count == 0 {
                    b[mo + crate::layout::mesh::MATERIAL] as usize
                } else {
                    let table = b[mo + m::MATERIAL_TABLE] as usize;
                    b[table] as usize
                };
                let material = b[h::MATERIAL_OFFSET] as usize
                    + material_index * crate::layout::material::WORDS;
                let ext = b[material + crate::layout::material::EXTENSION_OFFSET] as usize;
                let ext_count = b[material + crate::layout::material::EXTENSION_COUNT] as usize;
                for e in 0..ext_count {
                    let x = ext + e * crate::layout::extension::WORDS;
                    if b[x + crate::layout::extension::ID] == 59 {
                        if b[x + crate::layout::extension::X] != u32::MAX {
                            return CommitKind::Full;
                        }
                    }
                }
            } else if i >= old_mesh_count {
                return CommitKind::Full;
            }
        }
        for i in old_geometry_count..b[h::GEOMETRY_COUNT] as usize {
            let go = b[h::GEOMETRY_OFFSET] as usize + i * crate::layout::geometry::WORDS;
            if b[go + crate::layout::geometry::MATERIAL_INDEX] != 0 {
                return CommitKind::Full;
            }
        }
        if !referenced_append || referenced_geometries.iter().any(|used| !used) {
            return CommitKind::Full;
        }
        let sync = crate::scene::SceneSync {
            meshes: 2,
            lights: true,
            background: true,
            camera: true,
            resolution: false,
            quality: false,
            visibility: vec![],
            transforms: vec![],
            colors: vec![],
            geometries: (old_geometry_count..b[h::GEOMETRY_COUNT] as usize).collect(),
            materials: vec![],
        };
        return if crate::commit_plan::plan_with(previous, next, &sync, true, textures_unchanged)
            .is_some()
        {
            CommitKind::Incremental
        } else {
            CommitKind::Full
        };
    }
    if a[h::MESH_COUNT] != b[h::MESH_COUNT] {
        return CommitKind::Incremental;
    }
    let n = b[h::MESH_COUNT] as usize;
    // Changed records keep their identities; otherwise every mesh is a candidate.
    let meshes: Vec<usize> = match changes {
        Some(c) => c.meshes.iter().copied().collect(),
        None => (0..n).collect(),
    };
    let mut structural = false;
    for &i in &meshes {
        let ao = a[h::MESH_OFFSET] as usize + i * m::WORDS;
        let bo = b[h::MESH_OFFSET] as usize + i * m::WORDS;
        if a[ao..ao + 4] != b[bo..bo + 4] {
            structural = true;
        }
    }
    let mut colors = Vec::new();
    for &i in &meshes {
        let (aa, bb) = (a[h::BATCH_OFFSET] as usize, b[h::BATCH_OFFSET] as usize);
        if (aa == 0) != (bb == 0) {
            structural = true;
            continue;
        }
        if aa != 0 {
            let ao = aa + i * crate::layout::batch::WORDS;
            let bo = bb + i * crate::layout::batch::WORDS;
            if a[ao] != b[bo] {
                structural = true;
                continue;
            }
            if b[bo] != u32::MAX {
                let (ac, bc) = (a[ao + 2] as usize, b[bo + 2] as usize);
                let count = b[bo] as usize * 3;
                if (ac == 0) != (bc == 0) {
                    structural = true;
                } else if ac != 0 && a[ac..ac + count] != b[bc..bc + count] {
                    colors.push(i);
                }
            }
        }
    }
    let sync = crate::scene::SceneSync {
        meshes: if structural { 2 } else { 1 },
        lights: true,
        background: true,
        camera: true,
        resolution: false,
        quality: false,
        visibility: meshes
            .iter()
            .copied()
            .filter(|&i| {
                a[a[h::MESH_OFFSET] as usize + i * m::WORDS + m::FLAGS]
                    != b[b[h::MESH_OFFSET] as usize + i * m::WORDS + m::FLAGS]
            })
            .collect(),
        transforms: meshes,
        colors,
        geometries: match changes {
            Some(c) => c.geometries.iter().copied().collect(),
            None => (0..b[h::GEOMETRY_COUNT] as usize)
                .filter(|&i| hints.get(i) != Some(&1))
                .collect(),
        },
        materials: match changes {
            Some(c) => c.materials.iter().copied().collect(),
            None => (0..b[h::MATERIAL_COUNT] as usize).collect(),
        },
    };
    if (textures_unchanged || !crate::commit_plan::displacement_map_changed(previous, next))
        && crate::commit_plan::plan_with(previous, next, &sync, true, textures_unchanged).is_some()
    {
        CommitKind::Incremental
    } else {
        CommitKind::Full
    }
}
