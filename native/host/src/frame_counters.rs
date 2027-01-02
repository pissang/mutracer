//! Lightweight monotonic counters for deterministic per-frame complexity guards.
use std::sync::atomic::{AtomicU64, Ordering};

static AOV_CALLS: AtomicU64 = AtomicU64::new(0);
static AOV_BODY_ALLOCATIONS: AtomicU64 = AtomicU64::new(0);
static AOV_BODY_COPY_BYTES: AtomicU64 = AtomicU64::new(0);
static AOV_INSTANCE_VISITS: AtomicU64 = AtomicU64::new(0);
static AOV_TOPOLOGY_VISITS: AtomicU64 = AtomicU64::new(0);
static AOV_FFI_BYTES: AtomicU64 = AtomicU64::new(0);
static AOV_UPLOAD_BYTES: AtomicU64 = AtomicU64::new(0);
static AOV_BUFFER_CREATES: AtomicU64 = AtomicU64::new(0);
static AOV_SUBMITS: AtomicU64 = AtomicU64::new(0);
static SCENE_REVISION_HASH_BYTES: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Snapshot {
    pub aov_calls: u64,
    pub aov_body_allocations: u64,
    pub aov_body_copy_bytes: u64,
    pub aov_instance_visits: u64,
    pub aov_topology_visits: u64,
    pub aov_ffi_bytes: u64,
    pub aov_upload_bytes: u64,
    pub aov_buffer_creates: u64,
    pub aov_submits: u64,
    pub scene_revision_hash_bytes: u64,
}

#[cfg(test)]
impl Snapshot {
    pub(crate) fn since(self, before: Self) -> Self {
        Self {
            aov_calls: self.aov_calls.saturating_sub(before.aov_calls),
            aov_body_allocations: self
                .aov_body_allocations
                .saturating_sub(before.aov_body_allocations),
            aov_body_copy_bytes: self
                .aov_body_copy_bytes
                .saturating_sub(before.aov_body_copy_bytes),
            aov_instance_visits: self
                .aov_instance_visits
                .saturating_sub(before.aov_instance_visits),
            aov_topology_visits: self
                .aov_topology_visits
                .saturating_sub(before.aov_topology_visits),
            aov_ffi_bytes: self.aov_ffi_bytes.saturating_sub(before.aov_ffi_bytes),
            aov_upload_bytes: self
                .aov_upload_bytes
                .saturating_sub(before.aov_upload_bytes),
            aov_buffer_creates: self
                .aov_buffer_creates
                .saturating_sub(before.aov_buffer_creates),
            aov_submits: self.aov_submits.saturating_sub(before.aov_submits),
            scene_revision_hash_bytes: self
                .scene_revision_hash_bytes
                .saturating_sub(before.scene_revision_hash_bytes),
        }
    }
}

#[cfg(test)]
pub(crate) fn snapshot() -> Snapshot {
    Snapshot {
        aov_calls: AOV_CALLS.load(Ordering::Relaxed),
        aov_body_allocations: AOV_BODY_ALLOCATIONS.load(Ordering::Relaxed),
        aov_body_copy_bytes: AOV_BODY_COPY_BYTES.load(Ordering::Relaxed),
        aov_instance_visits: AOV_INSTANCE_VISITS.load(Ordering::Relaxed),
        aov_topology_visits: AOV_TOPOLOGY_VISITS.load(Ordering::Relaxed),
        aov_ffi_bytes: AOV_FFI_BYTES.load(Ordering::Relaxed),
        aov_upload_bytes: AOV_UPLOAD_BYTES.load(Ordering::Relaxed),
        aov_buffer_creates: AOV_BUFFER_CREATES.load(Ordering::Relaxed),
        aov_submits: AOV_SUBMITS.load(Ordering::Relaxed),
        scene_revision_hash_bytes: SCENE_REVISION_HASH_BYTES.load(Ordering::Relaxed),
    }
}

pub(crate) fn record_aov_ffi_bytes(bytes: u64) {
    AOV_FFI_BYTES.fetch_add(bytes, Ordering::Relaxed);
}

pub(crate) fn record_aov_upload_bytes(bytes: u64) {
    AOV_UPLOAD_BYTES.fetch_add(bytes, Ordering::Relaxed);
}

pub(crate) fn record_aov_buffer_create() {
    AOV_BUFFER_CREATES.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn record_aov_submit() {
    AOV_SUBMITS.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn record_scene_revision_hash_bytes(bytes: u64) {
    SCENE_REVISION_HASH_BYTES.fetch_add(bytes, Ordering::Relaxed);
}

pub(crate) fn record_aov_calls(n: u64) {
    AOV_CALLS.fetch_add(n, Ordering::Relaxed);
}

pub(crate) fn record_aov_body_allocations(n: u64) {
    AOV_BODY_ALLOCATIONS.fetch_add(n, Ordering::Relaxed);
}

pub(crate) fn record_aov_body_copy_bytes(n: u64) {
    AOV_BODY_COPY_BYTES.fetch_add(n, Ordering::Relaxed);
}

pub(crate) fn record_aov_instance_visits(n: u64) {
    AOV_INSTANCE_VISITS.fetch_add(n, Ordering::Relaxed);
}

pub(crate) fn record_aov_topology_visits(n: u64) {
    AOV_TOPOLOGY_VISITS.fetch_add(n, Ordering::Relaxed);
}
