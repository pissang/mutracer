//! Metal-only comparison of ordinary, fully loaded and demand-paged traversal.
//! Run the ignored native_page_probe test with an AOT archive. For a single
//! slot use GRID=256 PANELS=1 WIDTH=256 HEIGHT=192 SPP=2 GPU=1 REPS=9.
//! AUTO_BYTES selects a single route by geometry budget instead of comparing.
mod lru;
mod route;
use super::*;
use crate::sampling_batch::{Uploads, dispatch::Trace};
use lru::{Cache as Pager, Source};
use route::*;
use std::cell::RefCell;
use std::time::Instant;

const PAGES: usize = 6;

fn vertices() -> usize {
    6 * (grid() * grid() + usize::from(std::env::var_os("PANELS").is_some()))
}
fn counts_per_page() -> Vec<usize> {
    let mut c = vec![vertices(); PAGES];
    if std::env::var("WALL").as_deref() == Ok("open") {
        assert_eq!(grid() % 4, 0);
        c[0] -= grid() * grid() / 4 * 6;
    }
    if std::env::var_os("UNEVEN").is_some() {
        let change = vertices() / 24 * 6;
        c[1] -= change;
        c[2] += change;
    }
    c
}
fn grid() -> usize {
    std::env::var("GRID")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1)
}

// Same closed box and material as the engine continuation test, with duplicated
// vertices so a face never straddles two attribute pages.
fn soup() -> (Vec<u8>, usize) {
    use layout::geometry as g;
    let (base, camera) = room();
    let mut w: Vec<u32> = bytemuck::pod_collect_to_vec(&base);
    let geo = w[h::GEOMETRY_OFFSET] as usize;
    let pos = w[geo + g::POSITION] as usize;
    let idx = w[geo + g::INDICES] as usize;
    let v = w.split_off(pos);
    let n = grid();
    assert!((1..=512).contains(&n));
    let wall = std::env::var("WALL").ok();
    for (page, face) in v[idx - pos..].chunks_exact(6).enumerate() {
        let rear = wall.is_some() && page == 1;
        let face = if rear {
            &v[idx - pos..idx - pos + 6]
        } else {
            face
        };
        let at = |corner: usize, k: usize| f32::from_bits(v[face[corner] as usize * 3 + k]);
        let mut quad = |x: f32, y: f32, span: f32, scale: f32| {
            for (u, v) in [(0., 0.), (1., 0.), (1., 1.), (0., 0.), (1., 1.), (0., 1.)] {
                for k in 0..3 {
                    let origin = at(0, k);
                    let a = at(1, k) - origin;
                    let b = at(5, k) - origin;
                    let value = origin * scale + (x + span * u) * a + (y + span * v) * b;
                    w.push(if rear && k == 2 { -2f32 } else { value }.to_bits());
                }
            }
        };
        let step = 1. / n as f32;
        for y in 0..n {
            for x in 0..n {
                if page == 0
                    && wall.as_deref() == Some("open")
                    && (n / 4..3 * n / 4).contains(&x)
                    && (n / 4..3 * n / 4).contains(&y)
                {
                    continue;
                }
                quad(x as f32 * step, y as f32 * step, step, 1.);
            }
        }
        if std::env::var_os("PANELS").is_some() {
            quad(0.05, 0.15, 0.26, 0.56);
        }
    }
    let count = ((w.len() - pos) / 3) as u32;
    w[geo + g::INDEX_COUNT] = count;
    assert_eq!(count as usize, counts_per_page().iter().sum::<usize>());
    w[geo + g::VERTEX_COUNT] = count;
    w[geo + g::INDICES] = w.len() as u32;
    w.extend(0..count);
    w[h::LENGTH] = w.len() as u32;
    (bytemuck::cast_slice(&w).to_vec(), camera)
}
fn probe_layout(shader: &str) -> (usize, usize) {
    use wgpu::naga::{TypeInner, front::wgsl};
    let module = wgsl::parse_str(shader).unwrap_or_else(|e| panic!("{}", e.emit_to_string(shader)));
    let (_, q) = module
        .global_variables
        .iter()
        .find(|(_, v)| {
            v.binding.as_ref().is_some_and(|b| {
                b.group == layout::group::OUTPUT as u32 && b.binding == wire::BINDING as u32
            })
        })
        .unwrap();
    let TypeInner::Struct { members, .. } = &module.types[q.ty].inner else {
        panic!()
    };
    let paths = members.last().unwrap();
    let TypeInner::Array { stride, .. } = module.types[paths.ty].inner else {
        panic!()
    };
    eprintln!(
        "layout header={} stride={} fields={:?}",
        paths.offset,
        stride,
        members
            .iter()
            .map(|m| (&m.name, m.offset))
            .collect::<Vec<_>>()
    );
    assert_eq!(paths.offset, 176);
    (paths.offset as usize, stride as usize)
}

fn read(gpu: &GpuDevice, b: &wgpu::Buffer, len: usize) -> Vec<u32> {
    bytemuck::pod_collect_to_vec(
        &gpu.queue
            .read_buffer(&gpu.device, b.slice(..len as u64))
            .unwrap(),
    )
}

// Sample this process's Metal buffer and texture allocations in a separate
// process per mode. Readback of the final image and audit is outside the window.
// Conservative process-level admission. RSS can already contain Metal pages,
// so adding Metal allocation size may double count. Scratch is an estimate,
// not a hard allocator bound for native libraries.
fn rss() -> usize {
    unsafe extern "C" {
        fn proc_pidinfo(
            pid: i32,
            flavor: i32,
            arg: u64,
            buf: *mut std::ffi::c_void,
            size: i32,
        ) -> i32;
    }
    let mut words = [0u64; 32];
    let len = unsafe {
        proc_pidinfo(
            std::process::id() as i32,
            4,
            0,
            words.as_mut_ptr().cast(),
            std::mem::size_of_val(&words) as i32,
        )
    };
    assert!(len >= 16);
    words[1] as usize
}
fn budget_check(device: &wgpu::Device, extra: usize) -> std::result::Result<usize, String> {
    let limit = std::env::var("UNIFIED_MIB")
        .ok()
        .map(|s| s.parse::<usize>().unwrap())
        .unwrap_or(8192)
        * 1024
        * 1024;
    let required = rss() + allocated(device) + extra;
    if required > limit {
        return Err(format!(
            "unified budget rejected before dispatch: required={required} limit={limit}"
        ));
    }
    Ok(required)
}
struct Meter {
    stop: std::sync::mpsc::Sender<()>,
    worker: std::thread::JoinHandle<(usize, usize)>,
}
fn allocated(device: &wgpu::Device) -> usize {
    use objc2_metal::MTLDevice;
    let hal = unsafe { device.as_hal::<wgpu::hal::api::Metal>() }.unwrap();
    hal.raw_device().currentAllocatedSize()
}
impl Meter {
    fn new(device: &wgpu::Device) -> Self {
        let device = device.clone();
        let (stop, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let mut peak = 0;
            let mut resident = 0;
            loop {
                peak = peak.max(allocated(&device));
                resident = resident.max(rss());
                match rx.recv_timeout(std::time::Duration::from_micros(250)) {
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    _ => return (peak, resident),
                }
            }
        });
        Self { stop, worker }
    }
    fn finish(self) -> (usize, usize) {
        self.stop.send(()).unwrap();
        self.worker.join().unwrap()
    }
}

fn record_bytes(n: usize, header: usize, stride: usize, budget: usize) -> Option<usize> {
    let required = n.checked_mul(stride)?.checked_add(header)?;
    (required <= budget).then_some(required)
}

struct Driver<'a> {
    scene: &'a GpuScene,
    pages: &'a Source,
    cache: RefCell<Pager>,
    ordered: bool,
    feedback: Option<wgpu::Buffer>,
    size: [u32; 2],
    stride: usize,
    header: usize,
}
impl Driver<'_> {
    fn sample(
        &self,
        target: &Target,
        sample: u32,
        cold: bool,
        trace: bool,
        cancel_partial: bool,
    ) -> Option<(usize, usize, usize, usize)> {
        let gpu = &self.scene.gpu;
        let q = target.continuation.as_ref().unwrap();
        let dispatch = q.dispatch().unwrap();
        let n = self.size[0] * self.size[1];
        assert!(self.header + self.stride * n as usize <= q.paths.size() as usize);
        let mut cache = self.cache.borrow_mut();
        let mut header = vec![0u32; self.header / 4];
        header[0] = n;
        header[6] = if cold { 0 } else { u32::MAX };
        cache.table(&mut header);
        let mut uploads = Uploads::new(gpu, target);
        uploads.frame(target, sample);
        uploads.write(&q.paths, 0, bytemuck::cast_slice(&header));
        gpu.queue.submit(uploads.commands([]));
        let entry = Trace::target(self.scene, target);
        let RayPipeline::Compute(main, graphs) = entry.pipeline else {
            panic!()
        };
        assert!(graphs.is_empty());
        let mut loads = 0;
        loop {
            let mut enc = gpu.device.create_command_encoder(&Default::default());
            {
                let mut pass = enc.begin_compute_pass(&Default::default());
                if loads > 0 {
                    dispatch.prepare(&mut pass);
                }
                pass.set_pipeline(main);
                for (k, g) in entry.groups(&target.groups[0]).into_iter().enumerate() {
                    pass.set_bind_group(k as u32, g, &[]);
                }
                if loads == 0 {
                    let edge = wire::EDGE as u32;
                    pass.dispatch_workgroups(
                        self.size[0].div_ceil(edge),
                        self.size[1].div_ceil(edge),
                        1,
                    );
                } else {
                    pass.dispatch_workgroups_indirect(&dispatch.args, 0);
                }
            }
            cache.submitted();
            if let Some(staging) = &self.feedback {
                // Copy only the fixed header. The submit also schedules the mapping,
                // so no second submission or per-fault buffer allocation is needed.
                enc.copy_buffer_to_buffer(&q.paths, 0, staging, 0, self.header as u64);
                let (send, recv) = std::sync::mpsc::sync_channel(1);
                enc.map_buffer_on_submit(staging, wgpu::MapMode::Read, .., move |v| {
                    send.send(v).unwrap()
                });
                gpu.queue.submit([enc.finish()]);
                GpuDevice::wait(&gpu.device).unwrap();
                recv.recv_timeout(std::time::Duration::from_secs(5))
                    .unwrap()
                    .unwrap();
                header.copy_from_slice(bytemuck::cast_slice(
                    &staging.slice(..).get_mapped_range().unwrap(),
                ));
                staging.unmap();
            } else {
                gpu.queue.submit([enc.finish()]);
                header = read(gpu, &q.paths, self.header);
            }
            cache.complete(header[19]);
            assert_eq!(
                header[18], 0,
                "unsupported tie, layout or query count {header:?}"
            );
            let pending = &header[8..8 + PAGES];
            let waiting: u32 = pending.iter().sum();
            assert_eq!(waiting + header[17], n, "lost path {header:?}");
            if cancel_partial && waiting != 0 && header[17] > 0 {
                eprintln!(
                    "discarding private target after {loads} loads. completed={} waiting={waiting}",
                    header[17]
                );
                return None;
            }
            if waiting == 0 {
                break;
            }
            assert!(cold && loads < 1000, "stalled {header:?}");
            // A query advances monotonically in page order. Let earlier
            // cursors join a later page before uploading it. Skip empty bins.
            let page = if self.ordered {
                (0..PAGES)
                    .map(|i| (header[6] as usize + i) % PAGES)
                    .find(|&i| pending[i] != 0)
                    .unwrap()
            } else {
                pending.iter().enumerate().max_by_key(|e| e.1).unwrap().0
            };
            if trace && cold {
                eprintln!("touch bits={} locations={:?}", header[19], &header[20..44]);
            }
            if trace {
                eprintln!(
                    "load={loads} page={page} pending={pending:?} done={}",
                    header[17]
                );
            }
            assert_ne!(header[6], page as u32 + 1);
            cache.load(self.pages, page, self.scene, trace);
            header[0] = header[8 + page];
            header[6] = page as u32 + 1;
            header[8 + page] = 0;
            header[19] = 0;
            cache.table(&mut header);
            gpu.queue
                .write_buffer(&q.paths, 0, bytemuck::cast_slice(&header));
            loads += 1;
        }
        assert_eq!(header[5], header[14] + header[15]);
        assert_eq!(header[17], n);
        eprintln!(
            "feedback sample={sample} loads={loads} maxMain={} maxShadow={} completed={}",
            header[3], header[4], header[17]
        );
        if cold && std::env::var_os("REQUIRE_MISS").is_some() {
            assert!(
                header[14] > 0 && header[15] > 0 && header[16] > 0,
                "no real misses {header:?}"
            );
        }
        Some((
            loads,
            header[14] as usize,
            header[15] as usize,
            header[16] as usize,
        ))
    }
    fn diagnostics(&self, t: &Target) -> Vec<u32> {
        let n = (self.size[0] * self.size[1]) as usize;
        let raw = read(
            &self.scene.gpu,
            &t.continuation.as_ref().unwrap().paths,
            self.header + self.stride * n,
        );
        let mut data = vec![];
        let mut work = [0u64; 3];
        let mut ids = std::collections::BTreeSet::new();
        for record in raw[self.header / 4..].chunks_exact(self.stride / 4) {
            let end = &record[record.len() - 12..];
            assert_eq!(end[3], 1, "missing primary {end:?}");
            assert!(f32::from_bits(end[0]) > 0.);
            ids.insert(end[1]);
            for i in 0..3 {
                work[i] += end[8 + i] as u64;
            }
            data.extend_from_slice(end);
        }
        eprintln!(
            "primaryIDs={id_count} mainTri={} shadowTri={} shaded={}",
            work[0],
            work[1],
            work[2],
            id_count = ids.len()
        );
        assert!(ids.len() >= 2 && work[2] > n as u64);
        data
    }
}
fn compare(tag: &str, actual: &[u32], expected: &[u32], float: bool) -> usize {
    assert_eq!(actual.len(), expected.len());
    let mut max = 0f32;
    let mut diff = 0;
    let mut first = None;
    for (k, (&x, &y)) in actual.iter().zip(expected).enumerate() {
        if float {
            let (a, b) = (f32::from_bits(x), f32::from_bits(y));
            assert!(a.is_finite() && b.is_finite());
            max = max.max((a - b).abs());
        }
        if x != y {
            diff += 1;
            first.get_or_insert((k, x, y));
        }
    }
    eprintln!(
        "compare {tag} words={} diff={diff} maxAbs={max} first={first:?}",
        actual.len()
    );
    diff
}

#[test]
#[ignore = "Metal GPU, experimental software geometry pager"]
fn native_page_probe() {
    let _test = crate::abi_test_lock();
    let _entry = crate::entry_lock();
    let gpu = GpuDevice::with_fragment_request(0, false).unwrap();
    eprintln!("device {:?} {:?}", gpu.info.name, gpu.info.backend);
    assert_eq!(gpu.info.backend, wgpu::Backend::Metal);
    let prep = Instant::now();
    let (input, offset) = soup();
    eprintln!(
        "triangles={} panel={} inputBytes={}",
        counts_per_page().iter().sum::<usize>() / 3,
        std::env::var_os("PANELS").is_some(),
        input.len()
    );
    let camera = &input[offset..offset + 128];
    let env = |key: &str, default: u32| {
        std::env::var(key)
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(default)
    };
    let width = env("WIDTH", 65);
    let size = [width, env("HEIGHT", 37)];
    let samples = env("SPP", 1);
    let reps = env("REPS", 1);
    let settings = settings::RenderSettings {
        seed: env("SEED", 12345),
        bounces: 6,
        max_samples: 8,
        sample_sequence_offset: 384,
        ..Default::default()
    };

    // Tests can request a five-way comparison. For a real admission only
    // prepare the selected scene. The ordinary branch exits before pagination.
    let automatic = std::env::var("AUTO_BYTES")
        .ok()
        .map(|v| v.parse::<usize>().unwrap());
    let only = if let Some(budget) = automatic {
        let bound = ordinary_upper(&input);
        let selected = route(budget, bound);
        eprintln!("admission route={selected:?} bound={bound:?} budget={budget}");
        if selected == Route::Ordinary {
            return resident_check(&gpu, &input, offset, budget, size, samples, reps, &settings);
        }
        Some(4)
    } else {
        std::env::var("ONLY")
            .ok()
            .map(|x| x.parse::<u32>().unwrap())
    };
    let base = (only.is_none() || only == Some(0)).then(|| {
        let (scene, assets, state) = scene::prepare_retained(&input, false).unwrap();
        let full = GpuScene::new(scene, &Default::default(), &assets, gpu.clone())
            .unwrap()
            .0;
        (full, state)
    });
    eprintln!(
        "ordinary preparation (when enabled) ms={:.3}",
        prep.elapsed().as_secs_f64() * 1000.
    );
    let prep = Instant::now();
    let full = base.as_ref().map(|x| &x.0);
    *crate::tinybvh::PAGE_RANGES.lock().unwrap() = Some(counts_per_page());
    let (mut scene, mut assets, retained) = scene::prepare_retained(&input, false).unwrap();
    crate::tinybvh::PAGE_RANGES.lock().unwrap().take();
    eprintln!("prepMs={:.3}", prep.elapsed().as_secs_f64() * 1000.);
    let packet = |request| {
        let state = if request == 0 {
            &base.as_ref().unwrap().1
        } else {
            &retained
        };
        state
            .target_with_reflections(
                &settings,
                size,
                0,
                0,
                false,
                camera,
                &Default::default(),
                scene::TargetInputs::Beauty,
                false,
                false,
                None,
                request,
            )
            .unwrap()
    };
    let p = packet(wire::SURFACE);
    assert_eq!(p.volume, wire::SURFACE);
    let (header, stride) = probe_layout(p.shader.as_ref().unwrap());
    let attr = layout::resource::ATTRIBUTES;
    let native = scene.native_layout.as_mut().unwrap();
    assert_eq!(native.attribute_stride_bytes, 16);
    let bytes = native.attribute_stride_bytes * vertices();
    let raw = assets.get_mut(&AssetId::Packet(attr)).unwrap();
    eprintln!(
        "input attr={} stride={} page={bytes} fullBuffer={} size={size:?} samples={samples} seed={}",
        raw.len(),
        native.attribute_stride_bytes,
        full.as_ref().map_or(0, |x| x.buffers[&attr].size()),
        settings.seed
    );
    let counts = counts_per_page();
    assert_eq!(raw.len(), counts.iter().sum::<usize>() * 16);
    let pages = Source::new(std::mem::take(raw), &counts);
    *raw = vec![0; 16];
    native.attribute_capacity_bytes = Some(16);
    let bvh = layout::resource::BVH;
    let top = pages.top.len();
    assets.insert(AssetId::Packet(bvh), pages.top.clone());
    scene
        .buffers
        .iter_mut()
        .find(|b| b.id == attr)
        .unwrap()
        .size = 16;
    scene.buffers.iter_mut().find(|b| b.id == bvh).unwrap().size = top as u64;
    let bind = scene.bind_groups[layout::group::SCENE]
        .entries
        .iter_mut()
        .find(|b| b.id == attr && matches!(b.kind, BindingKind::Buffer))
        .unwrap();
    bind.id = bvh;
    let arena = |cap, direct| {
        let mut desc = scene.clone();
        if direct {
            desc.buffers.iter_mut().find(|b| b.id == bvh).unwrap().usage |=
                wgpu::BufferUsages::MAP_WRITE.bits();
        }
        desc.native_layout.as_mut().unwrap().bvh_capacity_bytes = Some(top + cap);
        GpuScene::new(desc, &Default::default(), &assets, gpu.clone())
            .unwrap()
            .0
    };
    let max_bvh = pages.max_tri * 80;
    let max_page = pages.max_tri * 128;
    let gpu_cap = automatic
        .map(|b| {
            b.checked_sub(top + 16)
                .expect("insufficient room for page metadata")
        })
        .unwrap_or_else(|| env("GPU_BYTES", (max_page * env("GPU", 1) as usize) as u32) as usize);
    let cpu_cap = env("CPU_BYTES", (max_bvh * env("CPU", 6) as usize) as u32) as usize;
    let cold = (only.is_none() || only == Some(2)).then(|| arena(gpu_cap, false));
    let direct = gpu
        .device
        .features()
        .contains(wgpu::Features::MAPPABLE_PRIMARY_BUFFERS)
        && std::env::var_os("STAGED").is_none();
    let opt = (only.is_none() || only == Some(4)).then(|| arena(gpu_cap, direct));
    let ordered = std::env::var_os("GREEDY").is_none();
    let fused = std::env::var_os("SEPARATE").is_none();
    eprintln!("optimized ordered={ordered} fused={fused} direct={direct}");
    let warm = (only.is_none() || only == Some(1) || only == Some(3))
        .then(|| arena(max_page * PAGES, false));
    if std::env::var_os("COARSE").is_none() && (opt.is_some() || warm.is_some()) {
        let start = Instant::now();
        let regions = pages.regions();
        eprintln!("regionMs={:.4}", start.elapsed().as_secs_f64() * 1000.);
        for r in [opt.as_ref(), warm.as_ref()].into_iter().flatten() {
            gpu.queue.write_buffer(&r.buffers[&bvh], 0, &regions);
        }
        gpu.queue.submit([]);
    }
    for (label, renderer) in [
        ("full", full),
        ("cold", cold.as_ref()),
        ("opt", opt.as_ref()),
        ("warm", warm.as_ref()),
    ] {
        if let Some(r) = renderer {
            assert!(!r.hwrt_shader && r.hardware.is_none());
            eprintln!(
                "scene={label} software=true hwrt=false attr={} bvh={} sceneBuffers={}",
                r.buffers[&attr].size(),
                r.buffers[&1].size(),
                r.buffers.values().map(|b| b.size()).sum::<u64>()
            );
        }
    }
    let n = (size[0] * size[1]) as usize;
    let scratch = header + n * stride;
    assert_eq!(record_bytes(n, header, stride, scratch), Some(scratch));
    assert_eq!(record_bytes(n, header, stride, scratch - 1), None);
    eprintln!("queue boundary success={scratch} rejected={}", scratch - 1);
    let mut reference = vec![];
    let mut resident = vec![];
    let mut audit = vec![];
    for round in 0..=reps {
        for offset in 0..5 {
            let mode = (offset + round) % 5;
            let demand = mode == 2 || mode == 4;
            if only.is_some_and(|v| v != mode) {
                continue;
            }
            let renderer = match mode {
                0 => full,
                2 => cold.as_ref(),
                4 => opt.as_ref(),
                _ => warm.as_ref(),
            }
            .unwrap();
            let mut cache = if demand {
                Pager::new(cpu_cap, gpu_cap)
            } else {
                Pager::new(max_bvh * PAGES, max_page * PAGES)
            };
            if mode == 1 || mode == 3 {
                for pg in 0..PAGES {
                    cache.load(&pages, pg, renderer, false);
                }
                gpu.queue.submit([]);
            }
            let driver = Driver {
                scene: renderer,
                pages: &pages,
                cache: RefCell::new(cache),
                ordered: mode == 4 && ordered,
                feedback: (mode == 4 && fused).then(|| {
                    gpu.device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("reusable page feedback"),
                        size: header as u64,
                        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    })
                }),
                size,
                stride,
                header,
            };
            let create = || {
                if mode == 0 {
                    make_target(renderer, packet(0), size, None).unwrap()
                } else {
                    // Reserve the test queue explicitly. Ordinary software scenes
                    // keep their normal eligibility and never plan a paging pass.
                    let request = renderer.continuation.reserve(
                        Config {
                            mode: wire::SURFACE,
                            budget: budget_mib(),
                        },
                        &renderer.gpu,
                        &renderer.layouts[layout::group::SCENE],
                        None,
                        adaptive::View::new(size, &[0; 128], false),
                        false,
                    );
                    let prepared = request
                        .try_packet(
                            |mode| Ok(packet(mode)),
                            |plan, mode| {
                                let scratch = record_bytes(n, header, stride, plan.size)
                                    .ok_or("reduce strip size before dispatch")?;
                                Queue::new(
                                    &Reservation {
                                        size: scratch,
                                        ..plan.clone()
                                    },
                                    mode,
                                )
                            },
                        )
                        .unwrap();
                    renderer.target(prepared, size, None).unwrap()
                }
            };
            if demand && round == 0 && std::env::var_os("CANCEL").is_some() {
                let scratch_target = create();
                assert!(
                    driver
                        .sample(&scratch_target, 0, true, false, true)
                        .is_none()
                );
                assert_eq!(scratch_target.samples, 0);
                drop(scratch_target);
                driver.cache.replace(Pager::new(cpu_cap, gpu_cap));
                eprintln!("cancelled before publishing, restarting with an independent target");
            }
            let mut t = create();
            assert_eq!(t.continuation.is_some(), mode != 0);
            assert!(!t.raster.fragment);
            GpuDevice::wait(&gpu.device).unwrap();
            if demand {
                let request = budget_check(&gpu.device, cpu_cap + max_page + pages.max_tri * 512);
                if std::env::var_os("EXPECT_REJECTION").is_some() {
                    eprintln!("expected rejection {}", request.unwrap_err());
                    return;
                }
                eprintln!(
                    "unifiedAdmission={} beforeAllocation={} processRSS={}",
                    request.unwrap(),
                    allocated(&gpu.device),
                    rss()
                );
            }
            let meter = only.map(|_| Meter::new(&gpu.device));
            let start = Instant::now();
            let mut totals = [0usize; 4];
            if mode == 3 {
                let paths = &t.continuation.as_ref().unwrap().paths;
                let mut init = vec![0u32; header / 4];
                init[6] = u32::MAX;
                driver.cache.borrow().table(&mut init);
                gpu.queue
                    .write_buffer(paths, 0, bytemuck::cast_slice(&init));
            }
            if mode == 0 || mode == 3 {
                renderer.add_samples(&mut t, samples).unwrap();
            } else {
                for sample in 0..samples {
                    let (l, m, s, d) = driver
                        .sample(
                            &t,
                            sample,
                            demand,
                            round == 0 && std::env::var_os("TRACE").is_some(),
                            false,
                        )
                        .unwrap();
                    totals[0] += l;
                    totals[1] += m;
                    totals[2] += s;
                    totals[3] += d;
                }
            }
            let ms = start.elapsed().as_secs_f64() * 1000.;
            if let Some(m) = meter {
                let (peak, resident) = m.finish();
                eprintln!(
                    "memory mode={mode} round={round} peak={} after={} rssPeak={resident}",
                    peak,
                    allocated(&gpu.device)
                );
            }
            if demand {
                driver.cache.borrow().report(mode, round);
            }
            eprintln!(
                "trial round={round} mode={mode} ms={ms:.5} uploads={} bytes={} mainMiss={} shadowMiss={} lateMiss={} queue={}",
                totals[0],
                if demand {
                    driver.cache.borrow().uploaded
                } else {
                    0
                },
                totals[1],
                totals[2],
                totals[3],
                t.continuation.as_ref().map_or(0, |q| q.paths.size())
            );
            if mode == 3 {
                let head = read(&gpu, &t.continuation.as_ref().unwrap().paths, header);
                assert_eq!(
                    head[17],
                    n as u32 * samples,
                    "failed resident variant {head:?}"
                );
                assert_eq!(head[14] + head[15] + head[18], 0);
            }
            let out = (0..4)
                .map(|k| {
                    let b = t.output(k).unwrap();
                    read(&gpu, b, b.size() as usize)
                })
                .collect::<Vec<_>>();
            let sum: f64 = out[0]
                .chunks_exact(4)
                .map(|c| f32::from_bits(c[0]) as f64)
                .sum();
            eprintln!("sumRed={sum}");
            assert!(sum > 0.);
            assert!(
                out[1]
                    .chunks_exact(4)
                    .all(|v| f32::from_bits(v[3]) == samples as f32)
            );
            if only.is_some() {
                continue;
            }
            if round == 0 && mode == 0 {
                reference = out.clone();
            }
            if round == 0 && mode == 1 {
                resident = out.clone();
            }
            if mode != 0 {
                let a = driver.diagnostics(&t);
                if round == 0 && mode == 1 {
                    audit = a.clone();
                }
                let d = if mode == 2 {
                    // A tighter cover can skip triangle tests. All other fields
                    // (including accepted shading work) must remain identical.
                    let visible = |v: &[u32]| {
                        v.iter()
                            .enumerate()
                            .filter(|(i, _)| !matches!(i % 12, 8 | 9))
                            .map(|(_, v)| *v)
                            .collect::<Vec<_>>()
                    };
                    compare("semantic", &visible(&a), &visible(&audit), false)
                } else {
                    compare("diagnostic", &a, &audit, false)
                };
                if round == 0 && mode == 4 {
                    for (name, range) in [
                        ("depth", 0..1),
                        ("ids", 1..4),
                        ("rng", 4..8),
                        ("work", 8..12),
                    ] {
                        let extract = |data: &[u32]| {
                            data.chunks_exact(12)
                                .flat_map(|v| v[range.clone()].iter().copied())
                                .collect::<Vec<_>>()
                        };
                        assert_eq!(
                            compare(name, &extract(&a), &extract(&audit), name == "depth"),
                            0
                        );
                    }
                }
                let mut bad = 0;
                for k in 0..4 {
                    let base_diff =
                        compare(&format!("vsOrdinary{k}"), &out[k], &reference[k], true);
                    assert_eq!(base_diff, 0, "ordinary output mismatch");
                    bad += compare(&format!("vsNoFault{k}"), &out[k], &resident[k], true);
                }
                assert_eq!((bad, d), (0, 0));
            }
        }
    }
}
