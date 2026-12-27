fn main() {
    // The list of addresses to put right when the library loads (31,000 of them) takes a tenth of the
    // room packed. Android reads it that way since version 6.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        println!("cargo:rustc-link-arg-cdylib=-Wl,--pack-dyn-relocs=android");
    }
    tauri_build::build()
}
