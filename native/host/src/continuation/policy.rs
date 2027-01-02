//! Cost proxy in 32-lane survey masks. Never use timing or scene IDs
//! as inputs. Overflowing paths finish in place, so only discount their work.
use super::wire;

pub(super) const TIERS: [usize; 4] = [wire::DEFAULT_MIB, 128, 256, 512];
const MIN_SAVED_GROUPS: usize = 512;

fn group_count(size: [u32; 2]) -> usize {
    (size[0] as usize).div_ceil(wire::EDGE) * (size[1] as usize).div_ceil(wire::SURVEY_HEIGHT)
}

// Even a perfectly compactable tail cannot save more than the full raster.
pub(super) fn worth_surveying(size: [u32; 2]) -> bool {
    group_count(size) >= MIN_SAVED_GROUPS
}

const LANES: usize = wire::EDGE * wire::SURVEY_HEIGHT;
const _: () = assert!(LANES == u32::BITS as usize);

#[derive(Default, Debug, Clone, Copy)]
pub(super) struct Survey {
    pub fragment: bool,
    pub groups: usize,
    pub sampled: usize,
    pub eligible: usize,
    pub clear: usize,
    pub tail: usize,
    pub medium: usize,
    pub other: usize,
    pub attempts: Option<usize>,
    pub checks: usize,
}

impl Survey {
    pub fn read(size: [u32; 2], masks: &[u32]) -> Option<Self> {
        let groups = group_count(size);
        let sampled = groups.checked_div(groups.div_ceil(wire::PROBE_GROUPS))?;
        let mut result = Self {
            groups,
            sampled,
            ..Self::default()
        };
        for m in masks
            .get(..sampled * wire::PROBE_WORDS)?
            .chunks_exact(wire::PROBE_WORDS)
        {
            let (live, eligible, medium) = (m[wire::LIVE], m[wire::ELIGIBLE], m[wire::MEDIUM]);
            if (eligible | medium) & !live != 0 || eligible & medium != 0 {
                return None;
            }
            result.eligible += eligible.count_ones() as usize;
            result.clear += usize::from(live != 0 && live == eligible);
            result.tail += (eligible & m[wire::TAIL]).count_ones() as usize;
            result.medium += medium.count_ones() as usize;
            result.other += (live & !(eligible | medium)).count_ones() as usize;
        }
        Some(result)
    }

    fn projected(&self) -> f64 {
        self.eligible as f64 * self.groups as f64 / self.sampled as f64
    }

    // The header counts eligible paths only. It cannot tell us which
    // workgroups emptied or how far the paths travelled. Keep the original
    // masks as the cost anchor and reject drift relative to that survey.
    pub fn update(self, words: &[u32], capacity: usize, size: [u32; 2]) -> Option<Self> {
        let &[queued, resume, attempted, ..] = words else {
            return None;
        };
        if resume
            != if self.fragment {
                wire::RESUME_WIDTH as u32
            } else {
                1
            }
        {
            return None;
        }
        let n = attempted as usize;
        let estimate = self.projected();
        if n == 0
            || n > size[0] as usize * size[1] as usize
            || queued as usize != n.min(capacity)
            || (n as f64 - estimate).abs() > estimate * 0.20
        {
            return None;
        }
        Some(Self {
            attempts: Some(n),
            checks: self.checks + 1,
            ..self
        })
    }

    // Keep the smaller tier near a boundary, and require more headroom
    // before shrinking. A reduced budget always wins over hysteresis.
    pub fn choose(&self, previous: usize, tiers: &[(usize, usize)]) -> usize {
        if self.eligible == 0 || self.sampled == 0 {
            return 0;
        }
        // A resume writes and reloads 128 bytes per survivor and starts
        // another render pass. Reject dense tails even when many groups
        // could empty. Sparse long tails still need to pass the cost test.
        if self.fragment && self.eligible * 3 >= self.sampled * LANES {
            return 0;
        }
        let estimated = self.attempts.map_or_else(|| self.projected(), |n| n as f64);
        let mut choice = None;
        for &(mib, slots) in tiers {
            choice = Some((mib, slots));
            let margin = if previous == 0 {
                1.10
            } else if mib < previous {
                1.25
            } else {
                1.0
            };
            if slots as f64 >= estimated * margin {
                break;
            }
        }
        let Some((mib, slots)) = choice else { return 0 };
        let savings = (self.clear as f64 - self.eligible as f64 / LANES as f64).max(0.0);
        let score = savings / self.sampled as f64 * self.tail as f64 / self.eligible as f64
            * (slots as f64 / estimated).min(1.0);
        let threshold = if previous == 0 { 0.06 } else { 0.04 };
        if score >= threshold && score * self.groups as f64 >= MIN_SAVED_GROUPS as f64 {
            mib
        } else {
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn skip_surveys_that_cannot_reach_the_absolute_savings_threshold() {
        assert!(!worth_surveying([96, 64]));
        assert!(worth_surveying([1280, 720]));
    }

    #[test]
    fn counts_only_real_candidates_and_their_tail() {
        let mut masks = [0; 2 * wire::PROBE_WORDS];
        masks[wire::LIVE] = 15;
        masks[wire::ELIGIBLE] = 3;
        masks[wire::MEDIUM] = 4;
        masks[wire::TAIL] = 14;
        let second = &mut masks[wire::PROBE_WORDS..];
        second[wire::LIVE] = 8;
        second[wire::ELIGIBLE] = 8;
        let s = Survey::read([9, 3], &masks).unwrap();
        assert_eq!(
            (s.sampled, s.eligible, s.clear, s.tail, s.medium, s.other),
            (2, 3, 1, 1, 1, 1)
        );
        masks[wire::MEDIUM] = 2;
        assert!(Survey::read([9, 3], &masks).is_none());
        assert!(Survey::read([9, 3], &[]).is_none());
    }

    #[test]
    fn header_validates_demand_against_the_original_survey() {
        let s = Survey {
            eligible: 10,
            groups: 100,
            sampled: 10,
            ..Default::default()
        };
        let update = |s: Survey, words: &[u32]| s.update(words, 80, [10, 12]);
        let observed = update(s, &[80, 1, 110]).unwrap();
        assert_eq!(observed.attempts, Some(110));
        assert_eq!(observed.choose(64, &[(64, 80)]), 0);
        for invalid in [
            &[79, 1, 110][..],
            &[80, 0, 110],
            &[80, 1, 121],
            &[75, 1, 75],
            &[0, 1, 0],
            &[],
        ] {
            assert!(update(observed, invalid).is_none());
        }
    }

    #[test]
    fn fragment_requires_a_sparse_long_tail() {
        let mut s = Survey {
            sampled: 1024,
            groups: 16384,
            clear: 1024,
            eligible: 16384,
            tail: 14000,
            ..Survey::default()
        };
        let tiers = [(64, wire::CAPACITY)];
        assert_eq!(s.choose(0, &tiers), 64);
        s.fragment = true;
        assert_eq!(s.choose(0, &tiers), 0);
        s.eligible = 4096;
        s.tail = 3000;
        assert_eq!(s.choose(0, &tiers), 64);
        assert!(
            s.update(
                &[65536, wire::RESUME_WIDTH as u32, 65536],
                wire::CAPACITY,
                [1024, 512]
            )
            .is_some()
        );
        s.tail = 48;
        assert_eq!(s.choose(0, &tiers), 0);
    }

    #[test]
    fn cost_thresholds_and_overflow() {
        let tiers = [
            (64, 500_000),
            (128, 1_000_000),
            (256, 2_000_000),
            (512, 4_000_000),
        ];
        let mut s = Survey {
            groups: 250_000,
            sampled: 2000,
            clear: 1900,
            eligible: 24000,
            tail: 12000,
            ..Default::default()
        };
        assert_eq!(s.choose(0, &tiers), 512);
        assert_eq!(s.choose(512, &tiers[..2]), 128);
        assert_eq!(s.choose(0, &tiers[..1]), 0);
        assert_eq!(s.choose(0, &[]), 0);
        s.groups = 40000;
        assert_eq!(s.choose(0, &tiers), 128);
        assert_eq!(s.choose(64, &tiers), 64);
        assert_eq!(s.choose(128, &tiers), 128);
        s.groups = 32000;
        assert_eq!(s.choose(128, &tiers), 64);
        s.tail = 2200;
        assert_eq!(s.choose(0, &tiers), 0);
        assert_eq!(s.choose(64, &tiers), 64);
        s.tail = 20;
        assert_eq!(s.choose(64, &tiers), 0);
        s.tail = 24000;
        s.clear = 700;
        assert_eq!(s.choose(0, &tiers), 0);
    }
}
