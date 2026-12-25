//! Binary glTF (`.glb`): the node tree, its meshes and their base colours.
//! Textures are skipped. glTF is in metres with Y up.

use std::collections::HashMap;

use serde_json::Value;

use crate::mesh::{Budget, Object, Rgb, Transform, coord};
use crate::{MAX_LABEL, short};

/// How deep the node tree may go.
const MAX_DEPTH: usize = 64;
/// The longest description read. As JSON values, small objects take 80 times
/// their text.
const MAX_JSON: usize = 4 << 20;

/// The objects in glTF's own units and axes.
pub(crate) fn read(bytes: &[u8], budget: &mut Budget) -> Result<Vec<Object>, String> {
    let (json, bin) = chunks(bytes)?;
    if json.len() > MAX_JSON {
        return Err("has a description that is too long to be read".into());
    }
    let doc: Value =
        serde_json::from_slice(json).map_err(|_| "has a description that isn't valid")?;
    for name in doc["extensionsRequired"].as_array().into_iter().flatten() {
        match name.as_str().unwrap_or_default() {
            "KHR_draco_mesh_compression" => {
                return Err(
                    "uses Draco compression, which isn't read; export it without compression"
                        .into(),
                );
            }
            "EXT_meshopt_compression" => {
                return Err(
                    "uses meshopt compression, which isn't read; export it without compression"
                        .into(),
                );
            }
            _ => {}
        }
    }
    let glb = Glb { doc: &doc, bin };
    let roots: Vec<usize> =
        match doc["scenes"][index(&doc["scene"]).unwrap_or(0)]["nodes"].as_array() {
            Some(nodes) => nodes.iter().filter_map(index).collect(),
            None => {
                // No scene: every node that isn't somebody's child.
                let nodes = doc["nodes"].as_array().map_or(0, Vec::len);
                let children: std::collections::HashSet<usize> = doc["nodes"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .flat_map(|n| n["children"].as_array().into_iter().flatten())
                    .filter_map(index)
                    .collect();
                (0..nodes).filter(|i| !children.contains(i)).collect()
            }
        };
    let mut out = Vec::new();
    // A stack instead of recursion; every visit counts, so a loop ends.
    let mut visits = budget.instances * 4;
    let mut stack: Vec<(usize, Transform, usize)> = roots
        .iter()
        .rev()
        .map(|&n| (n, Transform::IDENTITY, 0))
        .collect();
    while let Some((i, parent, depth)) = stack.pop() {
        visits = visits
            .checked_sub(1)
            .ok_or("has too many nodes, or nodes that contain each other")?;
        if depth > MAX_DEPTH {
            return Err("nests its nodes too deeply".into());
        }
        let node = &doc["nodes"][i];
        if !node.is_object() {
            return Err("refers to a node that doesn't exist".into());
        }
        let at = parent.after(&local(node)?);
        if let Some(mesh) = index(&node["mesh"]) {
            budget.instance()?;
            let mut object = glb.mesh(mesh, budget)?;
            object.place(&at)?;
            if let Some(name) = node["name"]
                .as_str()
                .or(doc["meshes"][mesh]["name"].as_str())
            {
                object.name = short(name, MAX_LABEL);
            }
            if !object.tri.is_empty() {
                out.push(object);
            }
        }
        for child in node["children"].as_array().into_iter().flatten().rev() {
            let child = index(child).ok_or("has a child that isn't a node number")?;
            if stack.len() > 100_000 {
                return Err("has too many nodes".into());
            }
            stack.push((child, at, depth + 1));
        }
    }
    Ok(out)
}

fn chunks(bytes: &[u8]) -> Result<(&[u8], &[u8]), String> {
    let word = |at: usize| {
        bytes
            .get(at..at.checked_add(4)?)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    if !bytes.starts_with(b"glTF") {
        return Err("isn't a binary glTF file".into());
    }
    if word(4) != Some(2) {
        return Err("is a glTF version other than 2".into());
    }
    let (mut json, mut bin) = (None, None);
    let mut at = 12usize;
    while let (Some(len), Some(kind)) = (word(at), word(at + 4)) {
        let start = at + 8;
        let data = start
            .checked_add(len as usize)
            .and_then(|end| bytes.get(start..end))
            .ok_or("is cut short")?;
        match kind {
            0x4E4F_534A if json.is_none() => json = Some(data),
            0x004E_4942 if bin.is_none() => bin = Some(data),
            _ => {}
        }
        at = start + data.len();
    }
    Ok((json.ok_or("is cut short")?, bin.unwrap_or_default()))
}

fn index(v: &Value) -> Option<usize> {
    v.as_u64().and_then(|n| usize::try_from(n).ok())
}

/// A node's own transform, from its matrix or its move, turn and scale.
fn local(node: &Value) -> Result<Transform, String> {
    let numbers = |v: &Value, n: usize, default: &[f64]| -> Result<Vec<f64>, String> {
        match v.as_array() {
            None => Ok(default.to_vec()),
            Some(a) => {
                let out: Vec<f64> = a.iter().filter_map(Value::as_f64).collect();
                if out.len() == n && out.iter().all(|v| v.is_finite()) {
                    Ok(out)
                } else {
                    Err("has a node with a broken position".into())
                }
            }
        }
    };
    if node["matrix"].is_array() {
        // Column by column.
        let m = numbers(&node["matrix"], 16, &[])?;
        return Ok(Transform {
            m: [[m[0], m[4], m[8]], [m[1], m[5], m[9]], [m[2], m[6], m[10]]],
            t: [m[12], m[13], m[14]],
        });
    }
    let t = numbers(&node["translation"], 3, &[0.0; 3])?;
    let q = numbers(&node["rotation"], 4, &[0.0, 0.0, 0.0, 1.0])?;
    let s = numbers(&node["scale"], 3, &[1.0; 3])?;
    let [x, y, z, w] = [q[0], q[1], q[2], q[3]];
    let turn = [
        [
            1.0 - 2.0 * (y * y + z * z),
            2.0 * (x * y - z * w),
            2.0 * (x * z + y * w),
        ],
        [
            2.0 * (x * y + z * w),
            1.0 - 2.0 * (x * x + z * z),
            2.0 * (y * z - x * w),
        ],
        [
            2.0 * (x * z - y * w),
            2.0 * (y * z + x * w),
            1.0 - 2.0 * (x * x + y * y),
        ],
    ];
    let mut m = [[0.0; 3]; 3];
    for r in 0..3 {
        for c in 0..3 {
            m[r][c] = turn[r][c] * s[c];
        }
    }
    Ok(Transform {
        m,
        t: [t[0], t[1], t[2]],
    })
}

/// The values of one accessor: where they are in the binary chunk.
struct View<'a> {
    data: &'a [u8],
    stride: usize,
    count: usize,
    kind: u64,
    normalized: bool,
}

impl View<'_> {
    fn size(kind: u64) -> Option<usize> {
        match kind {
            5120 | 5121 => Some(1),
            5122 | 5123 => Some(2),
            5125 | 5126 => Some(4),
            _ => None,
        }
    }

    fn number(&self, item: usize, k: usize) -> f64 {
        let size = Self::size(self.kind).unwrap_or(1);
        let at = item * self.stride + k * size;
        let b = &self.data[at..at + size];
        let v = match self.kind {
            5120 => f64::from(b[0] as i8),
            5121 => f64::from(b[0]),
            5122 => f64::from(i16::from_le_bytes([b[0], b[1]])),
            5123 => f64::from(u16::from_le_bytes([b[0], b[1]])),
            5125 => f64::from(u32::from_le_bytes([b[0], b[1], b[2], b[3]])),
            _ => f64::from(f32::from_le_bytes([b[0], b[1], b[2], b[3]])),
        };
        if !self.normalized {
            return v;
        }
        match self.kind {
            5120 => (v / 127.0).max(-1.0),
            5121 => v / 255.0,
            5122 => (v / 32767.0).max(-1.0),
            5123 => v / 65535.0,
            _ => v,
        }
    }
}

struct Glb<'a> {
    doc: &'a Value,
    bin: &'a [u8],
}

impl<'a> Glb<'a> {
    /// Accessor `i`, holding `width` numbers per item, all inside the file.
    fn view(&self, i: usize, width: usize) -> Result<View<'a>, String> {
        let broken = || "has data that points outside the file".to_string();
        let a = &self.doc["accessors"][i];
        if a["sparse"].is_object() {
            return Err("uses sparse data, which isn't read".into());
        }
        let kind = a["componentType"].as_u64().ok_or_else(broken)?;
        let size = View::size(kind).ok_or_else(broken)?;
        let count = index(&a["count"]).ok_or_else(broken)?;
        let view = &self.doc["bufferViews"][index(&a["bufferView"]).ok_or_else(broken)?];
        let buffer = index(&view["buffer"]).ok_or_else(broken)?;
        if buffer != 0 || !self.doc["buffers"][0]["uri"].is_null() {
            return Err("keeps its data in a separate file; export a single .glb".into());
        }
        let start = index(&view["byteOffset"]).unwrap_or(0);
        let length = index(&view["byteLength"]).ok_or_else(broken)?;
        let bytes = start
            .checked_add(length)
            .and_then(|end| self.bin.get(start..end))
            .ok_or_else(broken)?;
        let offset = index(&a["byteOffset"]).unwrap_or(0);
        let stride = index(&view["byteStride"]).unwrap_or(size * width);
        if stride < size * width || stride > 1024 {
            return Err(broken());
        }
        let needed = match count.checked_sub(1) {
            None => 0,
            Some(last) => last
                .checked_mul(stride)
                .and_then(|n| n.checked_add(size * width))
                .ok_or_else(broken)?,
        };
        let data = bytes
            .get(offset..)
            .filter(|d| d.len() >= needed)
            .ok_or_else(broken)?;
        Ok(View {
            data,
            stride,
            count,
            kind,
            normalized: a["normalized"].as_bool().unwrap_or(false),
        })
    }

    fn colour(&self, material: &Value) -> Option<Rgb> {
        let m = &self.doc["materials"][index(material)?];
        let f = m["pbrMetallicRoughness"]["baseColorFactor"].as_array()?;
        let mut out = [0u8; 3];
        for (k, v) in out.iter_mut().enumerate() {
            // Stored linear; the page wants what a colour picker shows.
            let c = f.get(k)?.as_f64()?.clamp(0.0, 1.0);
            let c = if c <= 0.003_130_8 {
                c * 12.92
            } else {
                1.055 * c.powf(1.0 / 2.4) - 0.055
            };
            *v = (c * 255.0).round() as u8;
        }
        Some(out)
    }

    fn mesh(&self, i: usize, budget: &mut Budget) -> Result<Object, String> {
        let primitives = self.doc["meshes"][i]["primitives"]
            .as_array()
            .ok_or("refers to a mesh that doesn't exist")?;
        let mut out = Object::default();
        let mut colours: Vec<Rgb> = Vec::new();
        // Where each list of points went: the parts of a mesh often share one.
        let mut lists: HashMap<usize, u32> = HashMap::new();
        for p in primitives.iter().take(1024) {
            let mode = p["mode"].as_u64().unwrap_or(4);
            // Points and lines have nothing to draw as a surface.
            if !(4..=6).contains(&mode) {
                continue;
            }
            let Some(at) = index(&p["attributes"]["POSITION"]) else {
                continue;
            };
            let points = self.view(at, 3)?;
            let indices = match index(&p["indices"]) {
                Some(i) => Some(self.view(i, 1)?),
                None => None,
            };
            let corners = indices.as_ref().map_or(points.count, |v| v.count);
            let faces = if mode == 4 {
                corners / 3
            } else {
                corners.saturating_sub(2)
            };
            budget.triangles(faces)?;
            let first = match lists.get(&at) {
                Some(&first) => first,
                None => {
                    budget.points(points.count)?;
                    let first = out.pos.len() as u32;
                    for v in 0..points.count {
                        let mut q = [0.0; 3];
                        for (k, c) in q.iter_mut().enumerate() {
                            *c = coord(points.number(v, k))?;
                        }
                        out.pos.push(q);
                    }
                    lists.insert(at, first);
                    first
                }
            };
            let corner = |n: usize| -> Result<u32, String> {
                let i = indices.as_ref().map_or(n as f64, |v| v.number(n, 0));
                if i >= 0.0 && (i as usize) < points.count {
                    Ok(first + i as u32)
                } else {
                    Err("has a triangle pointing at a point that doesn't exist".into())
                }
            };
            let colour = self.colour(&p["material"]);
            let paint = match colour {
                Some(c) => match colours.iter().position(|k| *k == c) {
                    Some(i) => i,
                    None if colours.len() < 250 => {
                        colours.push(c);
                        colours.len() - 1
                    }
                    None => 0,
                },
                None => 255,
            } as u8;
            for f in 0..faces {
                let t = match mode {
                    4 => [corner(3 * f)?, corner(3 * f + 1)?, corner(3 * f + 2)?],
                    // A strip turns every other triangle the other way round.
                    5 => {
                        let odd = f % 2;
                        [corner(f + odd)?, corner(f + 1 - odd)?, corner(f + 2)?]
                    }
                    _ => [corner(f + 1)?, corner(f + 2)?, corner(0)?],
                };
                out.tri.push(t);
                out.paint.push(paint);
            }
        }
        crate::settle_colours(&mut out, colours);
        Ok(out)
    }
}
