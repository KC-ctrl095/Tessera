//! Parts made in code, for the tests and the sample pages: nothing is checked
//! in as a binary file.

#![allow(dead_code)]

use std::f32::consts::TAU;

pub type Triangle = [[f32; 3]; 3];

/// Binary STL.
pub fn stl(triangles: &[Triangle]) -> Vec<u8> {
    let mut out = vec![0; 80];
    out.extend((triangles.len() as u32).to_le_bytes());
    for t in triangles {
        out.extend([0; 12]);
        for v in t.iter().flatten() {
            out.extend(v.to_le_bytes());
        }
        out.extend([0; 2]);
    }
    out
}

fn quad(out: &mut Vec<Triangle>, a: [f32; 3], b: [f32; 3], c: [f32; 3], d: [f32; 3]) {
    out.push([a, b, c]);
    out.push([a, c, d]);
}

/// A closed box, faces outward.
pub fn cuboid(min: [f32; 3], max: [f32; 3]) -> Vec<Triangle> {
    let p = |x: usize, y: usize, z: usize| [[min, max][x][0], [min, max][y][1], [min, max][z][2]];
    let mut out = Vec::new();
    quad(&mut out, p(0, 0, 0), p(0, 1, 0), p(1, 1, 0), p(1, 0, 0));
    quad(&mut out, p(0, 0, 1), p(1, 0, 1), p(1, 1, 1), p(0, 1, 1));
    quad(&mut out, p(0, 0, 0), p(1, 0, 0), p(1, 0, 1), p(0, 0, 1));
    quad(&mut out, p(0, 1, 0), p(0, 1, 1), p(1, 1, 1), p(1, 1, 0));
    quad(&mut out, p(0, 0, 0), p(0, 0, 1), p(0, 1, 1), p(0, 1, 0));
    quad(&mut out, p(1, 0, 0), p(1, 1, 0), p(1, 1, 1), p(1, 0, 1));
    out
}

/// The solid swept by turning an outline of `(radius, height)` points, from
/// the axis back to the axis, about z through `(x, y)`.
pub fn lathe(outline: &[(f32, f32)], sides: usize, x: f32, y: f32) -> Vec<Triangle> {
    let at = |(r, z): (f32, f32), i: usize| {
        let a = (i % sides) as f32 / sides as f32 * TAU;
        [x + r * a.cos(), y + r * a.sin(), z]
    };
    let mut out = Vec::new();
    for w in outline.windows(2) {
        for i in 0..sides {
            let (a, b, c, d) = (at(w[0], i), at(w[0], i + 1), at(w[1], i + 1), at(w[1], i));
            if w[0].0 > 0.0 {
                out.push([a, b, c]);
            }
            if w[1].0 > 0.0 {
                out.push([a, c, d]);
            }
        }
    }
    out
}

/// A countersunk screw with its tip at `z`.
pub fn screw(x: f32, y: f32, z: f32) -> Vec<Triangle> {
    let outline = [
        (0.0, z),
        (0.9, z),
        (1.6, z + 1.2),
        (1.6, z + 10.0),
        (3.4, z + 11.8),
        (3.4, z + 12.6),
        (1.4, z + 12.6),
        (1.4, z + 11.4),
        (0.0, z + 11.4),
    ];
    lathe(&outline, 28, x, y)
}

/// An open tray with walls `wall` thick: outer size `w × d × h` from the origin.
pub fn tray(w: f32, d: f32, h: f32, wall: f32) -> Vec<Triangle> {
    let outer = [[0.0, 0.0], [w, 0.0], [w, d], [0.0, d]];
    let inner = [
        [wall, wall],
        [w - wall, wall],
        [w - wall, d - wall],
        [wall, d - wall],
    ];
    let at = |p: [f32; 2], z: f32| [p[0], p[1], z];
    let mut out = Vec::new();
    quad(
        &mut out,
        at(outer[0], 0.0),
        at(outer[3], 0.0),
        at(outer[2], 0.0),
        at(outer[1], 0.0),
    );
    quad(
        &mut out,
        at(inner[0], wall),
        at(inner[1], wall),
        at(inner[2], wall),
        at(inner[3], wall),
    );
    for i in 0..4 {
        let j = (i + 1) % 4;
        quad(
            &mut out,
            at(outer[i], 0.0),
            at(outer[j], 0.0),
            at(outer[j], h),
            at(outer[i], h),
        );
        quad(
            &mut out,
            at(inner[j], wall),
            at(inner[i], wall),
            at(inner[i], h),
            at(inner[j], h),
        );
        quad(
            &mut out,
            at(outer[i], h),
            at(outer[j], h),
            at(inner[j], h),
            at(inner[i], h),
        );
    }
    out
}

/// A lid for [`tray`]: a plate with a lip that sits inside the walls.
pub fn lid(w: f32, d: f32, z: f32, wall: f32) -> Vec<Triangle> {
    let gap = wall + 0.25;
    let outer = [[0.0, 0.0], [w, 0.0], [w, d], [0.0, d]];
    let lip = [
        [gap, gap],
        [w - gap, gap],
        [w - gap, d - gap],
        [gap, d - gap],
    ];
    let at = |p: [f32; 2], z: f32| [p[0], p[1], z];
    let (low, mid, top) = (z - 3.0, z, z + 3.0);
    let mut out = Vec::new();
    quad(
        &mut out,
        at(outer[0], top),
        at(outer[1], top),
        at(outer[2], top),
        at(outer[3], top),
    );
    quad(
        &mut out,
        at(lip[0], low),
        at(lip[3], low),
        at(lip[2], low),
        at(lip[1], low),
    );
    for i in 0..4 {
        let j = (i + 1) % 4;
        quad(
            &mut out,
            at(outer[i], mid),
            at(outer[j], mid),
            at(outer[j], top),
            at(outer[i], top),
        );
        quad(
            &mut out,
            at(outer[i], mid),
            at(lip[i], mid),
            at(lip[j], mid),
            at(outer[j], mid),
        );
        quad(
            &mut out,
            at(lip[i], low),
            at(lip[j], low),
            at(lip[j], mid),
            at(lip[i], mid),
        );
    }
    out
}

/// A plate `length × width × thick` with a round hole in each of `holes`
/// equal cells along its width.
pub fn plate(length: f32, width: f32, thick: f32, holes: usize, radius: f32) -> Vec<Triangle> {
    const N: usize = 48;
    let cell = width / holes as f32;
    let (hx, hy) = (length / 2.0, cell / 2.0);
    let corner = (hy / hx).atan();
    // Directions to aim at: even steps, with the cell's corners among them.
    let angles: Vec<f32> = {
        let marks = [
            -corner,
            corner,
            TAU / 2.0 - corner,
            TAU / 2.0 + corner,
            TAU - corner,
        ];
        let mut out = Vec::new();
        for w in marks.windows(2) {
            for i in 0..N / 4 {
                out.push(w[0] + (w[1] - w[0]) * i as f32 / (N / 4) as f32);
            }
        }
        out
    };
    let mut out = Vec::new();
    for c in 0..holes {
        let (cx, cy) = (hx, cell * c as f32 + hy);
        let ring = |a: f32, z: f32| [cx + radius * a.cos(), cy + radius * a.sin(), z];
        let edge = |a: f32, z: f32| {
            let (s, co) = a.sin_cos();
            let k = (hx / co.abs()).min(hy / s.abs());
            // Exactly on the sides, so neighbouring cells meet point for point.
            let snap = |v: f32| (v * 1000.0).round() / 1000.0;
            [snap(cx + k * co), snap(cy + k * s), z]
        };
        for i in 0..angles.len() {
            let (a, b) = (angles[i], angles[(i + 1) % angles.len()]);
            quad(
                &mut out,
                ring(a, thick),
                edge(a, thick),
                edge(b, thick),
                ring(b, thick),
            );
            quad(
                &mut out,
                ring(a, 0.0),
                ring(b, 0.0),
                edge(b, 0.0),
                edge(a, 0.0),
            );
            quad(
                &mut out,
                ring(b, 0.0),
                ring(a, 0.0),
                ring(a, thick),
                ring(b, thick),
            );
            // The outer sides, but not where the next cell joins.
            let (p, q) = (edge(a, 0.0), edge(b, 0.0));
            let joined = |y: f32| {
                (p[1] - y).abs() < 0.01 && (q[1] - y).abs() < 0.01 && y > 0.01 && y < width - 0.01
            };
            if !joined(cy - hy) && !joined(cy + hy) {
                quad(
                    &mut out,
                    edge(a, 0.0),
                    edge(b, 0.0),
                    edge(b, thick),
                    edge(a, thick),
                );
            }
        }
    }
    out
}

/// An L bracket: two drilled flanges and two gussets.
pub fn bracket() -> Vec<Triangle> {
    let (long, high, wide, thick) = (34.0, 30.0, 40.0, 4.0);
    let mut out = Vec::new();
    // Along x from the wall's face.
    for t in plate(long, wide, thick, 2, 3.2) {
        out.push(t.map(|[x, y, z]| [x + thick, y, z]));
    }
    // Up the wall: the same plate stood on end (a turn, so faces stay outward).
    for t in plate(high, wide, thick, 2, 3.2) {
        out.push(t.map(|[x, y, z]| [thick - z, y, x + thick]));
    }
    out.extend(cuboid([0.0, 0.0, 0.0], [thick, wide, thick]));
    let g = 16.0;
    for y in [0.0, wide - 3.0] {
        let (a, b, c) = (
            [thick, y, thick],
            [thick + g, y, thick],
            [thick, y, thick + g],
        );
        let far = |p: [f32; 3]| [p[0], p[1] + 3.0, p[2]];
        out.push([a, b, c]);
        out.push([far(a), far(c), far(b)]);
        quad(&mut out, a, far(a), far(b), b);
        quad(&mut out, b, far(b), far(c), c);
        quad(&mut out, c, far(c), far(a), a);
    }
    out
}

/// A rippled knot: a dense, curved surface like a scan or a sculpted part.
pub fn knot(along: usize, around: usize) -> Vec<Triangle> {
    let centre = |u: f32| {
        let t = u * TAU;
        let r = 26.0 + 10.0 * (3.0 * t).cos();
        [
            r * (2.0 * t).cos(),
            r * (2.0 * t).sin(),
            11.0 * (3.0 * t).sin(),
        ]
    };
    let norm = |v: [f32; 3]| {
        let l = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
        [v[0] / l, v[1] / l, v[2] / l]
    };
    let cross = |a: [f32; 3], b: [f32; 3]| {
        [
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0],
        ]
    };
    let point = |i: usize, j: usize| {
        let u = (i % along) as f32 / along as f32;
        let v = (j % around) as f32 / around as f32 * TAU;
        let (p, q) = (centre(u), centre(u + 0.0005));
        let along_it = norm([q[0] - p[0], q[1] - p[1], q[2] - p[2]]);
        let side = norm(cross(along_it, [0.0, 0.0, 1.0]));
        let up = cross(side, along_it);
        let r = 6.0 + 0.55 * (u * TAU * 60.0).sin() * (v * 6.0).sin();
        let (s, c) = v.sin_cos();
        [0, 1, 2].map(|k| p[k] + r * (c * side[k] + s * up[k]))
    };
    let mut out = Vec::new();
    for i in 0..along {
        for j in 0..around {
            quad(
                &mut out,
                point(i, j),
                point(i, j + 1),
                point(i + 1, j + 1),
                point(i + 1, j),
            );
        }
    }
    out
}
