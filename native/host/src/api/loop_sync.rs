//! External input sources of a [`super::RenderLoop`].
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Activity state embedded in a [`LoopSync`] implementation.
#[derive(Clone, Copy, Debug, Default)]
pub struct SyncActivity {
    active: bool,
    until: Option<Instant>,
}
impl SyncActivity {
    /// Whether the sync is active: set active, or inside an
    /// [`SyncActivity::activate_for`] window.
    pub fn active(&self) -> bool {
        self.active || self.until.is_some_and(|until| Instant::now() < until)
    }
    /// Marks the sync active until set inactive, for example during a drag.
    pub fn set_active(&mut self, active: bool) {
        self.active = active;
    }
    /// Keeps the sync active for `duration` from now, extending a longer window.
    pub fn activate_for(&mut self, duration: Duration) {
        let until = Instant::now() + duration;
        self.until = Some(self.until.map_or(until, |current| current.max(until)));
    }
    /// Clears the active flag and any timed window.
    pub fn clear(&mut self) {
        *self = Self::default();
    }
}
/// External scene, camera or interaction source. `update` writes the latest
/// state to the engine before each tick's commit; activity marks motion.
pub trait LoopSync: Send {
    /// Writes the latest external state to the engine before its commit.
    fn update(&mut self);
    fn activity(&self) -> &SyncActivity;
    fn activity_mut(&mut self) -> &mut SyncActivity;
    /// Whether this source expects further changes. Default false.
    fn active(&self) -> bool {
        self.activity().active()
    }
    /// Marks an ongoing interaction. Default false.
    fn set_active(&mut self, active: bool) {
        self.activity_mut().set_active(active);
    }
    /// Extends activity for the given duration.
    fn activate_for(&mut self, duration: Duration) {
        self.activity_mut().activate_for(duration);
    }
    /// Releases external subscriptions. The default clears activity.
    fn dispose(&mut self) {
        self.activity_mut().clear();
    }
}
/// A sync shared between the loop and the code that marks its activity.
pub type SharedSync = Arc<Mutex<dyn LoopSync>>;
pub(super) fn same_sync(a: &SharedSync, b: &SharedSync) -> bool {
    std::ptr::addr_eq(Arc::as_ptr(a), Arc::as_ptr(b))
}
