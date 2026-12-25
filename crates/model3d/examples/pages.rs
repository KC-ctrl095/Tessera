//! Writes sample pages, wrapped as a chat frames them, for the browser test
//! and for screenshots:
//!
//! ```text
//! cargo run -p tessera-model3d --example pages -- OUT_DIR [model files…]
//! ```

#[path = "../tests/shapes/mod.rs"]
mod shapes;

use std::path::Path;

use serde_json::{Value, json};
use tessera_model3d::{Source, page};
use tessera_proto::board::{Look, document_with};

/// The app's own colours, as its frame passes them.
const DARK: &str = "inline=1&theme=dark&bg=161616&fg=ededed&muted=b4b4b4&faint=a0a0a0&accent=8aaff5&surface=0b0b0b&border=ffffff21";
const LIGHT: &str = "inline=1&theme=light&bg=ffffff&fg=171717&muted=505050&faint=575757&accent=2f63c4&surface=f4f4f4&border=00000026";

fn source(name: &str, triangles: &[shapes::Triangle]) -> Source {
    Source {
        name: name.into(),
        bytes: shapes::stl(triangles),
    }
}

fn write(out: &Path, name: &str, models: &[Source], options: Value) -> Result<(), String> {
    let made = page(models, &options)?;
    println!("{name}: {} bytes. {}", made.html.len(), made.summary);
    for (theme, query) in [("dark", DARK), ("light", LIGHT)] {
        // The test server puts its own address where this stands.
        let doc = document_with(
            &made.html,
            &Look::from_query(query),
            Some("http://127.0.0.1:1"),
        );
        std::fs::write(out.join(format!("{name}-{theme}.html")), doc).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn main() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let out = std::path::PathBuf::from(args.next().ok_or("name an output folder")?);
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let files: Vec<String> = args.collect();
    if !files.is_empty() {
        let models = files
            .iter()
            .map(|f| {
                Ok(Source {
                    name: Path::new(f)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    bytes: std::fs::read(f).map_err(|e| format!("{f}: {e}"))?,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        return write(&out, "given", &models, json!({}));
    }

    let lidded = [
        source("box.stl", &shapes::tray(80.0, 50.0, 28.0, 2.5)),
        source("lid.stl", &shapes::lid(80.0, 50.0, 28.0, 2.5)),
        source("screw.stl", &shapes::screw(10.0, 10.0, 18.4)),
        source("screw.stl", &shapes::screw(70.0, 10.0, 18.4)),
        source("screw.stl", &shapes::screw(40.0, 40.0, 18.4)),
    ];
    write(
        &out,
        "box",
        &lidded,
        json!({"steps": [
            {"text": "Unscrew the three screws", "move": {"screw": [0, 0, 24]}, "turn": {"screw": [0, 0, 540]}},
            {"text": "Lift the lid straight up", "move": {"lid": [0, 0, 20], "screw": [0, 0, 20]}},
            {"text": "Set the lid and screws aside", "move": {"lid": [96, 0, -48], "screw": [96, 0, -48]}},
        ]}),
    )?;
    write(
        &out,
        "knot",
        &[source("knot.stl", &shapes::knot(1500, 100))],
        json!({}),
    )?;
    write(
        &out,
        "bracket",
        &[source("bracket.stl", &shapes::bracket())],
        json!({}),
    )?;
    write(
        &out,
        "cut",
        &lidded,
        json!({"cut": {"axis": "y", "at": 10}}),
    )?;
    let mast = [(0.0, 0.0), (9.0, 0.0), (4.0, 300.0), (0.0, 300.0)];
    write(
        &out,
        "mast",
        &[source("mast.stl", &shapes::lathe(&mast, 48, 0.0, 0.0))],
        json!({}),
    )?;
    let many: Vec<Source> = (0..12)
        .map(|i| {
            let (x, y) = ((i % 4) as f32 * 16.0, (i / 4) as f32 * 16.0);
            source(
                &format!("spacer with a rather long name number {}.stl", i + 1),
                &shapes::lathe(
                    &[
                        (3.0, 0.0),
                        (6.0, 0.0),
                        (6.0, 4.0 + i as f32),
                        (3.0, 4.0 + i as f32),
                        (3.0, 0.0),
                    ],
                    40,
                    x,
                    y,
                ),
            )
        })
        .collect();
    write(&out, "many", &many, json!({}))?;
    Ok(())
}
