//! 3D model files as a page a chat can draw: the files are read here, and the
//! page gets only a compact mesh, so a phone needs no loaders and no network.
//!
//! The files are untrusted. Everything read from them is bounded (sizes,
//! counts, nesting, unpacking), indices are checked, and numbers that can't be
//! drawn are refused.

mod glb;
mod mesh;
mod obj;
mod options;
mod render;
mod stl;
#[cfg(test)]
mod tests;
mod tmf;
mod zip;

use std::borrow::Cow;

use mesh::{Budget, Object, Rgb, Transform};

/// File endings [`page`] reads (lowercase, without the dot).
pub const KINDS: &[&str] = &["stl", "3mf", "glb", "obj"];

/// The most files in one call, and their size together.
pub const MAX_FILES: usize = 64;
pub const MAX_BYTES: usize = 256 << 20;
/// The longest name of a part, in characters.
const MAX_LABEL: usize = 60;
/// The longest line of a text file, in bytes.
const MAX_LINE: usize = 1 << 20;
/// Parts listed one by one; smaller ones beyond this are drawn as one.
const MAX_PARTS: usize = 64;
/// Denser models are thinned: a phone still turns this many smoothly.
const MAX_SHOWN: usize = 350_000;
/// Neutral for a single part, calm and apart from each other for several.
const SINGLE: Rgb = [0xae, 0xb3, 0xbb];
const PALETTE: &[Rgb] = &[
    [0xb9, 0xbd, 0xc4],
    [0x6f, 0x93, 0xc0],
    [0xc9, 0xa4, 0x6a],
    [0x7f, 0xaa, 0x8a],
    [0xbd, 0x7f, 0x72],
    [0x99, 0x89, 0xb8],
    [0x5f, 0xa3, 0xa8],
    [0xaa, 0xa3, 0x6b],
];

/// One model file, already read.
#[derive(Debug, Clone)]
pub struct Source {
    /// Shown to the user, e.g. `lid.stl`; its ending says what it is.
    pub name: String,
    pub bytes: Vec<u8>,
}

/// A page to draw in the chat, and what the agent is told about it.
#[derive(Debug, Clone, PartialEq)]
pub struct Page {
    pub html: String,
    /// One line, e.g. `3 parts, 84,120 triangles, 120 × 80 × 35 mm`.
    pub summary: String,
}

/// One object to draw, with the names it answers to.
#[derive(Debug, Clone)]
pub(crate) struct Part {
    /// Its own, unlike any other's: `screw 2`.
    pub name: String,
    /// What the legend says; copies of one thing share it: `screw`.
    pub label: String,
    /// Whether the label was read from inside the file.
    pub inside: bool,
    /// The file it came from.
    pub file: String,
    pub object: Object,
    pub color: Rgb,
    /// How a cut through it is filled, see [`mesh::Health::cap`].
    pub cap: u8,
    /// Edges with a face on one side only.
    pub open: usize,
}

fn extension(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default()
}

/// A file name without its ending.
pub(crate) fn stem(name: &str) -> &str {
    name.rsplit_once('.')
        .map_or(name, |(s, e)| if s.is_empty() { e } else { s })
}

/// Text cut to `max` characters, without control characters.
pub(crate) fn short(text: &str, max: usize) -> String {
    // A name of megabytes isn't gone through to keep its start.
    let clean: String = text
        .chars()
        .take(max * 16)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let clean = clean.trim();
    match clean.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", clean[..end].trim_end()),
        None => clean.to_string(),
    }
}

/// A name without what could end its quotation marks or hide text in it.
pub(crate) fn plain_name(name: &str) -> String {
    let odd = |c: char| {
        c.is_control()
            || matches!(c, '"' | '`' | '«' | '»' | '“'..='‟' | '″' | '〝'..='〟' | '＂')
            // Characters that aren't seen, or turn the text around.
            || matches!(c, '\u{ad}' | '\u{61c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}')
            || matches!(c, '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
    };
    name.replace(odd, "").trim().to_string()
}

/// A name as the agent gets it: the file's words, not Tessera's.
pub(crate) fn quoted(name: &str) -> String {
    format!("“{}”", plain_name(name))
}

/// The lines of a text file, one at a time: bytes that aren't text take three
/// times their size as a `String`.
pub(crate) fn lines(bytes: &[u8]) -> impl Iterator<Item = Result<Cow<'_, str>, String>> {
    bytes.split(|&b| b == b'\n').map(|line| {
        if line.len() > MAX_LINE {
            return Err("has a line that is far too long".into());
        }
        Ok(String::from_utf8_lossy(
            line.strip_suffix(b"\r").unwrap_or(line),
        ))
    })
}

/// The colours used by single triangles: one colour becomes the object's own.
/// `255` in the paint means "no colour of its own".
pub(crate) fn settle_colours(object: &mut Object, palette: Vec<Rgb>) {
    let first = object.paint.first().copied();
    if object.paint.iter().all(|&p| Some(p) == first) {
        object.color = first.and_then(|p| palette.get(p as usize).copied());
        object.paint.clear();
    } else {
        object.palette = palette;
    }
}

/// The objects of one file, in mm with Z up.
fn read(
    source: &Source,
    up: Option<bool>,
    budget: &mut Budget,
    notes: &mut Vec<String>,
) -> Result<Vec<Object>, String> {
    let kind = extension(&source.name);
    let bytes = &source.bytes[..];
    let mut objects = match kind.as_str() {
        "stl" => stl::read(bytes, budget)?,
        "obj" => obj::read(bytes, budget)?,
        "glb" => glb::read(bytes, budget)?,
        "3mf" => tmf::read(bytes, budget)?,
        _ => return Err("isn't an STL, 3MF, GLB or OBJ file".into()),
    };
    let glb = kind == "glb";
    // glTF is in metres with Y up; the others are read as printed: mm, Z up.
    let mut scale = 1.0;
    if glb {
        let all: Vec<mesh::Vec3> = objects
            .iter()
            .flat_map(|o| {
                let (a, b) = o.bounds();
                [a, b]
            })
            .collect();
        let (min, max) = mesh::bounds(&all);
        // Nothing printable is 20 m long: such a file holds millimetres.
        if (0..3).any(|k| max[k] - min[k] > 20.0) {
            notes.push(format!(
                "{} is too large to be in metres, so it was read as millimetres",
                short(&source.name, 60)
            ));
        } else {
            scale = 1000.0;
        }
    }
    let y_up = up.unwrap_or(glb);
    if scale != 1.0 || y_up {
        let s = scale;
        let turn = Transform {
            m: if y_up {
                [[s, 0.0, 0.0], [0.0, 0.0, -s], [0.0, s, 0.0]]
            } else {
                [[s, 0.0, 0.0], [0.0, s, 0.0], [0.0, 0.0, s]]
            },
            t: [0.0; 3],
        };
        for o in &mut objects {
            o.place(&turn)?;
        }
    }
    for o in &mut objects {
        o.weld();
    }
    objects.retain(|o| !o.tri.is_empty());
    if objects.is_empty() {
        return Err("has no surfaces to show".into());
    }
    Ok(objects)
}

/// Names every object: the file's name for a file holding one thing, else the
/// object's own.
fn name_parts(files: Vec<(String, Vec<Object>)>) -> Vec<Part> {
    let mut parts: Vec<Part> = Vec::new();
    let mut taken = std::collections::HashSet::new();
    for (file, objects) in files {
        let alone = objects.len() == 1;
        let stem = short(stem(&file), MAX_LABEL);
        for (i, object) in objects.into_iter().enumerate() {
            let own = short(&object.name, MAX_LABEL);
            let inside = !alone && !plain_name(&own).is_empty();
            let label = if alone {
                stem.clone()
            } else if !inside {
                format!("{stem} {}", i + 1)
            } else {
                // Slicers name objects after the file they came from.
                match own.rsplit_once('.') {
                    Some((s, e)) if KINDS.contains(&e.to_ascii_lowercase().as_str()) => {
                        s.to_string()
                    }
                    _ => own,
                }
            };
            let mut name = label.clone();
            let mut n = 1;
            while !taken.insert(name.to_lowercase()) {
                n += 1;
                name = format!("{label} {n}");
            }
            parts.push(Part {
                name,
                label,
                inside,
                file: file.clone(),
                object,
                color: SINGLE,
                cap: 2,
                open: 0,
            });
        }
    }
    parts
}

/// Keeps the largest parts apart and draws the rest as one.
fn gather(parts: &mut Vec<Part>) {
    if parts.len() <= MAX_PARTS {
        return;
    }
    let mut by_size: Vec<usize> = (0..parts.len()).collect();
    by_size.sort_by_key(|&i| std::cmp::Reverse(parts[i].object.tri.len()));
    let keep: std::collections::HashSet<usize> = by_size.into_iter().take(MAX_PARTS - 1).collect();
    let mut rest = Object::default();
    let mut count = 0;
    let mut kept = Vec::new();
    for (i, mut part) in std::mem::take(parts).into_iter().enumerate() {
        if keep.contains(&i) {
            kept.push(part);
            continue;
        }
        count += 1;
        let first = rest.pos.len() as u32;
        rest.pos.append(&mut part.object.pos);
        rest.tri
            .extend(part.object.tri.iter().map(|t| t.map(|v| v + first)));
    }
    let label = format!("{count} smaller parts");
    kept.push(Part {
        name: label.clone(),
        label,
        inside: false,
        file: String::new(),
        object: rest,
        color: SINGLE,
        cap: 2,
        open: 0,
    });
    *parts = kept;
}

/// The page for these models. `options` are the tool's own arguments (part
/// names and colours, a cut, steps), checked here.
pub fn page(models: &[Source], options: &serde_json::Value) -> Result<Page, String> {
    if models.is_empty() {
        return Err("Name at least one model file.".into());
    }
    if models.len() > MAX_FILES {
        return Err(format!(
            "At most {MAX_FILES} model files can be shown together."
        ));
    }
    if models.iter().map(|m| m.bytes.len()).sum::<usize>() > MAX_BYTES {
        return Err(format!(
            "The model files are over {} MB together; export them coarser.",
            MAX_BYTES >> 20
        ));
    }
    let options = &plain(options);
    let up = match options["up"].as_str() {
        None => None,
        Some("y" | "Y") => Some(true),
        Some("z" | "Z") => Some(false),
        Some(_) => return Err("`up` is \"y\" or \"z\".".into()),
    };
    let mut budget = Budget::new();
    let mut notes = Vec::new();
    let mut files = Vec::new();
    for model in models {
        let objects = read(model, up, &mut budget, &mut notes)
            .map_err(|e| format!("{} {e}.", short(&model.name, 80)))?;
        files.push((model.name.clone(), objects));
    }
    let mut parts = name_parts(files);
    gather(&mut parts);

    // Colours: the file's own, else one per thing.
    let mut labels: Vec<&str> = Vec::new();
    for p in &parts {
        if !labels.contains(&p.label.as_str()) {
            labels.push(&p.label);
        }
    }
    let colours: Vec<Rgb> = parts
        .iter()
        .map(|p| {
            let at = labels.iter().position(|l| *l == p.label).unwrap_or(0);
            match p.object.color {
                Some(c) => c,
                None if labels.len() == 1 => SINGLE,
                None => PALETTE[at % PALETTE.len()],
            }
        })
        .collect();
    let triangles: usize = parts.iter().map(|p| p.object.tri.len()).sum();
    for (p, c) in parts.iter_mut().zip(colours) {
        p.color = c;
        // Before thinning, so the holes reported are the file's own.
        let health = p.object.health();
        p.open = health.open;
        p.cap = health.cap();
        if p.cap == 2 {
            p.object.face_outward();
        }
    }
    thin(&mut parts, MAX_SHOWN);

    let start = options::start(&mut parts, options).map_err(sentence)?;
    let states = options::steps(&parts, start, options).map_err(sentence)?;
    let cut = options::cut(options).map_err(sentence)?;
    Ok(render::page(&mut parts, &states, cut, triangles, notes))
}

/// The tool's schema names only `path`, so some models send the rest as JSON
/// written into a string: read it as if it weren't.
fn plain(options: &serde_json::Value) -> serde_json::Value {
    let mut out = options.clone();
    if let Some(map) = out.as_object_mut() {
        for key in ["parts", "steps", "cut"] {
            if let Some(text) = map.get(key).and_then(serde_json::Value::as_str)
                && text.trim_start().starts_with(['[', '{'])
                && let Ok(value) = serde_json::from_str(text)
            {
                map.insert(key.into(), value);
            }
        }
    }
    out
}

/// Thins the parts to about `target` triangles together.
pub(crate) fn thin(parts: &mut [Part], target: usize) {
    let total: usize = parts.iter().map(|p| p.object.tri.len()).sum();
    if total <= target {
        return;
    }
    let share = target as f64 / total as f64;
    for p in parts {
        // A small part keeps all of its own: it costs little and would suffer most.
        let goal = ((p.object.tri.len() as f64 * share) as usize).max(2_000);
        p.object.simplify(goal);
    }
}

fn sentence(mut text: String) -> String {
    if let Some(first) = text.get(..1)
        && first.bytes().all(|b| b.is_ascii_lowercase())
    {
        let upper = first.to_ascii_uppercase();
        text.replace_range(..1, &upper);
    }
    text.push('.');
    text
}
