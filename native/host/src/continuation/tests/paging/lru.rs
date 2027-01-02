use super::*;
use std::collections::HashMap;

const TOP: usize = 16 * (2 + 4 * PAGES);
type Key = (u32, u32, usize);
fn key(p: usize) -> Key {
    (1, 1, p)
}
pub struct Source {
    pub raw: Vec<u8>,
    pub ranges: Vec<std::ops::Range<usize>>,
    pub top: Vec<u8>,
    pub max_tri: usize,
}
impl Source {
    pub fn new(raw: Vec<u8>, counts: &[usize]) -> Self {
        let mut ranges = vec![];
        let mut lo = [f32::INFINITY; 3];
        let mut hi = [f32::NEG_INFINITY; 3];
        let mut top = vec![0u8; 32];
        let mut offset = 0;
        for &count in counts {
            let range = offset..offset + count * 16;
            let mut a = [f32::INFINITY; 4];
            let mut b = [f32::NEG_INFINITY; 4];
            for vertex in raw[range.clone()].chunks_exact(16) {
                for j in 0..3 {
                    let x = f32::from_le_bytes(vertex[j * 4..j * 4 + 4].try_into().unwrap());
                    a[j] = a[j].min(x - 1e-6);
                    b[j] = b[j].max(x + 1e-6);
                    lo[j] = lo[j].min(a[j]);
                    hi[j] = hi[j].max(b[j]);
                }
            }
            a[3] = 0.;
            b[3] = 0.;
            top.extend_from_slice(bytemuck::cast_slice(&a));
            top.extend_from_slice(bytemuck::cast_slice(&b));
            offset = range.end;
            ranges.push(range);
        }
        top[..12].copy_from_slice(bytemuck::cast_slice(&lo));
        top[16..28].copy_from_slice(bytemuck::cast_slice(&hi));
        assert_eq!(offset, raw.len());
        top.resize(TOP, 0);
        Self {
            raw,
            ranges,
            top,
            max_tri: counts.iter().max().unwrap() / 3,
        }
    }
    fn build(&self, p: usize) -> Box<[u8]> {
        let raw = &self.raw[self.ranges[p].clone()];
        let pos: Vec<f32> = raw
            .chunks_exact(16)
            .flat_map(|v| {
                v[..12]
                    .chunks_exact(4)
                    .map(|s| f32::from_le_bytes(s.try_into().unwrap()))
            })
            .collect();
        let idx: Vec<u32> = (0..(pos.len() / 3) as u32).collect();
        let b = crate::tinybvh::blas(&pos, None, &idx, 0., None).unwrap();
        assert!(b.depth <= 32 && !b.bytes.is_empty() && b.bytes.len() % 16 == 0);
        assert!(b.bytes.len() <= self.max_tri * 80);
        b.bytes.into_boxed_slice()
    }
}
struct Item<T> {
    last: usize,
    bytes: usize,
    data: T,
}
struct Lru<T> {
    map: HashMap<Key, Item<T>>,
    limit: usize,
    used: usize,
    peak: usize,
    evicted: usize,
    time: usize,
}
impl<T> Lru<T> {
    fn new(limit: usize) -> Self {
        Self {
            map: HashMap::new(),
            limit,
            used: 0,
            peak: 0,
            evicted: 0,
            time: 0,
        }
    }
    fn touch(&mut self, k: Key) {
        self.time += 1;
        self.map.get_mut(&k).unwrap().last = self.time;
    }
    fn evict(&mut self) -> Key {
        let k = *self.map.iter().min_by_key(|(_, v)| v.last).unwrap().0;
        let item = self.map.remove(&k).unwrap();
        self.used -= item.bytes;
        self.evicted += 1;
        k
    }
    fn insert(&mut self, k: Key, bytes: usize, data: T) {
        assert!(bytes <= self.limit, "page exceeds cache budget");
        while self.used + bytes > self.limit {
            self.evict();
        }
        assert!(
            self.map
                .insert(
                    k,
                    Item {
                        last: 0,
                        bytes,
                        data
                    }
                )
                .is_none()
        );
        self.touch(k);
        self.used += bytes;
        self.peak = self.peak.max(self.used);
        assert!(self.used <= self.limit);
    }
}
// The two read-only bindings share one byte arena. Offsets are in 16-byte records.
struct Location {
    start: usize,
    desc: [u32; 4],
}
pub struct Cache {
    cpu: Lru<Box<[u8]>>,
    gpu: Lru<Location>,
    pub uploaded: usize,
    builds: [usize; PAGES],
    loads: [usize; PAGES],
    hits: usize,
    build_ms: f64,
    rebuild_ms: f64,
    touched: usize,
    gpu_alone: usize,
    waiting: bool,
    transfer_peak: usize,
}
impl Cache {
    pub fn new(cpu: usize, gpu: usize) -> Self {
        Self {
            cpu: Lru::new(cpu),
            gpu: Lru::new(gpu),
            uploaded: 0,
            builds: [0; PAGES],
            loads: [0; PAGES],
            hits: 0,
            build_ms: 0.,
            rebuild_ms: 0.,
            touched: 0,
            gpu_alone: 0,
            waiting: false,
            transfer_peak: 0,
        }
    }
    pub fn table(&self, header: &mut [u32]) {
        header[20..44].fill(0);
        for (k, v) in &self.gpu.map {
            header[20 + k.2 * 4..24 + k.2 * 4].copy_from_slice(&v.data.desc);
        }
    }
    pub fn submitted(&mut self) {
        assert!(!self.waiting);
        self.waiting = true;
    }
    pub fn complete(&mut self, bits: u32) {
        assert!(self.waiting);
        self.waiting = false;
        for i in 0..PAGES {
            if bits & (1 << i) != 0 {
                self.gpu.touch(key(i));
                self.touched += 1;
                if !self.cpu.map.contains_key(&key(i)) {
                    self.gpu_alone += 1;
                }
            }
        }
    }
    fn find(&self, need: usize) -> Option<usize> {
        let mut order = self.gpu.map.values().collect::<Vec<_>>();
        order.sort_by_key(|v| v.data.start);
        let mut offset = 0;
        for item in order {
            if offset + need <= item.data.start {
                return Some(offset);
            }
            offset = item.data.start + item.bytes;
        }
        (offset + need <= self.gpu.limit).then_some(offset)
    }
    pub fn load(&mut self, src: &Source, p: usize, renderer: &GpuScene, trace: bool) {
        assert!(!self.waiting, "in-flight geometry cannot be overwritten");
        let k = key(p);
        assert!(!self.gpu.map.contains_key(&k));
        let hit = self.cpu.map.contains_key(&k);
        if !hit {
            budget_check(&renderer.gpu.device, src.max_tri * 512 + src.max_tri * 128).unwrap();
            let begin = Instant::now();
            let bytes = src.build(p);
            let ms = begin.elapsed().as_secs_f64() * 1e3;
            self.build_ms += ms;
            if self.builds[p] > 0 {
                self.rebuild_ms += ms;
            }
            self.builds[p] += 1;
            self.cpu.insert(k, bytes.len(), bytes);
        } else {
            self.cpu.touch(k);
            self.hits += 1;
        }
        let tree = &self.cpu.map[&k].data;
        let range = src.ranges[p].clone();
        let verts = &src.raw[range.clone()];
        let need = verts.len() + tree.len();
        assert!(need <= self.gpu.limit, "geometry page exceeds GPU budget");
        while self.find(need).is_none() {
            self.gpu.evict();
        }
        let start = self.find(need).unwrap();
        let offset = start + TOP;
        let buf = &renderer.buffers[&layout::resource::BVH];
        assert!(offset + need <= buf.size() as usize);
        // Queue::write_buffer copies the source before returning. Publish
        // the new table in the same ordered submission after these copies.
        if buf.usage().contains(wgpu::BufferUsages::MAP_WRITE) {
            // cache.complete retired all readers before this range was selected.
            let slice = buf.slice(offset as u64..(offset + need) as u64);
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            slice.map_async(wgpu::MapMode::Write, move |v| tx.send(v).unwrap());
            GpuDevice::wait(&renderer.gpu.device).unwrap();
            rx.recv_timeout(std::time::Duration::from_secs(5))
                .unwrap()
                .unwrap();
            {
                let mut dst = slice.get_mapped_range_mut().unwrap();
                dst.slice(..verts.len()).copy_from_slice(verts);
                dst.slice(verts.len()..).copy_from_slice(tree);
            }
            buf.unmap();
        } else {
            renderer.gpu.queue.write_buffer(buf, offset as u64, verts);
            renderer
                .gpu
                .queue
                .write_buffer(buf, (offset + verts.len()) as u64, tree);
        }
        self.gpu.insert(
            k,
            need,
            Location {
                start,
                desc: [
                    ((offset + verts.len()) / 16) as u32,
                    (offset / 16) as u32,
                    (range.start / 48) as u32,
                    (verts.len() / 48) as u32,
                ],
            },
        );
        self.loads[p] += 1;
        self.uploaded += need;
        self.transfer_peak = self.transfer_peak.max(need);
        if trace {
            eprintln!(
                "service page={p} cpuHit={hit} builds={} tree={} payload={need} cpuLive={} gpuLive={}",
                self.builds[p],
                tree.len(),
                self.cpu.used,
                self.gpu.used
            );
        }
    }
    pub fn report(&self, mode: u32, round: u32) {
        let builds: usize = self.builds.iter().sum();
        let first = self.builds.iter().filter(|v| **v > 0).count();
        let uploads: usize = self.loads.iter().sum();
        assert_eq!(builds + self.hits, uploads);
        if let Ok(wall) = std::env::var("WALL") {
            if wall == "open" {
                assert_eq!(self.builds[1], 1);
                assert!(self.loads[1] > 0);
            } else {
                assert_eq!((self.builds[1], self.loads[1]), (0, 0));
            }
        }
        eprintln!(
            "lru mode={mode} round={round} uploads={uploads} cpuHit={} builds={builds} rebuilds={} buildMs={:.4} rebuildMs={:.4} cpuEvict={} gpuEvict={} cpuPeak={} gpuPeak={} cpuCap={} gpuCap={} maxTransfer={} pageBatchTouches={} gpuWithoutCPU={} uploaded={} perPageBuilds={:?} perPageLoads={:?}",
            self.hits,
            builds - first,
            self.build_ms,
            self.rebuild_ms,
            self.cpu.evicted,
            self.gpu.evicted,
            self.cpu.peak,
            self.gpu.peak,
            self.cpu.limit,
            self.gpu.limit,
            self.transfer_peak,
            self.touched,
            self.gpu_alone,
            self.uploaded,
            self.builds,
            self.loads
        );
    }
}
// Cover a logical page with at most two disjoint groups of complete triangles.
// A centroid chooses the group. Only full vertex bounds can reject a ray.
#[derive(Copy, Clone)]
struct Bounds {
    lo: [f32; 4],
    hi: [f32; 4],
    n: usize,
}
impl Bounds {
    fn empty() -> Self {
        Self {
            lo: [f32::INFINITY; 4],
            hi: [f32::NEG_INFINITY; 4],
            n: 0,
        }
    }
    fn include(&mut self, tri: &[[f32; 3]; 3]) {
        self.n += 1;
        for pt in tri {
            for j in 0..3 {
                self.lo[j] = self.lo[j].min((pt[j] - 1e-6).next_down());
                self.hi[j] = self.hi[j].max((pt[j] + 1e-6).next_up());
            }
        }
    }
    fn area(&self) -> f32 {
        let [a, b, c] = std::array::from_fn(|j| self.hi[j] - self.lo[j]);
        a * b + b * c + a * c
    }
    fn store(mut self, dst: &mut [u8], next: usize) {
        self.lo[3] = next as f32;
        self.hi[3] = 0.;
        dst.copy_from_slice(bytemuck::cast_slice(&[self.lo, self.hi]));
    }
}
impl Source {
    pub fn regions(&self) -> Vec<u8> {
        let mut top = self.top.clone();
        let mut splits = 0;
        let split = |page: usize| {
            let range = &self.ranges[page];
            let base = 32 * (1 + page);
            let bounds: [f32; 8] = bytemuck::pod_read_unaligned(&self.top[base..base + 32]);
            let mut groups = [[Bounds::empty(); 2]; 3];
            let middle: [f32; 3] = std::array::from_fn(|i| 1.5 * (bounds[i] + bounds[4 + i]));
            for t in self.raw[range.clone()].chunks_exact(48) {
                let xyz: [[f32; 3]; 3] =
                    std::array::from_fn(|i| bytemuck::pod_read_unaligned(&t[i * 16..i * 16 + 12]));
                for axis in 0..3 {
                    let side =
                        usize::from(xyz[0][axis] + xyz[1][axis] + xyz[2][axis] > middle[axis]);
                    groups[axis][side].include(&xyz);
                }
            }
            let original = Bounds {
                lo: bounds[..4].try_into().unwrap(),
                hi: bounds[4..].try_into().unwrap(),
                n: range.len() / 48,
            };
            let mut score = original.area();
            let mut choice = None;
            for [mut a, mut b] in groups {
                assert_eq!(a.n + b.n, original.n);
                if a.n == 0 || b.n == 0 {
                    continue;
                }
                if b.n > a.n {
                    std::mem::swap(&mut a, &mut b);
                }
                if a.area() + b.area() < score {
                    score = a.area() + b.area();
                    choice = Some((a, b));
                }
            }
            choice
        };
        // At most six independent tasks here. No per-triangle scratch allocations.
        let choices: Vec<_> = if self.raw.len() > 1024 * 1024 {
            std::thread::scope(|scope| {
                let workers = (0..PAGES)
                    .map(|i| scope.spawn(move || split(i)))
                    .collect::<Vec<_>>();
                workers.into_iter().map(|w| w.join().unwrap()).collect()
            })
        } else {
            (0..PAGES).map(split).collect()
        };
        for (page, choice) in choices.into_iter().enumerate() {
            let base = 32 * (1 + page);
            let second = 32 * (1 + PAGES + page);
            if let Some((a, b)) = choice {
                a.store(&mut top[base..base + 32], second / 16);
                b.store(&mut top[second..second + 32], 0);
                splits += 1;
            }
        }
        eprintln!("splitPages={splits} topBytes={}", top.len());
        top
    }
}
