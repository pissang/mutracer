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
