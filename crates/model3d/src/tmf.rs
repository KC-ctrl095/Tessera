//! 3MF: a zip holding XML. Objects are meshes or lists of other objects, the
//! build list places them. Some slicers split objects into several files and
//! keep part names and filament colours beside them.

use std::collections::HashMap;
use std::rc::Rc;

use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};
use serde_json::Value;

use crate::mesh::{Budget, MAX_TRIANGLES, Object, Rgb, Transform, parse_coord};
use crate::zip::{MAX_ENTRY, Zip};
use crate::{MAX_LABEL, short};

/// How deep objects may hold other objects.
const MAX_DEPTH: usize = 16;
/// The most model files one archive may refer to.
const MAX_MODELS: usize = 512;
/// How deep elements may stand in each other; a model needs about 7.
const MAX_TAGS: usize = 64;
/// The longest slicer settings used (they are about 100 KB): as JSON values,
/// small objects take 80 times their text.
const MAX_SETTINGS: u64 = 4 << 20;

#[derive(Default)]
struct Model {
    /// Millimetres per unit of this file.
    scale: f64,
    objects: HashMap<u32, Entry>,
    items: Vec<Reference>,
}

#[derive(Default)]
struct Entry {
    name: String,
    mesh: Object,
    components: Vec<Reference>,
}

struct Reference {
    /// Shared, as every visit to a part keeps the path it is in.
    path: Option<Rc<str>>,
    id: u32,
    at: Transform,
}

/// An object being read, with its default material and place in it.
type Open = (u32, Entry, Option<(u32, u32)>);

/// What a slicer noted about an object or one of its parts.
#[derive(Default, Clone)]
struct Note {
    name: String,
    /// Filament number, from 1.
    extruder: Option<usize>,
    /// Not a printed part: a modifier or a cut-out volume.
    hidden: bool,
}

pub(crate) fn read(bytes: &[u8], budget: &mut Budget) -> Result<Vec<Object>, String> {
    let zip = Zip::open(bytes)?;
    let root: Rc<str> = root_path(&zip, budget)?.into();
    let mut defined = 0;
    let mut models = HashMap::new();
    let text = zip.text(&root, MAX_ENTRY, budget)?;
    models.insert(root.clone(), parse(&text, &mut defined, budget)?);
    drop(text);
    let notes = notes(&zip, budget)?;
    let filaments = filament_colours(&zip, budget);

    // Depth first without recursion, in build order.
    struct Visit {
        path: Rc<str>,
        id: u32,
        at: Transform,
        depth: usize,
        name: String,
        /// The build item's object, which the slicer's notes are filed under.
        top: u32,
    }
    let build = &models[&root];
    let scale = build.scale;
    let mut stack: Vec<Visit> = build
        .items
        .iter()
        .rev()
        .map(|item| Visit {
            path: item.path.clone().unwrap_or_else(|| root.clone()),
            id: item.id,
            at: item.at,
            depth: 0,
            name: String::new(),
            top: item.id,
        })
        .collect();
    let mut out = Vec::new();
    // Which filament each drawn object is printed with.
    let mut extruders: Vec<Option<usize>> = Vec::new();
    let mut visits = 0;
    while let Some(v) = stack.pop() {
        visits += 1;
        if visits > 20_000 {
            return Err("has too many objects inside each other".into());
        }
        if !models.contains_key(&v.path) {
            if models.len() >= MAX_MODELS {
                return Err("refers to too many model files".into());
            }
            let text = zip.text(&v.path, MAX_ENTRY, budget)?;
            let model = parse(&text, &mut defined, budget)?;
            models.insert(v.path.clone(), model);
        }
        let entry = models[&v.path]
            .objects
            .get(&v.id)
            .ok_or("refers to an object that doesn't exist")?;
        let own = notes.get(&(v.top, (v.depth > 0).then_some(v.id)));
        let top = notes.get(&(v.top, None));
        let name = own
            .map(|n| n.name.as_str())
            .filter(|n| !n.is_empty())
            .unwrap_or(&entry.name);
        let name = if name.is_empty() { &v.name } else { name };
        if own.is_some_and(|n| n.hidden) {
            continue;
        }
        if !entry.mesh.tri.is_empty() {
            budget.instance()?;
            budget.triangles(entry.mesh.tri.len())?;
            budget.points(entry.mesh.pos.len())?;
            let mut object = entry.mesh.clone();
            object.place(&v.at)?;
            object.name = name.to_string();
            extruders.push(
                own.and_then(|n| n.extruder)
                    .or(top.and_then(|n| n.extruder)),
            );
            out.push(object);
        }
        if v.depth >= MAX_DEPTH && !entry.components.is_empty() {
            return Err("nests objects too deeply".into());
        }
        // A part with no name of its own is called after what holds it.
        for c in entry.components.iter().rev() {
            if stack.len() > 20_000 {
                return Err("has too many objects inside each other".into());
            }
            stack.push(Visit {
                path: c.path.clone().unwrap_or_else(|| v.path.clone()),
                id: c.id,
                at: v.at.after(&c.at),
                depth: v.depth + 1,
                name: name.to_string(),
                top: v.top,
            });
        }
    }
    if scale != 1.0 {
        let mm = Transform {
            m: [[scale, 0.0, 0.0], [0.0, scale, 0.0], [0.0, 0.0, scale]],
            t: [0.0; 3],
        };
        for o in &mut out {
            o.place(&mm)?;
        }
    }
    // A project printed in one colour says nothing about which part is which.
    let used: std::collections::HashSet<Rgb> = extruders
        .iter()
        .filter_map(|e| filaments.get(e.unwrap_or(1).checked_sub(1)?))
        .copied()
        .collect();
    if used.len() > 1 {
        for (o, e) in out.iter_mut().zip(&extruders) {
            if o.color.is_none() && o.paint.is_empty() {
                o.color = e
                    .unwrap_or(1)
                    .checked_sub(1)
                    .and_then(|i| filaments.get(i))
                    .copied();
            }
        }
    }
    Ok(out)
}

/// The main model file, as the package's relationships name it.
fn root_path(zip: &Zip, budget: &mut Budget) -> Result<String, String> {
    if zip.has("_rels/.rels") {
        let text = zip.text("_rels/.rels", MAX_ENTRY, budget)?;
        let mut xml = Reader::from_str(&text);
        let mut depth = 0;
        loop {
            match next(&mut xml, &mut depth)? {
                Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == "Relationship" => {
                    let a = attributes(&e)?;
                    if a.get("Type").is_some_and(|t| t.ends_with("3dmodel"))
                        && let Some(target) = a.get("Target")
                    {
                        return Ok(clean(target));
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
    }
    if zip.has("3D/3dmodel.model") {
        Ok("3d/3dmodel.model".into())
    } else {
        Err("has no 3D model inside".into())
    }
}

/// The next piece of XML. The reader remembers every element that isn't closed
/// yet, so they are counted in `depth`.
fn next<'a>(xml: &mut Reader<&'a [u8]>, depth: &mut usize) -> Result<Event<'a>, String> {
    let event = xml.read_event().map_err(|_| "has damaged XML")?;
    match event {
        Event::Start(_) if *depth == MAX_TAGS => return Err("has damaged XML".into()),
        Event::Start(_) => *depth += 1,
        Event::End(_) => *depth -= 1,
        _ => {}
    }
    Ok(event)
}

fn clean(path: &str) -> String {
    path.trim_start_matches('/').to_ascii_lowercase()
}

/// An element's attributes by local name.
fn attributes<'a>(e: &'a BytesStart) -> Result<HashMap<&'a str, String>, String> {
    let mut out = HashMap::new();
    for a in e.attributes().take(64) {
        let a = a.map_err(|_| "has damaged XML")?;
        let value = a
            .normalized_value(XmlVersion::Implicit1_0)
            .map_err(|_| "has damaged XML")?;
        out.insert(a.key.local_name().into_inner(), value.into_owned());
    }
    Ok(out)
}

fn number(a: &HashMap<&str, String>, key: &str) -> Option<u32> {
    a.get(key)?.trim().parse().ok()
}

fn colour(text: &str) -> Option<Rgb> {
    let hex = text.trim().strip_prefix('#')?;
    if !matches!(hex.len(), 6 | 8) || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let part = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    Some([part(0)?, part(2)?, part(4)?])
}

fn transform(text: Option<&String>) -> Result<Transform, String> {
    let Some(text) = text else {
        return Ok(Transform::IDENTITY);
    };
    let n: Vec<f64> = text
        .split_ascii_whitespace()
        .map(str::parse)
        .collect::<Result<_, _>>()
        .map_err(|_| "has a broken transform")?;
    if n.len() != 12 || !n.iter().all(|v| v.is_finite()) {
        return Err("has a broken transform".into());
    }
    // Written row by row for row vectors: the columns of ours.
    Ok(Transform {
        m: [[n[0], n[3], n[6]], [n[1], n[4], n[7]], [n[2], n[5], n[8]]],
        t: [n[9], n[10], n[11]],
    })
}

fn parse(text: &str, defined: &mut usize, budget: &mut Budget) -> Result<Model, String> {
    let mut xml = Reader::from_str(text);
    let mut model = Model {
        scale: 1.0,
        ..Model::default()
    };
    // Material and colour lists by id.
    let mut groups: HashMap<u32, Vec<Rgb>> = HashMap::new();
    let mut group: Option<u32> = None;
    // The object being read, with its default material.
    let mut object: Option<Open> = None;
    let mut palette: Vec<Rgb> = Vec::new();
    let mut depth = 0;
    loop {
        let event = next(&mut xml, &mut depth)?;
        let empty = matches!(event, Event::Empty(_));
        match event {
            Event::Start(e) | Event::Empty(e) => match e.local_name().as_ref() {
                "vertex" => {
                    let Some((_, entry, _)) = &mut object else {
                        continue;
                    };
                    let a = attributes(&e)?;
                    let mut p = [0.0; 3];
                    for (v, key) in p.iter_mut().zip(["x", "y", "z"]) {
                        *v = parse_coord(a.get(key).ok_or("has a point without a coordinate")?)?;
                    }
                    budget.points(1)?;
                    entry.mesh.pos.push(p);
                }
                "triangle" => {
                    let Some((_, entry, default)) = &mut object else {
                        continue;
                    };
                    let a = attributes(&e)?;
                    let mut t = [0; 3];
                    for (v, key) in t.iter_mut().zip(["v1", "v2", "v3"]) {
                        *v = number(&a, key)
                            .filter(|&i| (i as usize) < entry.mesh.pos.len())
                            .ok_or("has a triangle pointing at a point that doesn't exist")?;
                    }
                    *defined += 1;
                    if *defined > MAX_TRIANGLES {
                        return Err(format!(
                            "has more than {} million triangles; export it coarser",
                            MAX_TRIANGLES / 1_000_000
                        ));
                    }
                    let pid = number(&a, "pid").or(default.map(|d| d.0));
                    let index = number(&a, "p1").or(default.map(|d| d.1));
                    let paint = match pid.and_then(|p| groups.get(&p)?.get(index? as usize)) {
                        Some(&c) => match palette.iter().position(|k| *k == c) {
                            Some(i) => i as u8,
                            None if palette.len() < 250 => {
                                palette.push(c);
                                palette.len() as u8 - 1
                            }
                            None => 0,
                        },
                        None => 255,
                    };
                    entry.mesh.tri.push(t);
                    entry.mesh.paint.push(paint);
                }
                "model" => {
                    let a = attributes(&e)?;
                    model.scale = match a.get("unit").map(String::as_str) {
                        None | Some("millimeter") => 1.0,
                        Some("micron") => 0.001,
                        Some("centimeter") => 10.0,
                        Some("inch") => 25.4,
                        Some("foot") => 304.8,
                        Some("meter") => 1000.0,
                        Some(_) => return Err("uses a unit of length that isn't known".into()),
                    };
                }
                "basematerials" | "colorgroup" => {
                    group = number(&attributes(&e)?, "id").filter(|_| !empty);
                    if let Some(id) = group {
                        groups.insert(id, Vec::new());
                    }
                }
                "base" | "color" => {
                    let a = attributes(&e)?;
                    if let Some(list) = group.and_then(|g| groups.get_mut(&g))
                        && list.len() < 4096
                    {
                        let c = a.get("displaycolor").or_else(|| a.get("color"));
                        // A place is kept even for a colour that can't be read: they are counted.
                        list.push(c.and_then(|c| colour(c)).unwrap_or([160, 160, 160]));
                    }
                }
                "object" => {
                    budget.entry()?;
                    let a = attributes(&e)?;
                    let id = number(&a, "id").ok_or("has an object without a number")?;
                    let default = number(&a, "pid").map(|p| (p, number(&a, "pindex").unwrap_or(0)));
                    palette.clear();
                    let entry = Entry {
                        name: a
                            .get("name")
                            .map_or_else(String::new, |n| short(n, MAX_LABEL)),
                        ..Entry::default()
                    };
                    if empty {
                        model.objects.insert(id, entry);
                    } else {
                        object = Some((id, entry, default));
                    }
                }
                "component" | "item" => {
                    budget.entry()?;
                    let item = e.local_name().as_ref() == "item";
                    let a = attributes(&e)?;
                    let reference = Reference {
                        path: a.get("path").map(|p| clean(p).into()),
                        id: number(&a, "objectid").ok_or("has a reference without a number")?,
                        at: transform(a.get("transform"))?,
                    };
                    let list = if item {
                        &mut model.items
                    } else if let Some((_, entry, _)) = &mut object {
                        &mut entry.components
                    } else {
                        continue;
                    };
                    list.push(reference);
                }
                _ => {}
            },
            Event::End(e) => match e.local_name().as_ref() {
                "object" => {
                    if let Some((id, mut entry, _)) = object.take() {
                        crate::settle_colours(&mut entry.mesh, std::mem::take(&mut palette));
                        model.objects.insert(id, entry);
                    }
                }
                "basematerials" | "colorgroup" => group = None,
                _ => {}
            },
            Event::Eof => break,
            _ => {}
        }
    }
    if object.is_some() {
        return Err("is cut short".into());
    }
    Ok(model)
}

/// The slicer's names and filaments, by build object and part. Missing or
/// odd notes are simply not used.
fn notes(zip: &Zip, budget: &mut Budget) -> Result<HashMap<(u32, Option<u32>), Note>, String> {
    let mut out = HashMap::new();
    const PATH: &str = "Metadata/model_settings.config";
    if !zip.has(PATH) {
        return Ok(out);
    }
    let text = zip.text(PATH, MAX_ENTRY, budget)?;
    let mut xml = Reader::from_str(&text);
    let (mut object, mut part): (Option<u32>, Option<u32>) = (None, None);
    let mut depth = 0;
    loop {
        match next(&mut xml, &mut depth) {
            Ok(Event::Start(e) | Event::Empty(e)) => match e.local_name().as_ref() {
                "object" => object = number(&attributes(&e)?, "id"),
                "part" => {
                    let a = attributes(&e)?;
                    part = number(&a, "id");
                    if let (Some(o), Some(p)) = (object, part)
                        && out.len() < 20_000
                    {
                        let note: &mut Note = out.entry((o, Some(p))).or_default();
                        note.hidden = a.get("subtype").is_some_and(|s| s != "normal_part");
                    }
                }
                "metadata" => {
                    let a = attributes(&e)?;
                    let (Some(o), Some(value)) = (object, a.get("value")) else {
                        continue;
                    };
                    if out.len() >= 20_000 {
                        continue;
                    }
                    let note: &mut Note = out.entry((o, part)).or_default();
                    match a.get("key").map(String::as_str) {
                        Some("name") => note.name = short(value, MAX_LABEL),
                        Some("extruder") => note.extruder = value.parse().ok().filter(|&n| n > 0),
                        _ => {}
                    }
                }
                _ => {}
            },
            Ok(Event::End(e)) => match e.local_name().as_ref() {
                "object" => object = None,
                "part" => part = None,
                _ => {}
            },
            Ok(Event::Eof) | Err(_) => break,
            Ok(_) => {}
        }
    }
    Ok(out)
}

fn filament_colours(zip: &Zip, budget: &mut Budget) -> Vec<Rgb> {
    const PATH: &str = "Metadata/project_settings.config";
    let settings: Option<Value> = zip
        .has(PATH)
        .then(|| zip.text(PATH, MAX_SETTINGS, budget).ok())
        .flatten()
        .and_then(|t| serde_json::from_str(&t).ok());
    settings
        .as_ref()
        .and_then(|s| s["filament_colour"].as_array())
        .map(|a| {
            a.iter()
                .take(64)
                .map(|c| c.as_str().and_then(colour).unwrap_or([160, 160, 160]))
                .collect()
        })
        .unwrap_or_default()
}
