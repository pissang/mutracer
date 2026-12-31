//! Device-scoped observations. Never lock the pipeline cache from a query.
use std::sync::{
    Arc, Mutex, Weak,
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
};

#[derive(Default)]
pub(crate) struct Compilation {
    builds: Mutex<std::collections::HashMap<crate::pipeline_cache::MainKey, Weak<Mutex<()>>>>,
    pub active: AtomicUsize,
    pub events_enabled: AtomicBool,
    #[cfg(test)]
    hold: Pause,
    #[cfg(test)]
    pub preview: Pause,
    pub started: AtomicU64,
    pub completed: AtomicU64,
    pub hits: AtomicU64,
    pub cached: AtomicUsize,
    pub events: Mutex<Vec<bool>>,
}
impl Compilation {
    // Serialize identical misses only. A speculative preview of the previous
    // scene must never delay a different shader for a new scene.
    pub fn build_lock(&self, key: &crate::pipeline_cache::MainKey) -> Arc<Mutex<()>> {
        let mut builds = self.builds.lock().unwrap();
        if let Some(lock) = builds.get(key).and_then(Weak::upgrade) {
            return lock;
        }
        builds.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::new(Mutex::new(()));
        builds.insert(key.clone(), Arc::downgrade(&lock));
        lock
    }

    #[cfg(test)]
    pub fn pause_next(&self) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
        self.hold.arm()
    }

    pub fn begin(&self) -> Guard<'_> {
        self.started.fetch_add(1, Ordering::Relaxed);
        self.active.fetch_add(1, Ordering::Release);
        if self.events_enabled.load(Ordering::Relaxed) {
            self.events.lock().unwrap().push(false);
        }
        let guard = Guard(self);
        #[cfg(test)]
        self.hold.wait();
        guard
    }
}
pub(crate) struct Guard<'a>(&'a Compilation);
impl Drop for Guard<'_> {
    fn drop(&mut self) {
        self.0.completed.fetch_add(1, Ordering::Relaxed);
        self.0.active.fetch_sub(1, Ordering::Release);
        if self.0.events_enabled.load(Ordering::Relaxed) {
            self.0.events.lock().unwrap().push(true);
        }
    }
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct Pause(
    Mutex<Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>>,
);

#[cfg(test)]
impl Pause {
    pub fn arm(&self) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
        let (entered, receive) = std::sync::mpsc::channel();
        let (resume, resumed) = std::sync::mpsc::channel();
        self.0.lock().unwrap().replace((entered, resumed));
        (receive, resume)
    }

    pub fn wait(&self) {
        let hold = self.0.lock().unwrap().take();
        if let Some((entered, resume)) = hold {
            let _ = entered.send(());
            let _ = resume.recv_timeout(std::time::Duration::from_secs(30));
        }
    }
}

// wgpu error scopes are thread-local. The caller already owns the scopes
// for the first job. Drain the worker even if the first job fails.
pub(crate) fn pair<A, B: Send>(
    device: &wgpu::Device,
    first: impl FnOnce() -> crate::Result<A>,
    second: impl FnOnce() -> crate::Result<B> + Send,
) -> crate::Result<(A, B)> {
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new().spawn_scoped(scope, || {
            let internal = device.push_error_scope(wgpu::ErrorFilter::Internal);
            let result = crate::with_error_scopes(device, second, |e| e.to_string().into());
            match pollster::block_on(internal.pop()) {
                Some(error) => Err(error.to_string()),
                None => result.map_err(|error| error.to_string()),
            }
        })?;
        let a = first();
        let b = worker
            .join()
            .map_err(|_| "Pipeline compilation worker panicked")?;
        Ok((a?, b?))
    })
}

#[test]
#[ignore = "requires a real GPU"]
fn pipeline_jobs_overlap_and_isolate_worker_errors() {
    use std::{sync::mpsc, time::Duration};
    let gpu = crate::GpuDevice::with_backend(0).unwrap();
    let device = &gpu.device;
    let (entered, ready) = mpsc::sync_channel(0);
    let (first, second) = pair(
        device,
        || {
            let other = ready.recv_timeout(Duration::from_secs(3))?;
            assert_ne!(std::thread::current().id(), other);
            Ok(1)
        },
        || {
            entered.send(std::thread::current().id())?;
            Ok(2)
        },
    )
    .unwrap();
    assert_eq!((first, second), (1, 2));
    let outer = device.push_error_scope(wgpu::ErrorFilter::Validation);
    let result = pair(
        device,
        || Ok(()),
        || {
            let _invalid = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("invalid worker shader"),
                source: wgpu::ShaderSource::Wgsl("invalid".into()),
            });
            Ok(())
        },
    );
    assert!(result.is_err());
    assert!(pollster::block_on(outer.pop()).is_none());
}
