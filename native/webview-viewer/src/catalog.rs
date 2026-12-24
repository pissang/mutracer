//! Fixed catalog endpoints available to the embedded viewer.
use super::*;
use std::io::Read;
pub fn response(path: &str) -> wry::http::Response<Cow<'static, [u8]>> {
    let result = (|| -> Result<(String, Vec<u8>)> {
        ensure!(path.starts_with("/api/gpuopen/"), "Unknown catalog path");
        let url = format!(
            "https://api.matlib.gpuopen.com/api/{}",
            path.strip_prefix("/api/gpuopen/").unwrap()
        );
        let config = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(120)))
            .build();
        let agent: ureq::Agent = config.into();
        let mut response = agent.get(&url).call()?;
        let kind = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let mut bytes = Vec::new();
        response.body_mut().as_reader().read_to_end(&mut bytes)?;
        Ok((kind, bytes))
    })();
    match result {
        Ok((kind, bytes)) => wry::http::Response::builder()
            .header("Content-Type", kind)
            .body(Cow::Owned(bytes))
            .unwrap(),
        Err(error) => wry::http::Response::builder()
            .status(502)
            .body(Cow::Owned(error.to_string().into_bytes()))
            .unwrap(),
    }
}

// Module code runs with IPC privileges. Only serve reviewed files from an
// immutable tree. Never accept a URL, a revision or redirects from the caller.
fn module_url(name: &str) -> Result<String> {
    let manifest: Value = serde_json::from_str(include_str!(
        "../../../viewer/src/engine/nativeSketches.json"
    ))?;
    ensure!(
        manifest["modules"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry == name),
        "Unknown sketch module"
    );
    let revision = manifest["revisions"][name]
        .as_str()
        .unwrap_or_else(|| manifest["revision"].as_str().unwrap());
    let (prefix, suffix) = manifest["sourceTemplate"]
        .as_str()
        .and_then(|template| template.split_once("{revision}"))
        .context("Invalid sketch source template")?;
    Ok(format!("{prefix}{revision}{suffix}{name}"))
}

pub fn sketch(name: &str) -> wry::http::Response<Cow<'static, [u8]>> {
    let fetch = || -> Result<Vec<u8>> {
        let url = module_url(name)?;
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(60)))
            .build()
            .into();
        let mut response = agent.get(url).call()?;
        ensure!(response.status() == 200, "Unexpected sketch response");
        Ok(response.body_mut().read_to_vec()?)
    };
    let builder = wry::http::Response::builder()
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store");
    match fetch() {
        Ok(bytes) => builder
            .header("Content-Type", "text/javascript")
            .body(Cow::Owned(bytes))
            .unwrap(),
        Err(error) => {
            eprintln!("Sketch module: {error}");
            builder
                .status(502)
                .body(Cow::Borrowed(&b"Sketch unavailable"[..]))
                .unwrap()
        }
    }
}

#[test]
fn only_pinned_sketch_modules_are_executable() {
    let url = module_url("night-desk/night-desk.mjs").unwrap();
    let base = url
        .strip_suffix("/sources/night-desk/night-desk.mjs")
        .unwrap();
    let revision = base.rsplit('/').next().unwrap();
    assert!(revision.len() == 40 && revision.bytes().all(|b| b.is_ascii_hexdigit()));
    for path in [
        "../night-desk/night-desk.mjs",
        "https://example.org/a.mjs",
        "night-desk/editor.webp",
        "other.mjs",
    ] {
        assert!(module_url(path).is_err());
    }
}
