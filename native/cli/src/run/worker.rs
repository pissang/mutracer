use crate::{
    error::{Error, Result},
    progress,
};
use serde_json::json;
use std::{
    ffi::OsString,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(super) fn run(deadline: Option<Instant>) -> Result<()> {
    let exe = std::env::current_exe().map_err(|e| Error::gpu(e.to_string()))?;
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    // Reuse the same child configuration for every attempt, including resume.
    let mut command = Command::new(exe);
    command
        .arg("--worker")
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let configured = std::env::var("MUTRACER_GPU_RETRIES")
        .ok()
        .and_then(|n| n.parse::<u32>().ok())
        .unwrap_or(2)
        .min(10);
    for attempt in 0..=configured {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            return Err(Error::budget("Render time budget reached"));
        }
        let mut child = command
            .spawn()
            .map_err(|e| Error::gpu(format!("Cannot start render worker: {e}")))?;
        let parent_pipe = child.stdin.take();
        let stdout = child.stdout.take().expect("piped worker stdout");
        let forward = thread::spawn(move || crate::report::forward(stdout));
        let status = loop {
            if let Some(status) = child.try_wait().map_err(|e| Error::gpu(e.to_string()))? {
                break status;
            }
            if deadline.is_some_and(|d| Instant::now() >= d) {
                drop(parent_pipe);
                let _ = child.wait();
                let _ = forward.join();
                return Err(Error::budget(
                    "Render time budget reached. Completed frames were saved.",
                ));
            }
            thread::sleep(Duration::from_millis(20));
        };
        let _ = forward.join();
        match status.code() {
            Some(0) => return Ok(()),
            Some(code @ 2..=4) => {
                return Err(Error {
                    code: code as u8,
                    pointer: None,
                    message: "Render worker stopped. See the preceding error.".into(),
                    hint: "Correct the reported error before retrying.".into(),
                });
            }
            _ if attempt < configured => {
                progress(json!({"event":"retry","attempt":attempt+1,"status":status.to_string()}))
            }
            _ => {
                return Err(Error::gpu(format!(
                    "Render worker stopped after {} attempt(s): {status}",
                    attempt + 1
                )));
            }
        }
    }
    unreachable!()
}
