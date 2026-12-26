use crate::{render_settings::RenderOptions, scene::MaterialGraphTarget};
use mutracer_native::api::MaterialGraphDiagnostic;
use serde::Serialize;
use serde_json::json;
use std::collections::HashSet;

const CAUSTIC_GRAPH_MESSAGE: &str = "Material graphs currently use the constant material fallback with light tracing or photon mapping.";
const CAUSTIC_GRAPH_HINT: &str = "Disable lightTracing and photonMapping, or replace graph-driven inputs with constant values or supported texture slots.";

#[derive(Clone, Debug, Hash, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Warning {
    pub code: String,
    pub pointer: String,
    pub message: String,
    pub hint: String,
}

pub fn preview_risk(settings: crate::run::Settings, pointer: &str) -> Option<Warning> {
    (settings.denoise == crate::shot::Denoise::Oidn3Temporal && caustics_enabled(settings.render))
        .then(|| Warning {
            code: "temporal-caustics".into(),
            pointer: format!("{pointer}/render/caustics"),
            message: "OIDN 3 may lose moving caustic highlights.".into(),
            hint: "Compare the same frames with --denoise temporal at the same spp.".into(),
        })
}

fn from_diagnostic(
    diagnostic: &MaterialGraphDiagnostic,
    target: Option<&MaterialGraphTarget>,
) -> Warning {
    let mut message = diagnostic.message.clone();
    if let Some(target) = target {
        message.push_str(&format!(
            " Affected object {:?}, material {:?}.",
            target.object_name, target.material_name
        ));
    } else if diagnostic.material_id != 0 {
        message.push_str(&format!(" Material ID {}.", diagnostic.material_id));
    }
    if !diagnostic.node.is_empty() {
        message.push_str(&format!(" Node {:?}.", diagnostic.node));
    }
    if !diagnostic.port.is_empty() {
        message.push_str(&format!(" Port {:?}.", diagnostic.port));
    }
    Warning {
        code: diagnostic.code.clone(),
        pointer: target.map_or_else(String::new, |target| target.pointer.clone()),
        message,
        hint: if diagnostic.code == "unsupported-transport" {
            CAUSTIC_GRAPH_HINT.into()
        } else {
            "Replace the unsupported graph input with a supported material value or texture slot."
                .into()
        },
    }
}

pub fn material_graph_warnings(
    diagnostics: &[MaterialGraphDiagnostic],
    targets: &[MaterialGraphTarget],
) -> Vec<Warning> {
    let mut seen = HashSet::new();
    let mut warnings = Vec::new();
    for diagnostic in diagnostics {
        let matched = targets
            .iter()
            .filter(|target| {
                diagnostic.material_id == 0 || target.material_id == diagnostic.material_id
            })
            .collect::<Vec<_>>();
        if matched.is_empty() {
            let warning = from_diagnostic(diagnostic, None);
            if seen.insert(warning.clone()) {
                warnings.push(warning);
            }
        } else {
            for target in matched {
                let warning = from_diagnostic(diagnostic, Some(target));
                if seen.insert(warning.clone()) {
                    warnings.push(warning);
                }
            }
        }
    }
    warnings
}

pub fn predicted_caustic_graph_warnings(targets: &[MaterialGraphTarget]) -> Vec<Warning> {
    if targets.is_empty() {
        return Vec::new();
    }
    let diagnostic = MaterialGraphDiagnostic {
        code: "unsupported-transport".into(),
        message: CAUSTIC_GRAPH_MESSAGE.into(),
        material_id: 0,
        node: String::new(),
        port: String::new(),
    };
    material_graph_warnings(&[diagnostic], targets)
}

pub fn descriptor_material_graph_targets(bytes: &[u8]) -> Vec<MaterialGraphTarget> {
    use mutracer_native::layout::{header as h, material as m, mesh};
    if bytes.len() % 4 != 0 {
        return Vec::new();
    }
    let len = bytes.len() / 4;
    let word = |index: usize| bytes.get(index * 4..index * 4 + 4)
        .map(|data| u32::from_le_bytes(data.try_into().unwrap()) as usize);
    if len < h::WORDS || word(h::VERSION) != Some(mutracer_native::layout::version::SCENE) {
        return Vec::new();
    }
    let (
        Some(mesh_count),
        Some(scene_material_count),
        Some(mesh_offset),
        Some(material_offset),
        Some(mesh_ids_offset),
        Some(material_ids_offset),
    ) = (word(h::MESH_COUNT), word(h::MATERIAL_COUNT), word(h::MESH_OFFSET), word(h::MATERIAL_OFFSET), word(h::MESH_AOV_IDS), word(h::MATERIAL_AOV_IDS))
    else {
        return Vec::new();
    };
    if mesh_offset
        .checked_add(mesh_count.saturating_mul(mesh::WORDS))
        .is_none_or(|end| end > len)
        || material_offset
            .checked_add(scene_material_count.saturating_mul(m::WORDS))
            .is_none_or(|end| end > len)
        || mesh_ids_offset
            .checked_add(mesh_count)
            .is_none_or(|end| end > len)
        || material_ids_offset
            .checked_add(scene_material_count)
            .is_none_or(|end| end > len)
    {
        return Vec::new();
    }
    let graph_materials = (0..scene_material_count)
        .filter(|index| word(material_offset + index * m::WORDS + m::GRAPH) != Some(0))
        .collect::<HashSet<_>>();
    if graph_materials.is_empty() { return Vec::new(); }
    let mut targets = Vec::new();
    for mesh_index in 0..mesh_count {
        let start = mesh_offset + mesh_index * mesh::WORDS;
        let mesh_aov_id = word(mesh_ids_offset + mesh_index).unwrap();
        let mesh_material_count = word(start + mesh::MATERIAL_COUNT).unwrap();
        let table = word(start + mesh::MATERIAL_TABLE).unwrap();
        let mut material_indices = vec![word(start + mesh::MATERIAL).unwrap()];
        if mesh_material_count > 0 {
            let Some(end) = table
                .checked_add(mesh_material_count)
                .filter(|end| *end <= len)
            else {
                continue;
            };
            material_indices.extend((table..end).map(|i| word(i).unwrap()));
        }
        material_indices.sort_unstable();
        material_indices.dedup();
        for material_index in material_indices {
            if material_index >= scene_material_count {
                continue;
            }
            if graph_materials.contains(&material_index) {
                let material_id = word(material_ids_offset + material_index).unwrap() as u32;
                targets.push(MaterialGraphTarget {
                    material_id,
                    object_name: format!("mesh index {mesh_index} (AOV ID {mesh_aov_id})"),
                    material_name: format!("material AOV ID {material_id}"),
                    pointer: String::new(),
                });
            }
        }
    }
    targets
}

pub fn emit_file(warnings: impl IntoIterator<Item = Warning>, seen: &mut HashSet<Warning>) {
    for warning in warnings {
        if seen.insert(warning.clone()) {
            crate::progress(json!({
                "event": "warning",
                "code": warning.code,
                "pointer": warning.pointer,
                "message": warning.message,
                "hint": warning.hint,
            }));
        }
    }
}

pub fn caustics_enabled(render: RenderOptions) -> bool {
    render.has_caustic_transport()
}

pub fn deprecated_field(pointer: &str, replacement: &str) -> Warning {
    Warning {
        code: "deprecated-field".into(),
        pointer: pointer.into(),
        message: "Deprecated field.".into(),
        hint: replacement.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(material_id: u32, object_name: &str) -> MaterialGraphTarget {
        MaterialGraphTarget {
            material_id,
            object_name: object_name.into(),
            material_name: format!("{object_name} material"),
            pointer: "/objects/0/material".into(),
        }
    }

    #[test]
    fn predicts_caustic_graph_fallback_once_per_affected_object() {
        let targets = [target(7, "Tablecloth"), target(9, "Wallpaper")];
        let warnings = predicted_caustic_graph_warnings(&targets);
        assert_eq!(warnings.len(), 2);
        assert!(
            warnings
                .iter()
                .all(|warning| warning.code == "unsupported-transport")
        );
        assert!(
            warnings
                .iter()
                .all(|warning| warning.pointer == "/objects/0/material")
        );
        assert!(
            warnings
                .iter()
                .all(|warning| warning.hint.contains("Disable lightTracing"))
        );
        assert!(warnings[0].message.contains("Tablecloth"));
        assert!(warnings[1].message.contains("Wallpaper"));
        assert!(predicted_caustic_graph_warnings(&[]).is_empty());
    }

    #[test]
    fn matches_material_diagnostics_and_deduplicates_repeated_render_entries() {
        let targets = [target(7, "Tablecloth")];
        let diagnostic = MaterialGraphDiagnostic {
            code: "unsupported-transport".into(),
            message: CAUSTIC_GRAPH_MESSAGE.into(),
            material_id: 7,
            node: String::new(),
            port: String::new(),
        };
        let warnings = material_graph_warnings(&[diagnostic.clone(), diagnostic], &targets);
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].pointer, "/objects/0/material");
    }

    #[test]
    fn extracts_graph_material_ids_and_mesh_indices_from_descriptors() {
        const MATERIAL_GRAPH: usize = 21;
        let mut words = vec![0; 220];
        words[0] = mutracer_native::layout::version::SCENE as u32;
        words[5] = 1;
        words[6] = 1;
        words[10] = 32;
        words[11] = 53;
        words[24] = 100;
        words[25] = 101;
        words[32 + 1] = 0;
        words[32 + 2] = 140;
        words[32 + 3] = 1;
        words[53 + MATERIAL_GRAPH] = 180;
        words[100] = 44;
        words[101] = 55;
        words[140] = 0;
        let targets = descriptor_material_graph_targets(
            &words
                .iter()
                .flat_map(|word| (*word as u32).to_le_bytes())
                .collect::<Vec<_>>(),
        );
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].material_id, 55);
        assert_eq!(targets[0].object_name, "mesh index 0 (AOV ID 44)");
        assert!(targets[0].pointer.is_empty());
    }
}
