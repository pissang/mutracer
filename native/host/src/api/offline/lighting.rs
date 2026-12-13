//! Per-step lighting path. See src/temporal/stability.ts for the Web contract.
use super::{BTreeMap, VecDeque};
use crate::layout::{header as h, light as l};
use glam::DVec3;

const LIMIT: f64 = 0.16;
const DETAIL: f64 = LIMIT / 4.;
type Emissions = BTreeMap<u32, [f32; 3]>;

struct Light {
    kind: usize,
    shape: Vec<f32>,
    axis: DVec3,
    power: DVec3,
}

pub(super) struct Lighting {
    sources: Option<Vec<Light>>,
    revision: u64,
    emissions: Emissions,
    emission_revision: u64,
}

pub(super) fn word(scene: &[u8], index: usize) -> usize {
    u32::from_le_bytes(scene[index * 4..index * 4 + 4].try_into().unwrap()) as usize
}

fn snapshot(scene: &[u8]) -> Option<Vec<Light>> {
    let u = |i| word(scene, i);
    let f = |i| f32::from_bits(u(i) as u32);
    (0..u(h::LIGHT_COUNT))
        .map(|i| {
            let at = u(h::LIGHT_OFFSET) + i * l::WORDS;
            let kind = u(at + l::TYPE);
            let rgb = |start| DVec3::from_array([0, 1, 2].map(|k| f(at + start + k) as f64));
            let mut axis = DVec3::ZERO;
            let mut shape = Vec::new();
            // Descriptor light kinds match lightFromRecord. Other lights use revision checks.
            match kind {
                2 => axis = rgb(l::TRANSFORM + 8),
                0 | 3 if u(at + l::TEXTURE) == 0 && u(at + l::IES_BYTES) == 0 => {
                    shape.extend((0..16).map(|k| f(at + l::TRANSFORM + k)));
                    shape.extend((l::SIZE..=l::SPREAD_OR_OUTER).map(|k| f(at + k)));
                }
                _ => return None,
            }
            Some(Light {
                kind,
                shape,
                axis,
                power: rgb(l::COLOR) * f(at + l::INTENSITY) as f64,
            })
        })
        .collect()
}

fn power_step(a: DVec3, b: DVec3, before: Option<DVec3>, after: Option<DVec3>) -> f64 {
    let delta = b - a;
    let magnitude = delta.abs().max_element();
    if magnitude == 0. {
        return 0.;
    }
    let relative = magnitude / a.max(b).max_element();
    if relative < LIMIT {
        return relative;
    }
    let continues = |adjacent: DVec3| {
        let scale = adjacent.abs().max_element() / magnitude;
        let endpoint = a.max_element().min(b.max_element()) == 0.;
        (0.65..=if endpoint { 6. } else { 1.35 }).contains(&scale)
            && (adjacent / scale - delta).abs().max_element() <= 0.25 * magnitude
    };
    if before.is_some_and(|x| continues(a - x)) || after.is_some_and(|x| continues(x - b)) {
        DETAIL
    } else {
        f64::INFINITY
    }
}

impl Lighting {
    fn emission(&self, id: &u32) -> DVec3 {
        DVec3::from_array(
            self.emissions
                .get(id)
                .copied()
                .unwrap_or_default()
                .map(f64::from),
        )
    }
    fn distance(&self, next: &Self, before: Option<&Self>, after: Option<&Self>) -> f64 {
        if self.revision == next.revision && self.emission_revision == next.emission_revision {
            return 0.;
        }
        let (Some(a), Some(b)) = (&self.sources, &next.sources) else {
            return f64::INFINITY;
        };
        if a.len() != b.len() {
            return f64::INFINITY;
        }
        let mut change = 0f64;
        for (k, (x, y)) in a.iter().zip(b).enumerate() {
            if x.kind != y.kind || x.shape != y.shape {
                return f64::INFINITY;
            }
            let power = |v: &Self| v.sources.as_ref()?.get(k).map(|l| l.power);
            change = change.max(4. * x.axis.distance(y.axis)).max(power_step(
                x.power,
                y.power,
                before.and_then(power),
                after.and_then(power),
            ));
        }
        if self.emission_revision != next.emission_revision {
            for id in self.emissions.keys().chain(next.emissions.keys()) {
                change = change.max(power_step(
                    self.emission(id),
                    next.emission(id),
                    before.map(|v| v.emission(id)),
                    after.map(|v| v.emission(id)),
                ));
            }
        }
        if change < LIMIT {
            change
        } else {
            f64::INFINITY
        }
    }
}

#[derive(Default)]
pub(super) struct LightPath {
    epoch: u64,
    recent: VecDeque<Lighting>,
    steps: BTreeMap<u32, [f64; 2]>,
}
impl LightPath {
    pub fn record(
        &mut self,
        i: u32,
        epoch: u64,
        scene: &[u8],
        revision: u64,
        emissions: &Emissions,
        emission_step: bool,
    ) -> bool {
        if self.epoch != epoch {
            self.recent.clear();
            self.epoch = epoch;
        }
        let emission_revision =
            self.recent.back().map_or(0, |v| v.emission_revision) + u64::from(emission_step);
        self.add(
            i,
            Lighting {
                sources: snapshot(scene),
                revision,
                emissions: emissions.clone(),
                emission_revision,
            },
        )
    }
    fn add(&mut self, i: u32, next: Lighting) -> bool {
        let strict = self
            .recent
            .back()
            .filter(|v| v.emission_revision == next.emission_revision)
            .map_or(f64::INFINITY, |v| v.distance(&next, None, None));
        self.steps.insert(i, [strict; 2]);
        // The following sample can establish a continuing slope through black.
        let mut back = self.recent.iter().rev();
        if let (Some(b), Some(a)) = (back.next(), back.next()) {
            self.steps.get_mut(&(i - 1)).unwrap()[1] = a.distance(b, back.next(), Some(&next));
        }
        self.recent.push_back(next);
        if self.recent.len() > 3 {
            self.recent.pop_front();
        }
        strict == 0.
    }
    pub fn discard_before(&mut self, first: u32) {
        while self
            .steps
            .first_key_value()
            .is_some_and(|(&i, _)| i < first)
        {
            self.steps.pop_first();
        }
    }
    pub fn weight(&self, i: u32, j: u32, detail: bool) -> f64 {
        let mut change = 0.;
        for k in i.min(j) + 1..=i.max(j) {
            let step = self.steps[&k][usize::from(detail)];
            change += if detail && step.is_finite() {
                step.min(DETAIL)
            } else {
                step
            };
        }
        if !detail && change >= LIMIT {
            return 0.;
        }
        let scale = if detail { 0.55 } else { 0.10 };
        (-(change / scale).powi(2)).exp()
    }
}
