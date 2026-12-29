//! Pictures for the tests that send one (a file of its own: the server's tests share `common`, but not the crate that
//! packs them).

/// A PNG of `side` by `side` dots in these colours. Its grain keeps it big,
/// however it is packed.
pub fn grainy_png(side: u32, colour: impl Fn(u32, u32) -> [u8; 3]) -> Vec<u8> {
    let mut grain = 1u32;
    let mut dots = Vec::new();
    for at in 0..side * side {
        for light in colour(at % side, at / side) {
            grain = grain.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            dots.push(light.saturating_add((grain >> 28) as u8));
        }
    }
    let mut file = Vec::new();
    let mut encoder = png::Encoder::new(&mut file, side, side);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(&dots).unwrap();
    writer.finish().unwrap();
    file
}
