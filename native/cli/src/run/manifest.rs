use super::*;
use std::io;

pub(super) fn verify_manifest(
    directory: &Path,
    manifest: &serde_json::Value,
    create: bool,
) -> Result<()> {
    verify(directory, "manifest.json", manifest, create)
}

// Budget and device limits can select a different plan on a later attempt,
// even though the requested settings in the job manifest have not changed.
pub(super) fn verify_window(directory: &Path, selected: &serde_json::Value) -> Result<()> {
    lifetime::publish(|| verify(directory, "temporal-plan.json", selected, true))
}

fn verify(directory: &Path, name: &str, manifest: &serde_json::Value, create: bool) -> Result<()> {
    let path = directory.join(name);
    match fs::read(&path) {
        Ok(bytes) => {
            if serde_json::from_slice::<serde_json::Value>(&bytes)
                .ok()
                .as_ref()
                != Some(manifest)
            {
                return Err(Error::validation(
                    "/output/manifest",
                    format!("{} describes a different render job", path.display()),
                    "Use a new frame directory for changed shots, assets or render settings.",
                ));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound && create => {
            if fs::read_dir(directory)
                .map_err(|e| encode::failure(e.to_string()))?
                .any(|entry| {
                    entry.map_or(true, |entry| {
                        entry
                            .path()
                            .extension()
                            .is_some_and(|ext| ext == "png" || ext == "exr")
                    })
                })
            {
                return Err(Error::validation(
                    "/output/manifest",
                    format!("Frame directory contains images without {name}"),
                    "Use a fresh frame directory.",
                ));
            }
            let mut bytes = serde_json::to_vec_pretty(manifest).unwrap();
            bytes.push(b'\n');
            encode::atomic_bytes(&path, |file| file.write_all(&bytes))
                .map_err(|e| encode::failure(e.to_string()))?;
        }
        Err(error) => return Err(encode::failure(format!("{}: {error}", path.display()))),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_and_resume_accept_the_written_photon_radius_but_reject_a_change() {
        let job = |radius: f32| {
            let render: RenderOptions = serde_json::from_value(json!({
                "caustics": {"photonMapping": true, "photonMapRadius": radius}
            }))
            .unwrap();
            json!({"settings": {"render": render}})
        };
        for radius in [0.03_f32, 0.11, 0.12] {
            let dir = tempfile::tempdir().unwrap();
            verify_manifest(dir.path(), &job(radius), true).unwrap();
            verify_manifest(dir.path(), &job(radius), false).unwrap();
            verify_manifest(dir.path(), &job(radius), true).unwrap();
            let changed = job(radius.next_up());
            assert_eq!(
                verify_manifest(dir.path(), &changed, true)
                    .unwrap_err()
                    .code,
                2
            );
        }
    }

    #[test]
    fn manifest_reuses_exact_job_and_rejects_changed_settings() {
        let root =
            std::env::temp_dir().join(format!("mutracer-manifest-test-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let original = json!({"version":1,"settings":{"spp":32}});
        let changed = json!({"version":1,"settings":{"spp":8}});
        verify_manifest(&root, &original, true).unwrap();
        verify_manifest(&root, &original, false).unwrap();
        assert_eq!(verify_manifest(&root, &changed, true).unwrap_err().code, 2);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(
                &fs::read(root.join("manifest.json")).unwrap()
            )
            .unwrap(),
            original
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn resume_checks_selected_radii_even_if_the_total_delay_is_unchanged() {
        let root = tempfile::tempdir().unwrap();
        let a = json!({"historyRadius": 2, "postRadius":1, "stabilizationRadius": 4});
        let b = json!({"historyRadius": 4, "postRadius":1, "stabilizationRadius": 2});
        verify_window(root.path(), &a).unwrap();
        fs::write(root.path().join("frame_000001.png"), b"previous").unwrap();
        assert_eq!(verify_window(root.path(), &b).unwrap_err().code, 2);
        verify_window(root.path(), &a).unwrap();
        fs::remove_file(root.path().join("temporal-plan.json")).unwrap();
        assert_eq!(verify_window(root.path(), &a).unwrap_err().code, 2);
    }
}
