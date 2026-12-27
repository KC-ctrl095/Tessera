//! The page: static markup (so its height is right from the first paint and its
//! text can be read without running it), the mesh as compact data, and the
//! script that draws it.

use std::fmt::Write as _;
use std::io::Write as _;

use base64::Engine as _;
use serde_json::{Value, json};

use crate::mesh::{Rgb, Vec3};
use crate::options::{Cut, State};
use crate::{Page, Part, quoted};

/// What the page should stay under, so a chat loads it quickly on a phone.
const PAGE_BUDGET: usize = 3_600_000;
/// More things than this and the legend moves behind a button.
const LEGEND: usize = 8;

const CSS: &str = include_str!("page.css");
const SCRIPT: &str = include_str!("page.js");

pub(crate) fn page(
    parts: &mut [Part],
    states: &[State],
    cut: Option<Cut>,
    triangles: usize,
    mut notes: Vec<String>,
) -> Page {
    let mut data: Vec<Value> = parts.iter().map(encode).collect();
    // A dense, irregular surface packs badly: thin it further until it fits.
    for _ in 0..8 {
        let size: usize = data.iter().map(weight).sum();
        let shown: usize = parts.iter().map(|p| p.object.tri.len()).sum();
        if size <= PAGE_BUDGET || shown <= 4_000 {
            break;
        }
        let target = (shown as f64 * PAGE_BUDGET as f64 / size as f64 * 0.9) as usize;
        crate::thin(parts, target);
        // Many triangles over a few corners can't be thinned: more tries only cost time.
        if parts.iter().map(|p| p.object.tri.len()).sum::<usize>() == shown {
            break;
        }
        data = parts.iter().map(encode).collect();
    }
    let shown: usize = parts.iter().map(|p| p.object.tri.len()).sum();

    let (min, max) = extent(parts, &states[0]);
    let size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    let dims = format!(
        "{} × {} × {} mm",
        length(size[0]),
        length(size[1]),
        length(size[2])
    );

    let mut summary = format!(
        "{}, {} triangles, {dims}",
        count(parts.len(), "part"),
        thousands(triangles)
    );
    if parts.len() > 1 {
        summary.push_str(&names(parts));
    }
    if states.len() > 1 {
        let _ = write!(summary, "; {}", count(states.len() - 1, "step"));
    }
    if shown < triangles * 9 / 10 {
        notes.push(format!(
            "drawn with {} triangles to stay smooth on a phone",
            thousands(shown)
        ));
    }
    for p in parts.iter().filter(|p| p.open > 0).take(4) {
        notes.push(format!(
            "{} isn't a closed solid ({})",
            quoted(&p.name),
            count(p.open, "open edge")
        ));
    }
    for note in &notes {
        let _ = write!(summary, "; {note}");
    }

    let spoken = format!(
        "3D model, {}, {dims}. Arrow keys turn it, plus and minus zoom, 0 resets.",
        count(parts.len(), "part")
    );
    let header = json!({
        "parts": data,
        "states": states.iter().map(|s| json!({
            "o": s.moved,
            "r": s.turned,
            "h": s.hidden,
            "c": s.color.iter().map(|&c| hex(c)).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
        "cut": cut.map(|c| json!({"axis": c.axis, "at": c.at, "above": c.above})),
    });

    let mut html = format!("<style>{CSS}</style><div id=\"m3d\">");
    let _ = write!(
        html,
        "<div class=\"m-stage\"><canvas tabindex=\"0\" role=\"img\" aria-label=\"{}\"></canvas>\
         <div class=\"m-size\">{dims}</div><p class=\"m-fail\" role=\"status\" hidden></p>\
         <button type=\"button\" class=\"m-reset\" hidden>Reset</button><div class=\"m-tools\">",
        escape(&spoken)
    );
    let things = things(parts);
    if things.len() > LEGEND {
        let _ = write!(
            html,
            "<button type=\"button\" class=\"m-parts\" aria-expanded=\"false\">{} parts</button>",
            things.len()
        );
    }
    html.push_str(
        "<button type=\"button\" class=\"m-cut\" aria-pressed=\"false\">Cut</button></div>",
    );
    html.push_str(
        "<div class=\"m-axes\" role=\"group\" aria-label=\"Cut across\" hidden>\
         <button type=\"button\">X</button><button type=\"button\">Y</button><button type=\"button\">Z</button></div>\
         <div class=\"m-cutbar\" hidden><input type=\"range\" min=\"0\" max=\"1000\" aria-label=\"Where to cut\">\
         <output></output><button type=\"button\" class=\"m-flip\">Flip</button></div>",
    );
    let mut legend = String::new();
    if things.len() > 1 {
        let _ = write!(
            legend,
            "<div class=\"m-legend{}\"{}>",
            if things.len() > LEGEND { " m-many" } else { "" },
            if things.len() > LEGEND { " hidden" } else { "" }
        );
        for (label, members) in &things {
            let first = members[0];
            let (head, tail) = halves(label);
            let many = if members.len() > 1 {
                format!(" <small>×{}</small>", members.len())
            } else {
                String::new()
            };
            let list: Vec<String> = members.iter().map(usize::to_string).collect();
            let _ = write!(
                legend,
                "<button type=\"button\" aria-pressed=\"{}\" data-parts=\"{}\"><i style=\"--c:{}\"></i><span class=\"m-name\" dir=\"auto\"><span>{}</span><span>{}</span></span>{many}</button>",
                !members.iter().all(|&i| states[0].hidden[i]),
                list.join(","),
                hex(states[0].color[first]),
                escape(head),
                escape(tail),
            );
        }
        legend.push_str("</div>");
    }
    // A long list of parts lies over the model instead of growing the page.
    if things.len() > LEGEND {
        html.push_str(&legend);
    }
    html.push_str("</div>");
    if states.len() > 1 {
        let _ = write!(
            html,
            "<div class=\"m-steps\">\
             <button type=\"button\" class=\"m-back\" aria-label=\"Previous step\" disabled>{BACK}</button>\
             <button type=\"button\" class=\"m-play\" aria-label=\"Play the steps\">{PLAY}{PAUSE}</button>\
             <button type=\"button\" class=\"m-next\" aria-label=\"Next step\">{NEXT}</button>\
             <span class=\"m-count\" hidden></span><div class=\"m-texts\" aria-live=\"polite\">\
             <p class=\"m-start\" aria-current=\"step\">{}</p>",
            count(states.len() - 1, "step")
        );
        for (i, s) in states.iter().enumerate().skip(1) {
            let text = if s.text.is_empty() {
                format!("Step {i}")
            } else {
                s.text.clone()
            };
            let _ = write!(html, "<p>{}</p>", escape(&text));
        }
        html.push_str("</div></div>");
    }
    if things.len() <= LEGEND {
        html.push_str(&legend);
    }
    html.push_str("</div>");
    // `<` can't appear in the data, so nothing in it can close its element.
    let _ = write!(
        html,
        "<script type=\"application/json\" id=\"m3d-data\">{}</script>",
        header.to_string().replace('<', "\\u003c")
    );
    let _ = write!(html, "<script type=\"module\">{SCRIPT}</script>");
    // If the script never starts (the libraries didn't load), say so.
    html.push_str(
        "<script>addEventListener('load',()=>setTimeout(()=>{if(!window.m3dStarted){\
         const p=document.querySelector('.m-fail');p.textContent='The 3D view didn\\u2019t start here.';\
         p.hidden=false}},1500))</script>",
    );
    Page { html, summary }
}

const BACK: &str =
    "<svg viewBox=\"0 0 16 16\" aria-hidden=\"true\"><path d=\"M10 3 5 8l5 5\"/></svg>";
const NEXT: &str =
    "<svg viewBox=\"0 0 16 16\" aria-hidden=\"true\"><path d=\"m6 3 5 5-5 5\"/></svg>";
const PLAY: &str = "<svg viewBox=\"0 0 16 16\" aria-hidden=\"true\" class=\"m-i-play\"><path d=\"M5 3.5v9l7.5-4.5z\"/></svg>";
const PAUSE: &str = "<svg viewBox=\"0 0 16 16\" aria-hidden=\"true\" class=\"m-i-pause\"><path d=\"M5.5 3.5v9M10.5 3.5v9\"/></svg>";

/// A name with its last letters apart: where a list has no room for all of it the page leaves out
/// the middle, so what tells `spacer … 1` from `spacer … 2` stays.
fn halves(name: &str) -> (&str, &str) {
    name.split_at(name.char_indices().rev().nth(10).map_or(0, |(i, _)| i))
}

/// Legend entries: each label once, with the parts that carry it.
fn things(parts: &[Part]) -> Vec<(&str, Vec<usize>)> {
    let mut out: Vec<(&str, Vec<usize>)> = Vec::new();
    for (i, p) in parts.iter().enumerate() {
        match out.iter_mut().find(|(l, _)| *l == p.label) {
            Some((_, members)) => members.push(i),
            None => out.push((&p.label, vec![i])),
        }
    }
    out
}

/// The part names an agent can use, `screw ×3` for copies. What a file says
/// itself stands apart and in quotation marks: anyone may have written it.
fn names(parts: &[Part]) -> String {
    let things = things(parts);
    let mut out = String::new();
    for (inside, title) in [(false, "parts"), (true, "names in the file")] {
        let list: Vec<String> = things
            .iter()
            .take(12)
            .filter(|(_, members)| parts[members[0]].inside == inside)
            .map(|(label, members)| {
                let label = if inside {
                    quoted(label)
                } else {
                    label.to_string()
                };
                if members.len() > 1 {
                    format!("{label} ×{}", members.len())
                } else {
                    label
                }
            })
            .collect();
        if !list.is_empty() {
            let _ = write!(out, "; {title}: {}", list.join(", "));
        }
    }
    if things.len() > 12 {
        let _ = write!(out, ", {} more", things.len() - 12);
    }
    out
}

/// The box around what is shown at a step, with its moves and turns.
pub(crate) fn extent(parts: &[Part], state: &State) -> (Vec3, Vec3) {
    let mut corners = Vec::new();
    let any_shown = state.hidden.iter().any(|h| !h);
    for (i, p) in parts.iter().enumerate() {
        if any_shown && state.hidden[i] {
            continue;
        }
        let (min, max) = p.object.bounds();
        let middle = [0, 1, 2].map(|k| (min[k] + max[k]) / 2.0);
        let turn = state.turned[i];
        let at = |p: Vec3| {
            let mut v = [p[0] - middle[0], p[1] - middle[1], p[2] - middle[2]];
            // About x, then y, then z.
            for (axis, angle) in turn.iter().enumerate() {
                let (s, c) = angle.to_radians().sin_cos();
                let (a, b) = ((axis + 1) % 3, (axis + 2) % 3);
                (v[a], v[b]) = (c * v[a] - s * v[b], s * v[a] + c * v[b]);
            }
            [0, 1, 2].map(|k| v[k] + middle[k] + state.moved[i][k])
        };
        if turn == [0.0; 3] {
            corners.push(at(min));
            corners.push(at(max));
        } else {
            corners.extend(p.object.pos.iter().map(|&p| at(p)));
        }
    }
    crate::mesh::bounds(&corners)
}

/// One part's mesh: 16-bit positions over its box and indices, each as
/// differences from the one before, deflated.
fn encode(part: &Part) -> Value {
    let object = &part.object;
    let (min, max) = object.bounds();
    let mut positions = Vec::with_capacity(object.pos.len() * 6);
    for k in 0..3 {
        let span = f64::from(max[k] - min[k]);
        let mut last = 0u16;
        for p in &object.pos {
            let q = if span > 0.0 {
                (f64::from(p[k] - min[k]) / span * 65535.0).round() as u16
            } else {
                0
            };
            positions.extend_from_slice(&q.wrapping_sub(last).to_le_bytes());
            last = q;
        }
    }
    let mut indices = Vec::with_capacity(object.tri.len() * 4);
    let mut last = 0i64;
    for &i in object.tri.iter().flatten() {
        let d = i64::from(i) - last;
        last = i64::from(i);
        // Small either way round, then 7 bits a byte.
        let mut n = ((d << 1) ^ (d >> 63)) as u64;
        while n >= 0x80 {
            indices.push(n as u8 | 0x80);
            n >>= 7;
        }
        indices.push(n as u8);
    }
    let mut out = json!({
        "min": min,
        "max": max,
        "cap": part.cap,
        "v": object.pos.len(),
        "t": object.tri.len(),
        "p": pack(&positions),
        "i": pack(&indices),
    });
    if !object.paint.is_empty() {
        out["pal"] = json!(object.palette.iter().map(|&c| hex(c)).collect::<Vec<_>>());
        out["paint"] = json!(pack(&object.paint));
    }
    out
}

fn weight(part: &Value) -> usize {
    ["p", "i", "paint"]
        .iter()
        .filter_map(|k| part[k].as_str())
        .map(str::len)
        .sum()
}

fn pack(bytes: &[u8]) -> String {
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::new(6));
    // Writing into memory can't fail.
    let _ = z.write_all(bytes);
    base64::engine::general_purpose::STANDARD.encode(z.finish().unwrap_or_default())
}

pub(crate) fn hex(c: Rgb) -> String {
    format!("#{:02x}{:02x}{:02x}", c[0], c[1], c[2])
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Millimetres with one decimal, without a needless `.0`.
fn length(v: f32) -> String {
    let t = format!("{v:.1}");
    t.strip_suffix(".0")
        .map_or_else(|| t.clone(), str::to_string)
}

pub(crate) fn thousands(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

fn count(n: usize, what: &str) -> String {
    format!("{} {what}{}", thousands(n), if n == 1 { "" } else { "s" })
}
