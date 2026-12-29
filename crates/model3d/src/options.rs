//! The tool's own arguments: names and colours for parts, building steps and a
//! cut. Forgiving about shapes, and plain about a name that doesn't exist.

use serde_json::Value;

use crate::mesh::{Rgb, Vec3};
use crate::{MAX_LABEL, Part, plain_name, quoted};

const MAX_STEPS: usize = 40;
const MAX_TEXT: usize = 160;

/// Where every part is at one step.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct State {
    pub text: String,
    pub moved: Vec<Vec3>,
    /// Degrees about the part's own middle: x, then y, then z.
    pub turned: Vec<Vec3>,
    pub hidden: Vec<bool>,
    pub color: Vec<Rgb>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Cut {
    pub axis: usize,
    /// Where the plane crosses the axis, in mm; the middle when not given.
    pub at: Option<f32>,
    /// Which side stays: the higher one.
    pub above: bool,
}

/// Fails on a key that would be silently ignored, such as `moves` for `move`.
fn keys<'a>(
    v: &'a Value,
    what: &str,
    known: &[&str],
) -> Result<&'a serde_json::Map<String, Value>, String> {
    let map = v
        .as_object()
        .ok_or_else(|| format!("each entry of `{what}` must be an object"))?;
    if let Some(k) = map.keys().find(|k| !known.contains(&k.as_str())) {
        return Err(format!(
            "`{what}` doesn't take `{k}`; it takes {}",
            known.join(", ")
        ));
    }
    Ok(map)
}

fn list<'a>(args: &'a Value, key: &str) -> Result<Vec<&'a Value>, String> {
    match &args[key] {
        Value::Null => Ok(Vec::new()),
        Value::Array(a) => Ok(a.iter().collect()),
        v @ Value::Object(_) => Ok(vec![v]),
        _ => Err(format!("`{key}` must be a list")),
    }
}

/// Three numbers: `[x, y, z]`, or `{"z": 40}` with the rest zero.
fn triple(v: &Value, what: &str) -> Result<Vec3, String> {
    let bad = || format!("`{what}` takes three numbers, such as [0, 0, 40]");
    let number = |v: &Value| {
        v.as_f64()
            .filter(|n| n.is_finite() && n.abs() <= 1e6)
            .map(|n| n as f32)
            .ok_or_else(bad)
    };
    match v {
        Value::Array(a) if a.len() == 3 => Ok([number(&a[0])?, number(&a[1])?, number(&a[2])?]),
        Value::Object(o) if o.keys().all(|k| matches!(k.as_str(), "x" | "y" | "z")) => {
            let mut out = [0.0; 3];
            for (i, k) in ["x", "y", "z"].iter().enumerate() {
                if let Some(v) = o.get(*k) {
                    out[i] = number(v)?;
                }
            }
            Ok(out)
        }
        _ => Err(bad()),
    }
}

pub(crate) fn colour(v: &Value) -> Result<Rgb, String> {
    let text = v.as_str().unwrap_or_default().trim().to_ascii_lowercase();
    let named = match text.as_str() {
        "red" => Some("#c4554d"),
        "orange" => Some("#d0884a"),
        "yellow" => Some("#d3b64c"),
        "green" => Some("#6a9f6a"),
        "teal" => Some("#4f9a96"),
        "blue" => Some("#5b86c4"),
        "purple" => Some("#8f74b8"),
        "pink" => Some("#c67f9c"),
        "brown" => Some("#94714f"),
        "black" => Some("#303236"),
        "white" => Some("#e8e8e6"),
        "grey" | "gray" => Some("#8d9197"),
        "silver" => Some("#bfc3c9"),
        "gold" => Some("#c6a352"),
        "beige" => Some("#cbb994"),
        _ => None,
    };
    let hex = named.unwrap_or(&text).strip_prefix('#').unwrap_or_default();
    let digits = |i: usize, n: usize| u8::from_str_radix(&hex[i..i + n], 16).ok();
    let out = if hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        match hex.len() {
            3 => (digits(0, 1), digits(1, 1), digits(2, 1)),
            6 | 8 => (digits(0, 2), digits(2, 2), digits(4, 2)),
            _ => (None, None, None),
        }
    } else {
        (None, None, None)
    };
    match out {
        (Some(r), Some(g), Some(b)) => {
            let wide = if hex.len() == 3 { 17 } else { 1 };
            Ok([r * wide, g * wide, b * wide])
        }
        _ => Err(format!(
            "`{}` isn't a colour; use one like #5b86c4",
            v.as_str().unwrap_or_default()
        )),
    }
}

/// The parts `key` means: a label (all copies of a thing), a part's own name,
/// or the file it came from.
pub(crate) fn find(parts: &[Part], key: &str) -> Result<Vec<usize>, String> {
    let key = key.trim();
    let file = key.rsplit(['/', '\\']).next().unwrap_or(key);
    // As the agent was told the names.
    let same = |a: &str, b: &str| plain_name(a).to_lowercase() == plain_name(b).to_lowercase();
    let pick = |f: &dyn Fn(&Part) -> bool| -> Vec<usize> {
        (0..parts.len()).filter(|&i| f(&parts[i])).collect()
    };
    let by: [&dyn Fn(&Part) -> bool; 3] =
        [&|p| same(&p.label, key), &|p| same(&p.name, key), &|p| {
            same(&p.file, file) || same(crate::stem(&p.file), file)
        }];
    for f in by {
        let found = pick(f);
        if !found.is_empty() {
            return Ok(found);
        }
    }
    let names: Vec<String> = parts.iter().map(|p| quoted(&p.name)).collect();
    Err(format!(
        "there is no part called `{key}`; the parts are: {}",
        names.join(", ")
    ))
}

/// Applies `parts` to the parts themselves and returns where they start.
pub(crate) fn start(parts: &mut [Part], args: &Value) -> Result<State, String> {
    let mut state = State {
        text: String::new(),
        moved: vec![[0.0; 3]; parts.len()],
        turned: vec![[0.0; 3]; parts.len()],
        hidden: vec![false; parts.len()],
        color: parts.iter().map(|p| p.color).collect(),
    };
    for entry in list(args, "parts")? {
        let map = keys(
            entry,
            "parts",
            &["name", "path", "label", "color", "hidden", "move", "turn"],
        )?;
        let key = map
            .get("name")
            .or_else(|| map.get("path"))
            .and_then(Value::as_str)
            .ok_or("each entry of `parts` needs a `name` or a `path`")?;
        for i in find(parts, key)? {
            if let Some(label) = map.get("label").and_then(Value::as_str) {
                parts[i].label = crate::short(label, MAX_LABEL);
                parts[i].inside = false;
            }
            if let Some(v) = map.get("color") {
                state.color[i] = colour(v)?;
                parts[i].color = state.color[i];
                // The agent's colour wins over the file's per-face ones.
                parts[i].object.paint.clear();
                parts[i].object.palette.clear();
            }
            if let Some(v) = map.get("hidden") {
                state.hidden[i] = v.as_bool().ok_or("`hidden` is true or false")?;
            }
            if let Some(v) = map.get("move") {
                state.moved[i] = triple(v, "move")?;
            }
            if let Some(v) = map.get("turn") {
                state.turned[i] = triple(v, "turn")?;
            }
        }
    }
    Ok(state)
}

/// The states after each step, the first one being `start`.
pub(crate) fn steps(parts: &[Part], start: State, args: &Value) -> Result<Vec<State>, String> {
    let steps = list(args, "steps")?;
    if steps.len() > MAX_STEPS {
        return Err(format!("`steps` takes at most {MAX_STEPS}"));
    }
    let mut states = vec![start];
    for step in steps {
        let map = keys(
            step,
            "steps",
            &["text", "move", "turn", "hide", "show", "color"],
        )?;
        let mut next = states[states.len() - 1].clone();
        next.text = crate::short(
            map.get("text").and_then(Value::as_str).unwrap_or_default(),
            MAX_TEXT,
        );
        // `{"lid": …}`, one entry per part.
        let each = |key: &str| -> Result<Vec<(Vec<usize>, &Value)>, String> {
            match map.get(key) {
                None | Some(Value::Null) => Ok(Vec::new()),
                Some(Value::Object(o)) => o
                    .iter()
                    .map(|(name, v)| Ok((find(parts, name)?, v)))
                    .collect(),
                Some(_) => Err(format!(
                    "a step's `{key}` names parts, such as {{\"lid\": …}}"
                )),
            }
        };
        for (found, v) in each("move")? {
            let by = triple(v, "move")?;
            for i in found {
                for (v, d) in next.moved[i].iter_mut().zip(by) {
                    *v += d;
                }
            }
        }
        for (found, v) in each("turn")? {
            let by = triple(v, "turn")?;
            for i in found {
                for (v, d) in next.turned[i].iter_mut().zip(by) {
                    *v += d;
                }
            }
        }
        for (found, v) in each("color")? {
            let c = colour(v)?;
            for i in found {
                next.color[i] = c;
            }
        }
        for (key, hidden) in [("hide", true), ("show", false)] {
            let names = match map.get(key) {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(a)) => a.iter().collect(),
                Some(v) => vec![v],
            };
            for name in names {
                let name = name
                    .as_str()
                    .ok_or_else(|| format!("a step's `{key}` is a list of part names"))?;
                for i in find(parts, name)? {
                    next.hidden[i] = hidden;
                }
            }
        }
        states.push(next);
    }
    Ok(states)
}

/// `cut`: `{"axis": "x", "at": 12, "keep": "above"}`, just `"x"`, or `true`.
pub(crate) fn cut(args: &Value) -> Result<Option<Cut>, String> {
    let (axis, map) = match &args["cut"] {
        Value::Null | Value::Bool(false) => return Ok(None),
        Value::Bool(true) => ("y", None),
        Value::String(s) => (s.as_str(), None),
        v => {
            let map = keys(v, "cut", &["axis", "at", "keep"])?;
            (
                map.get("axis").and_then(Value::as_str).unwrap_or("y"),
                Some(map),
            )
        }
    };
    let axis = match axis.to_ascii_lowercase().as_str() {
        "x" => 0,
        "y" => 1,
        "z" => 2,
        _ => return Err("a cut's `axis` is x, y or z".into()),
    };
    let at = match map.and_then(|m| m.get("at")) {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            v.as_f64()
                .filter(|n| n.is_finite())
                .ok_or("a cut's `at` is a number of mm")? as f32,
        ),
    };
    // By default the half toward the first view goes, so the cut face shows.
    let above = match map.and_then(|m| m.get("keep")).and_then(Value::as_str) {
        Some("above") => true,
        Some("below") => false,
        Some(_) => return Err("a cut's `keep` is \"above\" or \"below\"".into()),
        None => axis == 1,
    };
    Ok(Some(Cut { axis, at, above }))
}
