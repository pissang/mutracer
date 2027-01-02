//! File locks for output ownership and Metal admission.
use crate::{encode, error::Result};
use std::{fs::File, io, path::Path};

pub(super) fn lock(path: &Path, wait: bool) -> Result<File> {
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|e| encode::failure(e.to_string()))?;
    let locked = if wait {
        file.lock()
    } else {
        file.try_lock().map_err(io::Error::from)
    };
    locked.map_err(|e| encode::failure(format!("Cannot lock {}: {e}", path.display())))?;
    Ok(file)
}

// std::fs::File::lock uses flock on macOS. Use a stable per-user inode,
// independent of the job's cache, working directory and TMPDIR. Closing the
// descriptor releases admission even if the worker exits unexpectedly.
pub(crate) fn gpu_permit() -> Result<Option<File>> {
    #[cfg(target_os = "macos")]
    if std::env::var_os("MUTRACER_METAL_LOCK").as_deref() != Some(std::ffi::OsStr::new("0")) {
        let directory = std::env::home_dir()
            .ok_or_else(|| crate::error::Error::gpu("Missing home directory for Metal lock"))?
            .join("Library/Caches/MuTracer");
        std::fs::create_dir_all(&directory).map_err(crate::temporal::gpu)?;
        return lock(&directory.join("metal.lock"), true).map(Some);
    }
    Ok(None)
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn metal_admission_is_shared_across_jobs_and_can_be_disabled() {
    use std::process::Command;
    const CHILD: &str = "MUTRACER_TEST_LOCK_CHILD";
    if let Some(mode) = std::env::var_os(CHILD) {
        let permit = gpu_permit().unwrap();
        assert_eq!(permit.is_none(), mode == "disabled");
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let run = |mode: &str| {
        Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "run::locks::metal_admission_is_shared_across_jobs_and_can_be_disabled",
            ])
            .env(CHILD, mode)
            .env("HOME", home.path())
            .env(
                "MUTRACER_METAL_LOCK",
                if mode == "disabled" { "0" } else { "1" },
            )
            .spawn()
            .unwrap()
    };
    let dir = home.path().join("Library/Caches/MuTracer");
    std::fs::create_dir_all(&dir).unwrap();
    let guard = lock(&dir.join("metal.lock"), false).unwrap();
    let mut waiting = run("enabled");
    let mut bypass = run("disabled");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while bypass.try_wait().unwrap().is_none() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let enabled = waiting.try_wait().unwrap();
    let disabled = bypass.try_wait().unwrap();
    drop(guard);
    assert!(waiting.wait().unwrap().success());
    assert!(bypass.wait().unwrap().success());
    assert!(enabled.is_none());
    assert!(disabled.is_some_and(|s| s.success()));
}
