//! A bounded set of views per scene. Callbacks can only fill their own receipt.
use super::{policy::Survey, wire};
use crate::layout::camera as cam;
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering},
};

pub(super) const REFRESH: usize = 16;
const VIEWS: usize = 4;
pub(super) const BYTES: u64 = (wire::PROBE_GROUPS * wire::PROBE_WORDS * size_of::<u32>()) as u64;

#[derive(Clone)]
pub(super) struct View {
    size: [u32; 2],
    camera: [f32; cam::WORDS],
}
impl View {
    pub fn new(size: [u32; 2], camera: &[u8; 128]) -> Self {
        Self {
            size,
            camera: bytemuck::pod_read_unaligned(camera),
        }
    }

    // Compare to the measured view, not the immediately preceding frame.
    // Use one scene unit as the scale when the camera has no focus distance.
    fn nearby(&self, other: &Self) -> bool {
        let a = &self.camera;
        let b = &other.camera;
        if self.size != other.size || a[cam::PROJECTION] != b[cam::PROJECTION] {
            return false;
        }
        for i in [
            cam::FOV,
            cam::ZOOM,
            cam::LEFT,
            cam::RIGHT,
            cam::TOP,
            cam::BOTTOM,
            cam::FOCUS_DISTANCE,
            cam::F_STOP,
            cam::SENSOR_HEIGHT,
        ] {
            if (a[i] - b[i]).abs() > a[i].abs() * 0.20 {
                return false;
            }
        }
        let distance = |start: usize, n: usize| {
            (start..start + n)
                .map(|i| (a[i] - b[i]).powi(2))
                .sum::<f32>()
        };
        let focus = a[cam::FOCUS_DISTANCE];
        let scale = if focus > 0.0 { focus } else { 1.0 };
        distance(cam::TRANSFORM, 12) <= 0.25
            && distance(cam::TRANSFORM + 12, 3) <= (scale * 0.25).powi(2)
    }
}

#[derive(Default)]
pub(super) struct Receipt {
    survey: OnceLock<Option<Survey>>,
    status: AtomicU8,
    encoded: AtomicBool,
    uses: AtomicUsize,
}

impl Receipt {
    const VERIFIED: u8 = 1;
    const REPAIRED: u8 = 2;
    const ABANDONED: u8 = 3;

    fn credit(&self, repaired: bool) {
        // A later repair in the same epoch revokes a previously verified
        // observation. Subsequent successes cannot restore that observation.
        self.status.fetch_max(
            if repaired {
                Self::REPAIRED
            } else {
                Self::VERIFIED
            },
            Ordering::Release,
        );
    }

    #[cfg(test)]
    fn trusted(&self) -> bool {
        self.status.load(Ordering::Acquire) == Self::VERIFIED
    }
}

#[derive(Default)]
pub(super) struct Views(Vec<History>);

impl Views {
    pub(super) fn select(&self, view: View, tiers: &[(usize, usize)]) -> (usize, History) {
        let previous = self.0.iter().rev().find(|h| h.view.nearby(&view));
        History::select(previous, view, tiers)
    }

    pub(super) fn publish(&mut self, history: History) {
        if let Some(i) = self.0.iter().rposition(|h| h.view.nearby(&history.view)) {
            self.0.remove(i);
        } else if self.0.len() == VIEWS {
            self.0.remove(0);
        }
        self.0.push(history);
    }

    pub(super) fn clear(&mut self) {
        self.0.clear();
    }
    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

#[derive(Clone)]
pub(super) struct History {
    view: View,
    receipt: Arc<Receipt>,
    waits: usize,
    mib: usize,
}
impl History {
    pub(super) fn select(
        previous: Option<&Self>,
        view: View,
        tiers: &[(usize, usize)],
    ) -> (usize, Self) {
        let previous = previous.filter(|h| h.view.nearby(&view));
        if let Some(h) = previous
            && h.receipt.uses.load(Ordering::Acquire) + 1 < REFRESH
        {
            let status = h.receipt.status.load(Ordering::Acquire);
            match (status, h.receipt.survey.get()) {
                (Receipt::VERIFIED, Some(Some(s))) => {
                    let mib = s.choose(h.mib, tiers);
                    return (
                        if mib == 0 { wire::BOX } else { wire::ON },
                        Self {
                            waits: 0,
                            mib,
                            ..h.clone()
                        },
                    );
                }
                (Receipt::REPAIRED | Receipt::ABANDONED, _) | (_, Some(None)) => {}
                // Keep the pending receipt through either completion order, but
                // let another context take over if its owner never renders.
                _ if h.waits + 1 < REFRESH => {
                    return (
                        wire::BOX,
                        Self {
                            waits: h.waits + 1,
                            ..h.clone()
                        },
                    );
                }
                _ => {}
            }
        }
        (
            wire::PROBE,
            Self {
                view,
                receipt: Arc::default(),
                waits: 0,
                mib: previous.map_or(0, |h| h.mib),
            },
        )
    }
    // Only targets using a verified decision (including a decision to stay
    // off) consume its lifetime. The survey itself is input zero.
    pub(super) fn usage(&self, mode: usize) -> Option<Usage> {
        (mode != wire::PROBE && self.waits == 0).then(|| Usage(self.receipt.clone()))
    }

    pub(super) fn budget(&self) -> usize {
        self.mib
    }

    pub(super) fn probe(&self, device: &wgpu::Device) -> Probe {
        let staging = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("Continuation survey readback"),
            size: BYTES,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        Probe {
            staging,
            size: self.view.size,
            receipt: self.receipt.clone(),
        }
    }
}

// Owned by the sampling state of one target, never by reusable scratch.
pub(crate) struct Usage(Arc<Receipt>);

impl Usage {
    pub(crate) fn finish(self) {
        self.0.uses.fetch_add(1, Ordering::Release);
    }
}

pub(super) struct Probe {
    staging: wgpu::Buffer,
    size: [u32; 2],
    receipt: Arc<Receipt>,
}

// An encoder can be discarded before submission. In that case the callback
// itself is dropped, and a later checkpoint must not wait on it indefinitely.
struct Mapping(Arc<Receipt>);

impl Drop for Mapping {
    fn drop(&mut self) {
        let _ = self.0.survey.set(None);
    }
}

impl Drop for Probe {
    fn drop(&mut self) {
        // The last producer disappeared before it could verify the checkpoint.
        // A verified receipt can still be waiting for the mapping callback.
        let _ = self.receipt.status.compare_exchange(
            0,
            Receipt::ABANDONED,
            Ordering::Release,
            Ordering::Relaxed,
        );
    }
}

impl Probe {
    pub(super) fn unstarted(&self, history: &History) -> bool {
        Arc::ptr_eq(&self.receipt, &history.receipt)
            && !self.receipt.encoded.load(Ordering::Acquire)
    }
    pub fn credit(&self, repaired: bool) {
        self.receipt.credit(repaired);
    }
    pub fn encode(&self, encoder: &mut wgpu::CommandEncoder, paths: &wgpu::Buffer) {
        // Never map the same staging buffer twice during speculative encoding,
        // cancellation or replay. A discarded first encoder simply loses a hint.
        if self.receipt.encoded.swap(true, Ordering::Relaxed) {
            return;
        }
        encoder.copy_buffer_to_buffer(paths, 0, &self.staging, 0, BYTES);
        let buffer = self.staging.clone();
        let size = self.size;
        let mapping = Mapping(self.receipt.clone());
        encoder.map_buffer_on_submit(&self.staging, wgpu::MapMode::Read, .., move |result| {
            let receipt = &mapping.0;
            let survey = result.ok().and_then(|_| {
                let survey = buffer
                    .slice(..)
                    .get_mapped_range()
                    .ok()
                    .and_then(|data| Survey::read(size, bytemuck::cast_slice(&data)));
                buffer.unmap();
                survey
            });
            let _ = receipt.survey.set(survey);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn view(size: [u32; 2]) -> View {
        View {
            size,
            camera: [0.; cam::WORDS],
        }
    }
    fn measured() -> Survey {
        Survey {
            sampled: 1000,
            groups: 16000,
            eligible: 6000,
            tail: 3000,
            clear: 990,
            ..Default::default()
        }
    }

    #[test]
    fn pending_keeps_receipt_and_age_in_either_completion_order() {
        let v = view([960, 540]);
        let select = |h: &History| History::select(Some(h), v.clone(), &[(64, wire::CAPACITY)]);
        for map_first in [true, false] {
            let (_, h) = History::select(None, v.clone(), &[]);
            let (mode, pending) = select(&h);
            assert_eq!(mode, wire::BOX);
            assert!(Arc::ptr_eq(&h.receipt, &pending.receipt));
            if map_first {
                h.receipt.survey.set(Some(measured())).unwrap();
            } else {
                h.receipt.credit(false);
            }
            let (mode, next) = select(&pending);
            assert_eq!(mode, wire::BOX);
            assert!(next.usage(mode).is_none());
            assert!(Arc::ptr_eq(&h.receipt, &next.receipt));
            if map_first {
                h.receipt.credit(false);
            } else {
                h.receipt.survey.set(Some(measured())).unwrap();
            }
            assert_eq!(select(&next).0, wire::ON);
            h.receipt.credit(true);
            assert_eq!(select(&next).0, wire::PROBE);
        }
        let (_, h) = History::select(None, v.clone(), &[]);
        drop(Mapping(h.receipt.clone()));
        h.receipt.credit(false);
        assert_eq!(select(&h).0, wire::PROBE);
    }

    #[test]
    fn idle_producer_cannot_starve_another_context_or_overwrite_its_survey() {
        let mut views = Views::default();
        let v = view([960, 540]);
        let tiers = [(64, wire::CAPACITY)];
        let (_, idle) = views.select(v.clone(), &tiers);
        views.publish(idle.clone());
        for i in 1..REFRESH {
            let (mode, pending) = views.select(v.clone(), &tiers);
            assert_eq!((mode, pending.waits), (wire::BOX, i));
            assert!(Arc::ptr_eq(&idle.receipt, &pending.receipt));
            views.publish(pending);
        }
        let (mode, replacement) = views.select(v.clone(), &tiers);
        assert_eq!((mode, replacement.waits), (wire::PROBE, 0));
        assert!(!Arc::ptr_eq(&idle.receipt, &replacement.receipt));
        views.publish(replacement.clone());
        idle.receipt.survey.set(Some(measured())).unwrap();
        idle.receipt.credit(false);
        assert_eq!(views.select(v.clone(), &tiers).0, wire::BOX);
        replacement.receipt.credit(false);
        replacement.receipt.survey.set(Some(measured())).unwrap();
        let (mode, next) = views.select(v, &tiers);
        assert_eq!((mode, next.waits), (wire::ON, 0));
        assert!(Arc::ptr_eq(&next.receipt, &replacement.receipt));
    }

    #[test]
    fn interleaved_views_keep_independent_hints_and_evict_the_least_recent() {
        let mut views = Views::default();
        let tiers = [(64, wire::CAPACITY)];
        let mut rotated = view([960, 540]);
        rotated.camera[cam::TRANSFORM] = 1.;
        let inputs = [
            view([960, 540]),
            view([320, 180]),
            rotated,
            view([800, 600]),
        ];
        let mut receipts = Vec::new();
        for v in &inputs {
            let (mode, h) = views.select(v.clone(), &tiers);
            assert_eq!(mode, wire::PROBE);
            receipts.push(h.receipt.clone());
            views.publish(h);
        }
        for (v, r) in inputs.iter().zip(receipts) {
            r.survey.set(Some(measured())).unwrap();
            r.credit(false);
            let (mode, h) = views.select(v.clone(), &tiers);
            assert_eq!(mode, wire::ON);
            assert!(Arc::ptr_eq(&r, &h.receipt));
            views.publish(h);
        }
        for v in [inputs[0].clone(), view([300, 300])] {
            let (_, h) = views.select(v, &tiers);
            views.publish(h);
        }
        assert_eq!(views.select(inputs[0].clone(), &tiers).0, wire::ON);
        assert_eq!(views.select(inputs[1].clone(), &tiers).0, wire::PROBE);
        views.clear();
        for v in inputs {
            assert_eq!(views.select(v, &tiers).0, wire::PROBE);
        }
    }

    #[test]
    fn disabled_views_can_recover_after_rendering() {
        let v = view([960, 540]);
        let tiers = [(64, wire::CAPACITY)];
        let (_, mut h) = History::select(None, v.clone(), &tiers);
        h.receipt.survey.set(Some(Survey::default())).unwrap();
        h.receipt.credit(false);
        for _ in 1..REFRESH {
            let (mode, next) = History::select(Some(&h), v.clone(), &tiers);
            assert_eq!(mode, wire::BOX);
            next.usage(mode).unwrap().finish();
            h = next;
        }
        let (mode, fresh) = History::select(Some(&h), v.clone(), &tiers);
        assert_eq!(mode, wire::PROBE);
        fresh.receipt.survey.set(Some(measured())).unwrap();
        fresh.receipt.credit(false);
        assert_eq!(History::select(Some(&fresh), v, &tiers).0, wire::ON);
    }

    #[test]
    fn no_focus_uses_scene_units_for_translation() {
        for focus in [0., -1.] {
            let mut v = view([960, 540]);
            v.camera[cam::FOCUS_DISTANCE] = focus;
            let mut moved = v.clone();
            moved.camera[cam::TRANSFORM + 12] = 0.2;
            assert!(v.nearby(&moved));
            moved.camera[cam::TRANSFORM + 12] = 0.3;
            assert!(!v.nearby(&moved));
        }
    }
    #[test]
    fn later_epoch_repair_discards_a_completed_hint() {
        let r = Receipt::default();
        assert!(!r.trusted());
        r.credit(false);
        assert!(r.trusted());
        r.credit(true);
        r.credit(false);
        assert!(!r.trusted());
    }

    #[test]
    fn require_a_credited_observation_and_refresh_on_drift_or_age() {
        let mut view = View {
            size: [960, 540],
            camera: [0.; cam::WORDS],
        };
        view.camera[cam::FOCUS_DISTANCE] = 4.;
        let tiers = [(64, wire::CAPACITY)];
        let select =
            |previous: Option<&History>, v: &View| History::select(previous, v.clone(), &tiers);
        let (mode, mut h) = select(None, &view);
        assert_eq!(mode, wire::PROBE);
        h.receipt.survey.set(Some(measured())).unwrap();
        assert_eq!(select(Some(&h), &view).0, wire::BOX);
        h.receipt.credit(false);
        let mut moved = view.clone();
        moved.camera[cam::TRANSFORM + 12] = 0.5;
        for _ in 1..REFRESH {
            let (mode, next) = select(Some(&h), &moved);
            assert_eq!(mode, wire::ON);
            assert_eq!(next.budget(), 64);
            // A target prepared and replaced before sampling has no effect.
            let (mode, rendered) = select(Some(&next), &moved);
            assert_eq!(mode, wire::ON);
            rendered.usage(mode).unwrap().finish();
            h = rendered;
        }
        assert_eq!(select(Some(&h), &view).0, wire::PROBE);
        h.receipt.uses.store(0, Ordering::Relaxed);
        moved.camera[cam::TRANSFORM + 12] = 1.4;
        assert_eq!(select(Some(&h), &moved).1.budget(), 0);
        moved = view.clone();
        moved.camera[cam::TRANSFORM] = 1.;
        assert_eq!(select(Some(&h), &moved).0, wire::PROBE);
        moved = view.clone();
        moved.size[1] += 1;
        assert_eq!(select(Some(&h), &moved).0, wire::PROBE);
    }
}
