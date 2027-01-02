//! Storage is independent of the filter radii. Never shrink a ring at a cut:
//! cuts invalidate taps but do not reset the input index.
use super::{TemporalPlan, lighting::word};
use crate::layout::header as h;

#[derive(Default, Clone, Copy)]
pub(super) struct Bounds {
    object: usize,
    material: usize,
    instances: usize,
    lights: usize,
}

impl Bounds {
    pub fn scene(scene: &[u8]) -> Self {
        let max_id = |count, ids| {
            let n = word(scene, count);
            let offset = word(scene, ids);
            if offset == 0 {
                n.saturating_sub(1)
            } else {
                (0..n).map(|i| word(scene, offset + i)).max().unwrap_or(0)
            }
        };
        let batches = word(scene, h::BATCH_OFFSET);
        let instances = if batches == 0 {
            1
        } else {
            (0..word(scene, h::MESH_COUNT))
                .map(|i| word(scene, batches + i * 4))
                .filter(|&n| n != u32::MAX as usize)
                .max()
                .unwrap_or(1)
        };
        Self {
            object: max_id(h::MESH_COUNT, h::MESH_AOV_IDS),
            material: max_id(h::MATERIAL_COUNT, h::MATERIAL_AOV_IDS),
            instances,
            lights: word(scene, h::LIGHT_COUNT),
        }
    }
}

// Zero planes means one full rgba32uint layer. A compact key spans consecutive
// r32uint layers. The AOT packet supplies the same limits as the writers.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub(super) struct Storage {
    pub count: Option<u32>,
    pub ids: u32,
    pub endpoints: u32,
}
impl Storage {
    pub fn select(
        bounds: Option<Bounds>,
        count: Option<u32>,
        plan: TemporalPlan,
        layers: u32,
    ) -> crate::Result<Self> {
        let mut layout = Self {
            count,
            ..Default::default()
        };
        if let Some(b) = bounds {
            let k = &crate::postprocess::sources()?.key_limits;
            let n = layout.cap(plan.slots());
            if b.object < k.id_mask
                && b.material <= k.id_mask
                && b.instances <= k.instance_count
                && n * k.id_planes <= layers
            {
                layout.ids = k.id_planes;
            }
            if plan.reflection_motion
                && b.object < k.endpoint_mask
                && b.instances <= k.endpoint_mask + 1
                && b.lights <= k.endpoint_mask
                && n * k.endpoint_planes <= layers
            {
                layout.endpoints = k.endpoint_planes;
            }
        }
        Ok(layout)
    }
    pub fn cap(self, n: u32) -> u32 {
        self.count.map_or(n, |c| n.min(c))
    }
    pub fn key_bytes(planes: u32) -> u64 {
        if planes == 0 {
            16
        } else {
            u64::from(planes) * 4
        }
    }
    pub fn widen(self, next: Self) -> Self {
        Self {
            ids: self.ids.min(next.ids),
            endpoints: self.endpoints.min(next.endpoints),
            ..self
        }
    }
    // During migration the new textures and the old compact keys may coexist.
    pub fn migration_bytes(self, next: Self, plan: TemporalPlan, size: [u32; 2]) -> u64 {
        let words = self.ids - next.ids + (self.endpoints - next.endpoints);
        u64::from(words)
            * 4
            * u64::from(self.cap(plan.slots()))
            * u64::from(size[0])
            * u64::from(size[1])
    }
}

#[cfg(test)]
mod tests {
    use super::super::TemporalOptions;
    use super::*;

    #[test]
    fn keys_preserve_reserved_misses_light_indices_and_batch_members() {
        let plan = TemporalOptions {
            reflection_motion: true,
            ..Default::default()
        }
        .requested();
        let check = |bounds, ids, endpoints| {
            let layout = Storage::select(Some(bounds), None, plan, 256).unwrap();
            assert_eq!((layout.ids > 0, layout.endpoints > 0), (ids, endpoints));
        };
        let small = Bounds {
            object: 4094,
            material: 4095,
            instances: 256,
            lights: 65535,
        };
        check(small, true, true);
        check(
            Bounds {
                object: 4095,
                ..small
            },
            false,
            true,
        );
        check(
            Bounds {
                material: 4096,
                ..small
            },
            false,
            true,
        );
        check(
            Bounds {
                instances: 257,
                ..small
            },
            false,
            true,
        );
        check(
            Bounds {
                lights: 65536,
                ..small
            },
            true,
            false,
        );
        check(
            Bounds {
                instances: 65536,
                object: 65534,
                ..small
            },
            false,
            true,
        );
        check(
            Bounds {
                instances: 65537,
                ..small
            },
            false,
            false,
        );
        check(
            Bounds {
                object: 65535,
                ..small
            },
            false,
            false,
        );
    }
}
