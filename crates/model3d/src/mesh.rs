//! Triangle meshes as the readers hand them over, and what is done to them
//! before the page gets them: joining equal corners, checking whether the
//! solid is closed, and thinning ones too dense to draw on a phone.

use std::collections::HashSet;
use std::hash::{BuildHasher as _, Hash, RandomState};

/// The most triangles read from all files together.
pub(crate) const MAX_TRIANGLES: usize = 5_000_000;
/// The most corners held from all files together, every copy counted: a few
/// lines of a file can place the same corners thousands of times.
const MAX_POINTS: usize = MAX_TRIANGLES * 3;
/// The most copies of objects a file may place (3MF and GLB can repeat one).
pub(crate) const MAX_INSTANCES: usize = 2_000;
/// The most objects, and references to them, a file may define.
const MAX_ENTRIES: usize = 20_000;
/// The most all 3MF archives of one call may unpack to. Two million triangles
/// are about 190 MB of XML.
const MAX_UNPACKED: u64 = 448 << 20;
/// The most times an OBJ may go from one object to another. A line of two bytes
/// is enough for that, and no file needs it more often than it has faces.
const MAX_SWITCHES: usize = MAX_TRIANGLES * 2;
/// Work spent on cutting many-cornered faces neatly, in corners looked at:
/// about two seconds.
const MAX_CLIPPING: usize = 400_000_000;
/// The largest coordinate, in mm. Anything further out is a broken file.
const MAX_COORD: f32 = 1e7;

pub(crate) type Vec3 = [f32; 3];
pub(crate) type Rgb = [u8; 3];

/// One object as a file has it.
#[derive(Debug, Clone, Default)]
pub(crate) struct Object {
    /// The file's own name for it, empty when it has none.
    pub name: String,
    pub pos: Vec<Vec3>,
    pub tri: Vec<[u32; 3]>,
    /// The file's colour for the whole object.
    pub color: Option<Rgb>,
    /// Colours used by single triangles; `paint` indexes into it.
    pub palette: Vec<Rgb>,
    /// One palette index per triangle, or empty.
    pub paint: Vec<u8>,
}

/// What is still allowed to be read, shared by all files of one call. The files
/// are read inside the server, so whatever a file can multiply is asked for
/// here before it is copied or unpacked.
pub(crate) struct Budget {
    pub triangles: usize,
    points: usize,
    pub instances: usize,
    entries: usize,
    pub unpacked: u64,
    switches: usize,
    pub clipping: usize,
}

impl Budget {
    pub fn new() -> Self {
        Budget {
            triangles: MAX_TRIANGLES,
            points: MAX_POINTS,
            instances: MAX_INSTANCES,
            entries: MAX_ENTRIES,
            unpacked: MAX_UNPACKED,
            switches: MAX_SWITCHES,
            clipping: MAX_CLIPPING,
        }
    }

    pub fn triangles(&mut self, n: usize) -> Result<(), String> {
        self.triangles = self.triangles.checked_sub(n).ok_or_else(|| {
            format!(
                "has more than {} million triangles; export it coarser",
                MAX_TRIANGLES / 1_000_000
            )
        })?;
        Ok(())
    }

    pub fn points(&mut self, n: usize) -> Result<(), String> {
        self.points = self
            .points
            .checked_sub(n)
            .ok_or("has too many points; export it coarser")?;
        Ok(())
    }

    /// An object that is defined, or a reference to one.
    pub fn entry(&mut self) -> Result<(), String> {
        self.entries = self
            .entries
            .checked_sub(1)
            .ok_or("defines too many objects")?;
        Ok(())
    }

    pub fn switch(&mut self) -> Result<(), String> {
        self.switches = self
            .switches
            .checked_sub(1)
            .ok_or("goes from object to object too often")?;
        Ok(())
    }

    pub fn instance(&mut self) -> Result<(), String> {
        self.instances = self
            .instances
            .checked_sub(1)
            .ok_or_else(|| format!("places more than {MAX_INSTANCES} objects"))?;
        Ok(())
    }
}

/// A coordinate that can be drawn.
pub(crate) fn coord(v: f64) -> Result<f32, String> {
    let v = v as f32;
    if v.is_finite() && v.abs() <= MAX_COORD {
        // One zero, so equal corners have equal bits.
        Ok(v + 0.0)
    } else {
        Err("has a coordinate that isn't a usable number".into())
    }
}

/// A number from text, as a coordinate.
pub(crate) fn parse_coord(text: &str) -> Result<f32, String> {
    let v: f64 = text
        .trim()
        .parse()
        .map_err(|_| "has a coordinate that isn't a number".to_string())?;
    coord(v)
}

/// A 3×4 transform: `p' = m·p + t`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Transform {
    pub m: [[f64; 3]; 3],
    pub t: [f64; 3],
}

impl Transform {
    pub const IDENTITY: Transform = Transform {
        m: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
        t: [0.0; 3],
    };

    pub fn apply(&self, p: Vec3) -> Result<Vec3, String> {
        let mut out = [0.0; 3];
        for (r, o) in out.iter_mut().enumerate() {
            let v = self.m[r][0] * f64::from(p[0])
                + self.m[r][1] * f64::from(p[1])
                + self.m[r][2] * f64::from(p[2])
                + self.t[r];
            *o = coord(v)?;
        }
        Ok(out)
    }

    /// First `inner`, then `self`.
    pub fn after(&self, inner: &Transform) -> Transform {
        let mut m = [[0.0; 3]; 3];
        let mut t = self.t;
        for ((row, t), mine) in m.iter_mut().zip(&mut t).zip(&self.m) {
            for (c, v) in row.iter_mut().enumerate() {
                *v = (0..3).map(|k| mine[k] * inner.m[k][c]).sum();
            }
            *t += (0..3).map(|k| mine[k] * inner.t[k]).sum::<f64>();
        }
        Transform { m, t }
    }

    /// A mirroring transform, which turns triangles inside out.
    pub fn mirrors(&self) -> bool {
        let m = &self.m;
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
            - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
            < 0.0
    }
}

impl Object {
    /// Moves this object's mesh to where `at` puts it.
    pub fn place(&mut self, at: &Transform) -> Result<(), String> {
        for p in &mut self.pos {
            *p = at.apply(*p)?;
        }
        if at.mirrors() {
            for t in &mut self.tri {
                t.swap(1, 2);
            }
        }
        Ok(())
    }

    /// Lowest and highest corner of the triangles' points.
    pub fn bounds(&self) -> (Vec3, Vec3) {
        bounds(&self.pos)
    }

    /// Joins equal corners, and drops points no triangle uses and triangles
    /// with two corners in one place.
    pub fn weld(&mut self) {
        let mut corners = Numbers::new(self.pos.len());
        let mut map = vec![u32::MAX; self.pos.len()];
        let mut tri = Vec::with_capacity(self.tri.len());
        let mut paint = Vec::with_capacity(self.paint.len());
        for (i, t) in self.tri.iter().enumerate() {
            let mut joined = [0u32; 3];
            for (k, &v) in t.iter().enumerate() {
                let v = v as usize;
                if map[v] == u32::MAX {
                    map[v] = corners.of(self.pos[v].map(f32::to_bits));
                }
                joined[k] = map[v];
            }
            if joined[0] != joined[1] && joined[1] != joined[2] && joined[0] != joined[2] {
                tri.push(joined);
                if let Some(&c) = self.paint.get(i) {
                    paint.push(c);
                }
            }
        }
        self.pos = corners
            .keys
            .into_iter()
            .map(|p| p.map(f32::from_bits))
            .collect();
        self.tri = tri;
        self.paint = paint;
    }

    /// Whether the welded surface is closed.
    pub fn health(&self) -> Health {
        let mut edges: Vec<u64> = Vec::with_capacity(self.tri.len() * 3);
        for t in &self.tri {
            for k in 0..3 {
                let (a, b) = (t[k], t[(k + 1) % 3]);
                let (lo, hi, back) = if a < b { (a, b, 0) } else { (b, a, 1) };
                edges.push((u64::from(lo) << 33) | (u64::from(hi) << 1) | back);
            }
        }
        edges.sort_unstable();
        let mut health = Health::default();
        for run in edges.chunk_by(|a, b| a >> 1 == b >> 1) {
            health.edges += 1;
            let back = run.iter().filter(|e| **e & 1 == 1).count();
            if run.len() % 2 == 1 {
                health.open += 1;
            } else if back * 2 != run.len() {
                health.twisted += 1;
            }
        }
        health
    }

    /// Turns a closed solid that is inside out the right way round.
    pub fn face_outward(&mut self) {
        let Some(&origin) = self.pos.first() else {
            return;
        };
        let volume: f64 = self
            .tri
            .iter()
            .map(|t| {
                let [a, b, c] = t.map(|i| sub(self.pos[i as usize], origin));
                dot(a, cross(b, c))
            })
            .sum();
        if volume < 0.0 {
            for t in &mut self.tri {
                t.swap(1, 2);
            }
        }
    }

    /// At most about `target` triangles, by merging the corners that fall in
    /// one cell of a grid. The outer box stays exactly the same, and a triangle
    /// that the merge would turn over keeps its own corners.
    pub fn simplify(&mut self, target: usize) {
        if self.tri.len() <= target || target == 0 {
            return;
        }
        let (min, max) = self.bounds();
        let size = sub(max, min);
        let longest = size.iter().copied().fold(0.0f32, f32::max);
        if longest <= 0.0 {
            return;
        }
        // The finest grid that meets the target, searched by halving on a
        // logarithmic scale.
        let (mut fine, mut coarse) = (f64::from(longest) / 1_000_000.0, f64::from(longest) / 2.0);
        for _ in 0..16 {
            let mid = (fine * coarse).sqrt();
            if self.count_after(min, mid) > target {
                fine = mid;
            } else {
                coarse = mid;
            }
        }
        self.cluster(min, max, coarse);
    }

    fn cell(p: Vec3, min: Vec3, step: f64) -> u64 {
        let mut key = 0u64;
        for k in 0..3 {
            let n = (f64::from(p[k] - min[k]) / step) as u64;
            key = (key << 21) | n.min((1 << 21) - 1);
        }
        key
    }

    fn count_after(&self, min: Vec3, step: f64) -> usize {
        let cells: Vec<u64> = self.pos.iter().map(|&p| Self::cell(p, min, step)).collect();
        self.tri
            .iter()
            .filter(|t| {
                let [a, b, c] = t.map(|i| cells[i as usize]);
                a != b && b != c && a != c
            })
            .count()
    }

    fn cluster(&mut self, min: Vec3, max: Vec3, step: f64) {
        // Points that must stay where they are: corners of triangles the merge
        // turned over.
        let mut pinned = vec![false; self.pos.len()];
        let mut map: Vec<u32> = Vec::with_capacity(self.pos.len());
        let mut place: Vec<Vec3> = Vec::new();
        for round in 0..4 {
            map.clear();
            let mut cells = Numbers::new(self.pos.len());
            for (i, &p) in self.pos.iter().enumerate() {
                let cell = Self::cell(p, min, step);
                map.push(if pinned[i] {
                    cells.add(cell)
                } else {
                    cells.of(cell)
                });
            }
            let count = cells.keys.len();
            // Gone before the sums are made: both are large.
            drop(cells);
            let mut sum = vec![([0.0f64; 3], 0u32); count];
            for (&p, &id) in self.pos.iter().zip(&map) {
                let s = &mut sum[id as usize];
                for (sum, v) in s.0.iter_mut().zip(p) {
                    *sum += f64::from(v);
                }
                s.1 += 1;
            }
            place = sum
                .iter()
                .map(|(s, n)| s.map(|v| (v / f64::from(*n)) as f32))
                .collect();
            // A cell that touches the box keeps touching it.
            for (&p, &id) in self.pos.iter().zip(&map) {
                for (k, (out, &v)) in place[id as usize].iter_mut().zip(&p).enumerate() {
                    if v == min[k] || v == max[k] {
                        *out = v;
                    }
                }
            }
            if round == 3 {
                break;
            }
            let mut turned = false;
            for t in &self.tri {
                let [a, b, c] = t.map(|i| map[i as usize]);
                if a == b || b == c || a == c {
                    continue;
                }
                let before = normal(t.map(|i| self.pos[i as usize]));
                let after = normal([a, b, c].map(|i| place[i as usize]));
                if dot(before, after) < -0.2 * (dot(before, before) * dot(after, after)).sqrt() {
                    for &i in t {
                        turned |= !pinned[i as usize];
                        pinned[i as usize] = true;
                    }
                }
            }
            if !turned {
                break;
            }
        }
        let mut tri = Vec::new();
        let mut paint = Vec::new();
        for (i, t) in self.tri.iter().enumerate() {
            let [a, b, c] = t.map(|i| map[i as usize]);
            if a != b && b != c && a != c {
                tri.push([a, b, c]);
                if let Some(&p) = self.paint.get(i) {
                    paint.push(p);
                }
            }
        }
        // A wall thinner than a cell leaves the same triangle twice, facing
        // both ways: they cancel.
        let faces: HashSet<[u32; 3]> = tri.iter().map(|t| rotated(*t)).collect();
        let cancels = |t: &[u32; 3]| faces.contains(&rotated([t[0], t[2], t[1]]));
        if !paint.is_empty() {
            let mut kept = tri.iter().map(|t| !cancels(t));
            paint.retain(|_| kept.next().unwrap_or(false));
        }
        tri.retain(|t| !cancels(t));
        self.pos = place;
        self.tri = tri;
        self.paint = paint;
        // Drops the points that only belonged to merged triangles.
        self.weld();
    }
}

/// Numbers for keys, in the order they come. The table holds only the numbers,
/// at most half full: for millions of corners a `HashMap` takes four times the
/// memory.
struct Numbers<K> {
    keys: Vec<K>,
    table: Vec<u32>,
    hasher: RandomState,
}

impl<K: Copy + Eq + Hash> Numbers<K> {
    /// For at most `most` keys.
    fn new(most: usize) -> Self {
        Numbers {
            keys: Vec::new(),
            table: vec![u32::MAX; (most * 2).next_power_of_two()],
            hasher: RandomState::new(),
        }
    }

    /// A new number, whether or not the key has one.
    fn add(&mut self, key: K) -> u32 {
        self.keys.push(key);
        self.keys.len() as u32 - 1
    }

    fn of(&mut self, key: K) -> u32 {
        let last = self.table.len() - 1;
        let mut at = self.hasher.hash_one(key) as usize & last;
        while self.table[at] != u32::MAX {
            if self.keys[self.table[at] as usize] == key {
                return self.table[at];
            }
            at = (at + 1) & last;
        }
        self.table[at] = self.add(key);
        self.table[at]
    }
}

/// The same triangle, starting at its smallest corner.
fn rotated(t: [u32; 3]) -> [u32; 3] {
    let k = (0..3).min_by_key(|&k| t[k]).unwrap_or(0);
    [t[k], t[(k + 1) % 3], t[(k + 2) % 3]]
}

#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct Health {
    pub edges: usize,
    /// Edges with a face on one side only: holes.
    pub open: usize,
    /// Edges whose two faces disagree about which side is out.
    pub twisted: usize,
}

impl Health {
    /// How a cut through this surface can be filled: 2 by counting front and
    /// back faces, 1 by counting crossings only, 0 not at all.
    pub fn cap(&self) -> u8 {
        if self.open * 1000 > self.edges {
            0
        } else if self.twisted * 1000 > self.edges {
            1
        } else {
            2
        }
    }
}

pub(crate) fn bounds(points: &[Vec3]) -> (Vec3, Vec3) {
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];
    for p in points {
        for k in 0..3 {
            min[k] = min[k].min(p[k]);
            max[k] = max[k].max(p[k]);
        }
    }
    if points.is_empty() {
        return ([0.0; 3], [0.0; 3]);
    }
    (min, max)
}

pub(crate) fn sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

pub(crate) fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

pub(crate) fn dot(a: Vec3, b: Vec3) -> f64 {
    f64::from(a[0]) * f64::from(b[0])
        + f64::from(a[1]) * f64::from(b[1])
        + f64::from(a[2]) * f64::from(b[2])
}

pub(crate) fn normal([a, b, c]: [Vec3; 3]) -> Vec3 {
    cross(sub(b, a), sub(c, a))
}
