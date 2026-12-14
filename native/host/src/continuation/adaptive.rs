//! One observation per scene, independent of target ownership. GPU callbacks
//! only fill their own receipt. Replaced views cannot update the new view.
use super::{policy::Survey, wire};
use crate::layout::camera as cam;
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, AtomicU8, Ordering},
};

const REFRESH: usize = 16;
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
    // Translation is in scene units relative to the camera's focus distance.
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
        distance(cam::TRANSFORM, 12) <= 0.25
            && distance(cam::TRANSFORM + 12, 3) <= (a[cam::FOCUS_DISTANCE] * 0.25).powi(2)
    }
}

#[derive(Default)]
pub(super) struct Receipt {
    survey: OnceLock<Option<Survey>>,
    status: AtomicU8,
    encoded: AtomicBool,
}

impl Receipt {
    const VERIFIED: u8 = 1;
    const REPAIRED: u8 = 2;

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

    fn trusted(&self) -> bool {
        self.status.load(Ordering::Acquire) == Self::VERIFIED
    }
}

#[derive(Clone)]
pub(super) struct History {
    view: View,
    receipt: Arc<Receipt>,
    age: usize,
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
            && h.age + 1 < REFRESH
            && h.receipt.trusted()
            && let Some(Some(s)) = h.receipt.survey.get()
        {
            let mib = s.choose(h.mib, tiers);
            return (
                if mib == 0 { wire::BOX } else { wire::ON },
                Self {
                    age: h.age + 1,
                    mib,
                    ..h.clone()
                },
            );
        }
        (
            wire::PROBE,
            Self {
                view,
                receipt: Arc::default(),
                age: 0,
                mib: previous.map_or(0, |h| h.mib),
            },
        )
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

#[derive(Clone)]
pub(super) struct Probe {
    staging: wgpu::Buffer,
    size: [u32; 2],
    receipt: Arc<Receipt>,
}

impl Probe {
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
        let receipt = self.receipt.clone();
        encoder.map_buffer_on_submit(&self.staging, wgpu::MapMode::Read, .., move |result| {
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
        let s = Survey {
            sampled: 1000,
            groups: 16000,
            eligible: 6000,
            tail: 3000,
            clear: 990,
            ..Default::default()
        };
        h.receipt.survey.set(Some(s)).unwrap();
        assert_eq!(select(Some(&h), &view).0, wire::PROBE);
        h.receipt.credit(false);
        let mut moved = view.clone();
        moved.camera[cam::TRANSFORM + 12] = 0.5;
        for _ in 1..REFRESH {
            let (mode, next) = select(Some(&h), &moved);
            assert_eq!(mode, wire::ON);
            assert_eq!(next.budget(), 64);
            h = next;
        }
        assert_eq!(select(Some(&h), &view).0, wire::PROBE);
        h.age = 0;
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
