//! Packs the libraries boards can use (`board::LIBS`): a megabyte of text in
//! every program and app, for the few that ever open one.

use std::io::Write as _;
use std::path::{Path, PathBuf};

fn pack(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for file in std::fs::read_dir(from)? {
        let file = file?;
        let (from, name) = (file.path(), file.file_name());
        if from.is_dir() {
            pack(&from, &to.join(name))?;
        } else if from.extension().is_some_and(|e| e == "js") {
            let out = std::fs::File::create(to.join(name))?;
            let mut out = flate2::write::DeflateEncoder::new(out, flate2::Compression::best());
            out.write_all(&std::fs::read(&from)?)?;
            out.finish()?;
        }
    }
    Ok(())
}

fn main() {
    let dir = |name| PathBuf::from(std::env::var_os(name).expect(name));
    let libs = dir("CARGO_MANIFEST_DIR").join("../../assets/board-lib");
    println!("cargo:rerun-if-changed={}", libs.display());
    pack(&libs, &dir("OUT_DIR").join("board-lib")).expect("pack the boards' libraries");
}
