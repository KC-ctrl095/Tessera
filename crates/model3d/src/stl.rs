//! STL, binary and text. It has no units (mm, as slicers read it) and no
//! objects, except that a text file may hold several `solid` blocks.

use crate::mesh::{Budget, Object, coord, parse_coord};
use crate::{MAX_LABEL, lines, short};

pub(crate) fn read(bytes: &[u8], budget: &mut Budget) -> Result<Vec<Object>, String> {
    // Many binary files start with "solid" too, so the length decides first.
    let count = bytes
        .get(80..84)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize);
    let exact = count.is_some_and(|n| {
        n.checked_mul(50)
            .is_some_and(|len| len.checked_add(84) == Some(bytes.len()))
    });
    if !exact && is_text(bytes) {
        return text(bytes, budget);
    }
    let Some(count) = count else {
        return Err("is too short to be an STL file".into());
    };
    if (bytes.len() - 84) / 50 < count {
        return Err("is cut short: it holds fewer triangles than it announces".into());
    }
    budget.triangles(count)?;
    budget.points(count * 3)?;
    let mut object = Object::default();
    object.pos.reserve(count * 3);
    object.tri.reserve(count);
    for record in bytes[84..].as_chunks::<50>().0.iter().take(count) {
        let first = object.pos.len() as u32;
        // The stored normal (the first 12 bytes) is not used: the corners' order says it.
        for corner in record[12..48].as_chunks::<12>().0 {
            let mut p = [0.0; 3];
            for (v, bytes) in p.iter_mut().zip(corner.as_chunks::<4>().0) {
                *v = coord(f64::from(f32::from_le_bytes(*bytes)))?;
            }
            object.pos.push(p);
        }
        object.tri.push([first, first + 1, first + 2]);
    }
    Ok(vec![object])
}

fn is_text(bytes: &[u8]) -> bool {
    let start = bytes.trim_ascii_start();
    if !start.starts_with(b"solid") {
        return false;
    }
    let head = &bytes[..bytes.len().min(2048)];
    let has = |word: &[u8]| head.windows(word.len()).any(|w| w == word);
    !head.contains(&0) && (has(b"facet") || has(b"endsolid"))
}

fn text(bytes: &[u8], budget: &mut Budget) -> Result<Vec<Object>, String> {
    let mut objects = Vec::new();
    let mut object = Object::default();
    let mut corners = 0;
    let mut open = false;
    for line in lines(bytes) {
        let line = &*line?;
        let mut words = line.split_ascii_whitespace();
        match words.next() {
            Some("solid") => {
                object.name = short(&words.collect::<Vec<_>>().join(" "), MAX_LABEL);
                open = true;
            }
            Some("vertex") => {
                let mut p = [0.0; 3];
                for v in &mut p {
                    *v = parse_coord(
                        words
                            .next()
                            .ok_or("has a corner with less than 3 numbers")?,
                    )?;
                }
                budget.points(1)?;
                object.pos.push(p);
                corners += 1;
            }
            Some("endfacet") => {
                if corners != 3 {
                    return Err("has a face that isn't a triangle".into());
                }
                corners = 0;
                budget.triangles(1)?;
                let n = object.pos.len() as u32;
                object.tri.push([n - 3, n - 2, n - 1]);
            }
            Some("endsolid") => {
                open = false;
                if !object.tri.is_empty() {
                    budget.instance()?;
                    objects.push(std::mem::take(&mut object));
                }
            }
            _ => {}
        }
    }
    if open || corners != 0 {
        return Err("is cut short: a solid is not finished".into());
    }
    Ok(objects)
}
