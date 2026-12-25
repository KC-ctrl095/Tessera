//! What Windows has to know about tessera.exe before it starts it.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        // Its first thread gets 1 MB of stack there, 8 on Linux and macOS. The
        // server runs on it, and built for development it needs more than one.
        println!("cargo:rustc-link-arg-bins=/STACK:8388608");
        // It says that it needs no administrator (that is what a manifest says
        // by itself). Of a program that says nothing Windows on ARM judges by
        // the name, and an update runs from a copy called tessera-update.exe.
        println!("cargo:rustc-link-arg-bins=/MANIFEST:EMBED");
    }
}
