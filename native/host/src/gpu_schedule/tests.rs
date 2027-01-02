use super::*;

#[test]
fn measured_material_budget_honors_slow_observations_and_recovery() {
    let mut profile = Profile::cold(WorkloadKind::Beauty);
    assert_eq!(
        profile.material_rays(WorkloadKind::Beauty, false),
        MATERIAL_RAYS
    );
    profile.observe(u64::from(FINE_RAYS), 0.2);
    assert!(profile.material_rays(WorkloadKind::Beauty, false) > BEAUTY_RAYS);
    assert_eq!(
        profile.material_rays(WorkloadKind::Beauty, true),
        REPLAY_RAYS
    );
    profile.observe(u64::from(FINE_RAYS), COMPUTE_TARGET_MS * 2.);
    assert!(profile.material_rays(WorkloadKind::Beauty, false) < FINE_RAYS);
    profile.record_hang(FINE_RAYS);
    for _ in 0..64 {
        profile.observe(u64::from(FINE_RAYS), 0.2);
    }
    assert!(profile.material_rays(WorkloadKind::Beauty, false) <= REPLAY_RAYS);
}

#[test]
fn slow_in_flight_strip_shrinks_unsubmitted_rows_without_gaps() {
    use sampling_batch::dispatch::Raster;
    let raster = Raster::new([1920, 1083], 8);
    let mut pressure = StripPressure::default();
    let kind = WorkloadKind::Beauty;
    let mut profile = Profile::cold(kind);
    assert_eq!(
        pressure.temporal_budget(kind, profile, false, true),
        REPLAY_RAYS
    );
    profile.observe(1920 * 8, 0.3);
    let budget = |q: &StripPressure, p| q.temporal_budget(kind, p, false, true);
    let mut y = 0;
    for expected in [0, 40] {
        let (row, _, rays) = raster
            .next_strip(&mut y, budget(&pressure, profile))
            .unwrap();
        assert_eq!((row, rays), (expected, 1920 * 40));
        pressure.submit(rays);
    }
    pressure.retire(
        native_completion::StripTiming {
            gpu_ms: Some(COMPUTE_TARGET_MS * 1.5),
            queue_ms: Some(2.),
        },
        |rays, ms| profile.observe(u64::from(rays), ms),
    );
    assert_eq!(pressure.ahead(), STRIPS_AHEAD);
    let (row, _, rays) = raster
        .next_strip(&mut y, budget(&pressure, profile))
        .unwrap();
    assert_eq!((row, rays, y), (80, 1920 * 16, 96));
    pressure.submit(rays);
    // The second already-submitted strip still carries the original size.
    pressure.retire(
        native_completion::StripTiming {
            gpu_ms: Some(COMPUTE_TARGET_MS * 2.5),
            queue_ms: Some(2.),
        },
        |rays, ms| {
            assert_eq!(rays, 1920 * 40);
            profile.observe(u64::from(rays), ms);
        },
    );
    let mut covered = y;
    while let Some((row, _, rays)) = raster.next_strip(&mut y, budget(&pressure, profile)) {
        assert_eq!(row, covered);
        assert_eq!(rays, 1920 * (1083 - row).min(8));
        covered += rays / 1920;
    }
    assert_eq!(covered, 1083);
}

#[test]
fn external_queue_delay_limits_only_the_current_frame() {
    let mut pressure = StripPressure::default();
    let mut profile = Profile::cold(WorkloadKind::Beauty);
    profile.observe(1920 * 8, 0.3);
    let budget = |p: &StripPressure| p.temporal_budget(WorkloadKind::Beauty, profile, false, true);
    assert_eq!(budget(&pressure), FINE_RAYS);
    pressure.submit(FINE_RAYS);
    pressure.retire(
        native_completion::StripTiming {
            gpu_ms: Some(4.),
            queue_ms: Some(20.),
        },
        |_, ms| assert_eq!(ms, 4.),
    );
    assert_eq!(pressure.ahead(), 1);
    assert_eq!(budget(&pressure), MIN_RAYS);
    assert!((1..=2).contains(&pressure.yield_interval().unwrap().as_millis()));
    let fresh = StripPressure::default();
    assert_eq!(fresh.ahead(), STRIPS_AHEAD);
    assert_eq!(budget(&fresh), FINE_RAYS);
    assert!(fresh.yield_interval().is_none());
    assert!(Profile::cold(WorkloadKind::SurfaceAov).effective_rays(false) < FINE_RAYS);
}

#[test]
fn guide_budget_tracks_actual_probe_size_and_backs_off_in_sweep() {
    let kind = WorkloadKind::SurfaceAov;
    let mut profile = Profile::cold(kind);
    for _ in 0..6 {
        profile.observe(1920 * 16, 0.4);
    }
    let mut pressure = StripPressure::default();
    let budget = |p: &StripPressure| p.temporal_budget(kind, profile, false, true);
    let sample = |p: &mut StripPressure, rays, ms, wall_ms| {
        p.submit(rays);
        p.retire(
            native_completion::StripTiming {
                gpu_ms: Some(ms),
                queue_ms: Some(wall_ms - ms),
            },
            |_, _| {},
        );
    };
    pressure.begin_sweep(true);
    assert_eq!(budget(&pressure), VIEWPORT_RAYS);
    sample(&mut pressure, 1920 * 8, 0.23, 1.);
    assert_eq!(budget(&pressure), BEAUTY_RAYS);
    let raster = sampling_batch::dispatch::Raster::new([1920, 1080], 8);
    let mut y = 8;
    let mut count = 1;
    while let Some((_, _, rays)) = raster.next_strip(&mut y, budget(&pressure)) {
        count += 1;
        sample(&mut pressure, rays, 1.7, 2.);
    }
    assert_eq!((count, y), (9, 1080));
    assert_eq!(budget(&pressure), BEAUTY_RAYS);
    assert_eq!(
        pressure.temporal_budget(kind, profile, true, true),
        REPLAY_RAYS
    );
    sample(&mut pressure, 1920 * 136, 18., 19.);
    assert_eq!(budget(&pressure), VIEWPORT_RAYS);

    // The same elapsed time on a smaller probe leaves too little headroom.
    pressure.begin_sweep(true);
    sample(&mut pressure, 1920 * 8, 0.5, 1.);
    sample(&mut pressure, 1920 * 40, 0.6, 1.);
    assert_eq!(budget(&pressure), FINE_RAYS);
    pressure.begin_sweep(true);
    sample(&mut pressure, 1920 * 16, 0.5, 1.);
    assert_eq!(budget(&pressure), BEAUTY_RAYS);
    sample(&mut pressure, 1920 * 136, 1., 30.);
    assert_eq!(budget(&pressure), FINE_RAYS);
    assert_eq!(pressure.ahead(), 1);
}

#[test]
fn cheap_guides_coalesce_under_pressure_without_lifting_replay_caps() {
    use sampling_batch::dispatch::Raster;
    let mut pressure = StripPressure::default();
    let kind = WorkloadKind::SurfaceAov;
    let mut profile = Profile::cold(kind);
    // A queued beauty strip limits concurrency for the rest of this frame.
    pressure.submit(VIEWPORT_RAYS);
    pressure.retire(
        native_completion::StripTiming {
            gpu_ms: Some(7.),
            queue_ms: Some(23.),
        },
        |_, _| {},
    );
    let fast = native_completion::StripTiming {
        gpu_ms: Some(0.23),
        queue_ms: Some(0.77),
    };
    let budget = |p: &StripPressure, profile| p.temporal_budget(kind, profile, false, true);
    assert_eq!(budget(&pressure, profile), MIN_RAYS);
    pressure.begin_sweep(true);
    pressure.submit(MIN_RAYS);
    pressure.retire(fast, |_, _| {});
    assert_eq!(budget(&pressure, profile), VIEWPORT_RAYS);
    // A late center completion must not qualify the material pass.
    pressure.submit(VIEWPORT_RAYS);
    pressure.begin_sweep(true);
    pressure.retire(fast, |_, _| {});
    assert_eq!(budget(&pressure, profile), MIN_RAYS);
    for _ in 0..2 {
        profile.observe(1920 * 16, 0.4);
    }
    let raster = Raster::new([1920, 1080], 8);
    let mut y = 0;
    let mut count = 0;
    while let Some((_, _, rays)) = raster.next_strip(&mut y, budget(&pressure, profile)) {
        count += 1;
        pressure.submit(rays);
        pressure.retire(fast, |_, _| {});
    }
    assert_eq!((count, y), (28, 1080));
    assert_eq!(pressure.ahead(), 1);
    assert!(pressure.yield_interval().is_some());
    assert_eq!(
        pressure.temporal_budget(kind, profile, true, true),
        REPLAY_RAYS
    );
    let mut capped = profile;
    capped.record_hang(REPLAY_RAYS);
    assert_eq!(budget(&pressure, capped), MIN_RAYS);
    pressure.submit(FINE_RAYS);
    pressure.retire(
        native_completion::StripTiming {
            gpu_ms: Some(STRIP_GROWTH_MS),
            ..fast
        },
        |_, _| {},
    );
    assert_eq!(budget(&pressure, profile), MIN_RAYS);
    pressure.begin_sweep(false);
    pressure.submit(MIN_RAYS);
    pressure.retire(fast, |_, _| {});
    assert_eq!(budget(&pressure, profile), MIN_RAYS);
}

#[test]
fn contended_guides_project_each_sweep_without_relaxing_queue_or_recovery_limits() {
    let kind = WorkloadKind::SurfaceAov;
    let profile = Profile::cold(kind);
    let mut pressure = StripPressure::default();
    let budget = |p: &StripPressure| p.temporal_budget(kind, profile, false, true);
    let sample = |p: &mut StripPressure, rays, ms| {
        p.submit(rays);
        p.retire(
            native_completion::StripTiming {
                gpu_ms: Some(ms),
                queue_ms: Some(QUEUE_BACKOFF_MS + 1.),
            },
            |_, _| {},
        );
    };
    sample(&mut pressure, MIN_RAYS, 1.);
    pressure.begin_sweep(true);
    assert_eq!(budget(&pressure), MIN_RAYS);
    sample(&mut pressure, MIN_RAYS, LIGHT_AOV_MS);
    assert_eq!(budget(&pressure), VIEWPORT_RAYS);
    sample(&mut pressure, VIEWPORT_RAYS, STRIP_GROWTH_MS * 0.75);
    assert_eq!(budget(&pressure), VIEWPORT_RAYS);
    assert_eq!(
        pressure.temporal_budget(kind, profile, true, true),
        REPLAY_RAYS
    );
    let mut capped = profile;
    capped.record_hang(REPLAY_RAYS);
    assert_eq!(
        pressure.temporal_budget(kind, capped, false, true),
        MIN_RAYS
    );

    pressure.begin_sweep(true);
    assert_eq!(budget(&pressure), MIN_RAYS);
    sample(&mut pressure, MIN_RAYS, STRIP_GROWTH_MS / 2.);
    assert_eq!(budget(&pressure), MIN_RAYS * 2);
    sample(&mut pressure, MIN_RAYS * 2, STRIP_GROWTH_MS / 4.);
    assert_eq!(budget(&pressure), MIN_RAYS * 2);
    sample(&mut pressure, MIN_RAYS * 2, STRIP_GROWTH_MS);
    assert_eq!(budget(&pressure), MIN_RAYS);
    assert_eq!(pressure.ahead(), 1);
    assert!(pressure.yield_interval().is_some());
}

#[test]
fn cold_start_is_conservative_and_scales_up_with_hysteresis() {
    let mut p = Profile::default();
    assert_eq!(p.effective_rays(false), FINE_RAYS);
    assert_eq!(p.effective_rays(true), REPLAY_RAYS);
    // First fast observation starts hysteresis streak without growing yet.
    p.observe(80_000, 0.5);
    assert_eq!(p.effective_rays(false), FINE_RAYS);
    // Second fast observation doubles up toward BEAUTY_RAYS.
    p.observe(80_000, 0.5);
    assert_eq!(p.effective_rays(false), FINE_RAYS * 2);
    // Two more fast observations reach BEAUTY_RAYS.
    p.observe(160_000, 1.0);
    p.observe(160_000, 1.0);
    assert_eq!(p.effective_rays(false), BEAUTY_RAYS);
}

#[test]
fn slow_observations_back_off_immediately() {
    let mut p = Profile::default();
    p.observe(80_000, COMPUTE_TARGET_MS * 2.5);
    let budget = p.effective_rays(false);
    assert_eq!(budget, 20_000);
}

#[test]
fn recoverable_hang_imposes_sticky_ceiling_below_failing_granularity() {
    let mut p = Profile::default();
    p.record_hang(FINE_RAYS);
    assert_eq!(p.effective_rays(false), REPLAY_RAYS);
    assert_eq!(p.effective_rays(true), REPLAY_RAYS);
    // Even after many fast observations, the sticky hang cap must hold.
    for _ in 0..10 {
        p.observe(20_000, 0.1);
    }
    assert_eq!(p.effective_rays(false), REPLAY_RAYS);
    // A second hang at REPLAY_RAYS drops to MIN_RAYS.
    p.record_hang(REPLAY_RAYS);
    assert_eq!(p.effective_rays(false), MIN_RAYS);
}

#[test]
fn reuse_only_measured_single_strip_costs_until_a_hang() {
    let mut p = Profile::default();
    assert_eq!(p.sample_ms(32_000), None);
    p.observe(80_000, 4.);
    assert_eq!(p.sample_ms(40_000), Some(2.));
    assert_eq!(p.sample_ms(100_000), None);
    p.observe(80_000, 20.);
    assert_eq!(p.sample_ms(40_000), Some(10.));
    p.record_hang(80_000);
    p.observe(20_000, 1.);
    assert_eq!(p.sample_ms(10_000), None);
}

#[test]
fn cold_start_sample_budget_bounds_total_rays() {
    assert_eq!(Governor::cold_start_samples(32 * 32, 4), 4);
    assert_eq!(Governor::cold_start_samples(256 * 256, 4), 1);
    assert_eq!(Governor::cold_start_samples(640 * 360, 4), 1);
    assert_eq!(Governor::cold_start_samples(1920 * 1080, 4), 1);
}

#[test]
fn queued_aovs_pay_for_one_chain_per_capacity_tile_and_keep_recovery() {
    use sampling_batch::dispatch::{Raster, Sweep};
    let kind = WorkloadKind::SurfaceAov;
    let mut profile = Profile::cold(kind);
    let edge = crate::layout::continuation::EDGE as u32;
    for [w, h] in [[320u32, 184], [1280, 720], [1920, 1080], [1919, 1079]] {
        let slots = w.next_multiple_of(edge) * h.next_multiple_of(edge);
        for capacity in [slots, 64 * w.next_multiple_of(edge)] {
            let raster = Raster::new([w, h], edge).with_query_slots(Some(capacity));
            assert!(raster.queued_sweep(kind));
            let budget = profile.material_rays(kind, false);
            let mut row = 0;
            let strips: Vec<_> = raster.strips(Sweep::Rays(budget)).collect();
            assert_eq!(strips.len(), slots.div_ceil(capacity) as usize);
            for (start, grid) in strips {
                let (stream_start, streamed, _) = raster.next_strip(&mut row, budget).unwrap();
                assert_eq!((start, grid), (stream_start, streamed));
                assert!(
                    grid.extent[0].next_multiple_of(edge) * grid.extent[1].next_multiple_of(edge)
                        <= capacity
                );
            }
            assert_eq!(row, h);
        }
        assert!(!Raster::new([w, h], edge).queued_sweep(kind));
    }
    profile.observe(1280 * 720, 15.);
    assert!(profile.material_rays(kind, false) >= 1280 * 720);
    assert!(profile.material_rays(kind, true) <= REPLAY_RAYS);
    profile.observe(u64::from(VIEWPORT_RAYS), COMPUTE_TARGET_MS * 2.);
    assert!(profile.material_rays(kind, false) < VIEWPORT_RAYS);
    profile.record_hang(VIEWPORT_RAYS);
    assert!(profile.material_rays(kind, false) <= REPLAY_RAYS);
}
