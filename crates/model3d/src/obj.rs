//! Wavefront OBJ: points, faces of any number of corners, and `o`/`g` names.
//! Materials live in a second file and are not read.

use std::collections::hash_map::Entry;

use crate::mesh::{Budget, Object, Vec3, cross, dot, parse_coord, sub};
use crate::{MAX_LABEL, MAX_LINE, lines, short};

/// The most corners one face may have.
const MAX_FACE: usize = 2_000;

#[derive(Default)]
struct Builder {
    /// Object index per name, in the order seen.
    objects: Vec<Object>,
    /// Per object, where each file point went in it.
    local: Vec<std::collections::HashMap<u32, u32>>,
    names: std::collections::HashMap<String, usize>,
    current: Option<usize>,
}

impl Builder {
    fn switch(&mut self, name: &str, budget: &mut Budget) -> Result<usize, String> {
        let i = match self.names.get(name) {
            Some(&i) => i,
            None => {
                budget.instance()?;
                self.objects.push(Object {
                    name: short(name, MAX_LABEL),
                    ..Object::default()
                });
                self.local.push(Default::default());
                self.names.insert(name.to_string(), self.objects.len() - 1);
                self.objects.len() - 1
            }
        };
        self.current = Some(i);
        Ok(i)
    }
}

pub(crate) fn read(bytes: &[u8], budget: &mut Budget) -> Result<Vec<Object>, String> {
    let mut points: Vec<Vec3> = Vec::new();
    let mut built = Builder::default();
    // Files with `o` lines use `g` for something finer (materials, mostly).
    let has_objects = bytes.split(|&b| b == b'\n').any(|l| l.starts_with(b"o "));
    let mut joined = String::new();
    for raw in lines(bytes) {
        let raw = &*raw?;
        // A line ending in `\` goes on in the next.
        if let Some(part) = raw.strip_suffix('\\') {
            if joined.len() + part.len() > MAX_LINE {
                return Err("has a line that is far too long".into());
            }
            joined.push_str(part);
            joined.push(' ');
            continue;
        }
        let whole;
        let line = if joined.is_empty() {
            raw
        } else {
            joined.push_str(raw);
            whole = std::mem::take(&mut joined);
            &whole
        };
        let mut words = line.split_ascii_whitespace();
        match words.next() {
            Some("v") => {
                budget.points(1)?;
                let mut p = [0.0; 3];
                for v in &mut p {
                    *v = parse_coord(words.next().ok_or("has a point with less than 3 numbers")?)?;
                }
                points.push(p);
            }
            Some(word @ ("o" | "g")) if word == "o" || !has_objects => {
                budget.switch()?;
                let name = words.collect::<Vec<_>>().join(" ");
                built.switch(&name, budget)?;
            }
            Some("f") => {
                let mut face = Vec::new();
                for word in words {
                    let n: i64 = word
                        .split('/')
                        .next()
                        .unwrap_or_default()
                        .parse()
                        .map_err(|_| "has a face that isn't made of point numbers")?;
                    // From 1, or counted back from the last point when negative.
                    let i = if n < 0 {
                        points.len() as i64 + n
                    } else {
                        n - 1
                    };
                    if i < 0 || i as usize >= points.len() {
                        return Err("has a face pointing at a point that doesn't exist".into());
                    }
                    face.push(i as usize);
                    if face.len() > MAX_FACE {
                        return Err("has a face with far too many corners".into());
                    }
                }
                if face.len() < 3 {
                    continue;
                }
                budget.triangles(face.len() - 2)?;
                let o = match built.current {
                    Some(o) => o,
                    None => built.switch("", budget)?,
                };
                let object = &mut built.objects[o];
                let local: Vec<u32> = face
                    .iter()
                    .map(|&i| match built.local[o].entry(i as u32) {
                        Entry::Occupied(at) => Ok(*at.get()),
                        Entry::Vacant(at) => {
                            budget.points(1)?;
                            object.pos.push(points[i]);
                            Ok(*at.insert(object.pos.len() as u32 - 1))
                        }
                    })
                    .collect::<Result<_, String>>()?;
                let face: Vec<Vec3> = face.iter().map(|&i| points[i]).collect();
                for t in split(&face, &mut budget.clipping) {
                    object.tri.push(t.map(|k| local[k]));
                }
            }
            _ => {}
        }
    }
    Ok(built
        .objects
        .into_iter()
        .filter(|o| !o.tri.is_empty())
        .collect())
}

/// Triangles for a flat face, as positions in it: corners are clipped off one
/// by one, so a face with a notch (an L from a CAD script) isn't filled over.
/// Every corner tried looks at all the others, so `work` is what may still be
/// spent on that.
pub(crate) fn split(face: &[Vec3], work: &mut usize) -> Vec<[usize; 3]> {
    if face.len() == 3 {
        return vec![[0, 1, 2]];
    }
    // Which way the face looks (Newell's sum, right for any flat polygon).
    let mut normal = [0.0f32; 3];
    for i in 0..face.len() {
        let c = cross(
            sub(face[i], face[0]),
            sub(face[(i + 1) % face.len()], face[0]),
        );
        for k in 0..3 {
            normal[k] += c[k];
        }
    }
    let turn = |a: usize, b: usize, c: usize| {
        dot(cross(sub(face[b], face[a]), sub(face[c], face[b])), normal)
    };
    let inside = |p: usize, a: usize, b: usize, c: usize| {
        [(a, b), (b, c), (c, a)]
            .iter()
            .all(|&(u, v)| dot(cross(sub(face[v], face[u]), sub(face[p], face[u])), normal) >= 0.0)
    };
    let mut left: Vec<usize> = (0..face.len()).collect();
    let mut out = Vec::with_capacity(face.len() - 2);
    // Bounded: each pass either cuts a corner or gives up.
    'cut: while left.len() > 3 {
        for i in 0..left.len() {
            let n = left.len();
            let Some(rest) = work.checked_sub(n) else {
                break 'cut;
            };
            *work = rest;
            let (a, b, c) = (left[(i + n - 1) % n], left[i], left[(i + 1) % n]);
            if turn(a, b, c) > 0.0
                && !left.iter().any(|&p| {
                    p != a && p != b && p != c && face[p] != face[a] && inside(p, a, b, c)
                })
            {
                out.push([a, b, c]);
                left.remove(i);
                continue 'cut;
            }
        }
        break;
    }
    // The last three, or a fan over what a twisted or too costly face leaves.
    for i in 1..left.len() - 1 {
        out.push([left[0], left[i], left[i + 1]]);
    }
    out
}
