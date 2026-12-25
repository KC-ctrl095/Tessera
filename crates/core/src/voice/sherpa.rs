//! sherpa-onnx v1.12.34's C ABI, for the final hearing of a phrase with
//! NVIDIA's Parakeet TDT 110M. Loaded only in the low-priority final-hearing
//! subprocess, which keeps the model open between phrases.
//!
//! Wire format (the parent is [`super::refine`]): one byte `1` once the model
//! is open; then per phrase the parent writes a little-endian `u32` byte count
//! and that much 16 kHz 16-bit mono PCM, and the worker answers with a `u32`
//! byte count and the UTF-8 text.
use libloading::Library;
use std::{
    ffi::{CString, c_char, c_void},
    io::{self, Read, Write},
    path::Path,
};

/// The longest phrase the parent sends: two minutes.
pub(super) const PHRASE_BYTES: usize = 32_000 * 120;
/// The longest text the worker returns.
pub(super) const TEXT_BYTES: usize = 16 * 1024;

/// `SherpaOnnxOfflineRecognizerConfig` of v1.12.34 is 568 bytes of pointers,
/// `int32_t` and `float` only, so its layout is the same on every 64-bit
/// target. Only these fields are set; zero means "not used" for the rest.
/// Measured with `offsetof` against that release's `c-api.h`.
const CONFIG_BYTES: usize = 568;
const SAMPLE_RATE: usize = 0;
const FEATURE_DIM: usize = 4;
const ENCODER: usize = 8;
const DECODER: usize = 16;
const JOINER: usize = 24;
const TOKENS: usize = 104;
const NUM_THREADS: usize = 112;
const PROVIDER: usize = 120;
const MODEL_TYPE: usize = 128;
const DECODING_METHOD: usize = 488;

#[repr(C, align(8))]
struct Config([u8; CONFIG_BYTES]);

impl Config {
    fn ptr(&mut self, at: usize, value: &CString) {
        let p: *const c_char = value.as_ptr();
        self.0[at..at + 8].copy_from_slice(&(p as usize as u64).to_ne_bytes());
    }
    fn int(&mut self, at: usize, value: i32) {
        self.0[at..at + 4].copy_from_slice(&value.to_ne_bytes());
    }
}

fn bad() -> io::Error {
    io::Error::other("Final speech worker failed.")
}

/// Files of the pinned model, inside `model`.
pub(super) const MODEL_FILES: [&str; 4] = [
    "encoder.int8.onnx",
    "decoder.int8.onnx",
    "joiner.int8.onnx",
    "tokens.txt",
];

pub(super) fn run(library: &Path, model: &Path, threads: i32) -> io::Result<()> {
    // From inside the folder, as Vosk: names in the system's own letters.
    std::env::set_current_dir(model)?;
    let text = |s: &str| CString::new(s).map_err(|_| bad());
    let [encoder, decoder, joiner, tokens] = [
        text(MODEL_FILES[0])?,
        text(MODEL_FILES[1])?,
        text(MODEL_FILES[2])?,
        text(MODEL_FILES[3])?,
    ];
    let cpu = text("cpu")?;
    let kind = text("nemo_transducer")?;
    let greedy = text("greedy_search")?;
    let mut config = Config([0; CONFIG_BYTES]);
    config.int(SAMPLE_RATE, 16_000);
    config.int(FEATURE_DIM, 80);
    config.ptr(ENCODER, &encoder);
    config.ptr(DECODER, &decoder);
    config.ptr(JOINER, &joiner);
    config.ptr(TOKENS, &tokens);
    config.int(NUM_THREADS, threads.clamp(1, 8));
    config.ptr(PROVIDER, &cpu);
    config.ptr(MODEL_TYPE, &kind);
    config.ptr(DECODING_METHOD, &greedy);
    type Ptr = *const c_void;
    // SAFETY: the parent passes paths inside the pinned official release
    // (v1.12.34, checked by size and SHA-256). Symbol types match its
    // c-api.h; the config buffer matches its layout (see CONFIG_BYTES) and
    // outlives the call, as do the strings it points to. Every handle is
    // used and freed on this thread before the library is unloaded.
    unsafe {
        #[cfg(windows)]
        let lib: Library = {
            use libloading::os::windows::{
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
            };
            // Load onnxruntime only from beside it, or Windows' own DLLs.
            libloading::os::windows::Library::load_with_flags(
                library,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
            .map_err(|_| bad())?
            .into()
        };
        #[cfg(not(windows))]
        let lib = Library::new(library).map_err(|_| bad())?;
        macro_rules! bind {
            ($name:ident, $symbol:literal, $ty:ty) => {
                let $name = lib
                    .get::<$ty>(concat!($symbol, "\0").as_bytes())
                    .map_err(|_| bad())?;
            };
        }
        bind!(
            create,
            "SherpaOnnxCreateOfflineRecognizer",
            unsafe extern "C" fn(*const Config) -> Ptr
        );
        bind!(
            destroy,
            "SherpaOnnxDestroyOfflineRecognizer",
            unsafe extern "C" fn(Ptr)
        );
        bind!(
            stream_new,
            "SherpaOnnxCreateOfflineStream",
            unsafe extern "C" fn(Ptr) -> Ptr
        );
        bind!(
            stream_free,
            "SherpaOnnxDestroyOfflineStream",
            unsafe extern "C" fn(Ptr)
        );
        bind!(
            accept,
            "SherpaOnnxAcceptWaveformOffline",
            unsafe extern "C" fn(Ptr, i32, *const f32, i32)
        );
        bind!(
            decode,
            "SherpaOnnxDecodeOfflineStream",
            unsafe extern "C" fn(Ptr, Ptr)
        );
        bind!(
            result,
            "SherpaOnnxGetOfflineStreamResult",
            unsafe extern "C" fn(Ptr) -> Ptr
        );
        bind!(
            result_free,
            "SherpaOnnxDestroyOfflineRecognizerResult",
            unsafe extern "C" fn(Ptr)
        );
        let recognizer = create(&config);
        if recognizer.is_null() {
            return Err(bad());
        }
        let outcome = phrases(io::stdin().lock(), io::stdout().lock(), |samples| {
            let stream = stream_new(recognizer);
            if stream.is_null() {
                return Err(bad());
            }
            accept(stream, 16_000, samples.as_ptr(), samples.len() as i32);
            decode(recognizer, stream);
            let r = result(stream);
            let text = if r.is_null() {
                Err(bad())
            } else {
                // The result's first field is `const char *text`, owned by
                // the result until it is freed.
                let text = *(r as *const *const c_char);
                let out = if text.is_null() {
                    String::new()
                } else {
                    String::from_utf8_lossy(std::ffi::CStr::from_ptr(text).to_bytes()).into_owned()
                };
                result_free(r);
                Ok(out)
            };
            stream_free(stream);
            text
        });
        destroy(recognizer);
        outcome
    }
}

/// The wire loop, apart from the engine so it can be tested.
fn phrases(
    mut input: impl Read,
    mut output: impl Write,
    mut hear: impl FnMut(&[f32]) -> io::Result<String>,
) -> io::Result<()> {
    output.write_all(&[1])?;
    output.flush()?;
    loop {
        let mut size = [0; 4];
        match input.read_exact(&mut size) {
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            other => other?,
        }
        let len = u32::from_le_bytes(size) as usize;
        if len > PHRASE_BYTES || !len.is_multiple_of(2) {
            return Err(bad());
        }
        let mut pcm = vec![0u8; len];
        input.read_exact(&mut pcm)?;
        let samples: Vec<f32> = pcm
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| f32::from(i16::from_le_bytes(*b)) / 32_768.0)
            .collect();
        let text = hear(&samples)?;
        let mut text = text.trim().as_bytes();
        if text.len() > TEXT_BYTES {
            text = &text[..TEXT_BYTES];
        }
        output.write_all(&(text.len() as u32).to_le_bytes())?;
        output.write_all(text)?;
        output.flush()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wire_loop_answers_each_phrase_and_refuses_odd_sizes() {
        let mut input = Vec::new();
        for samples in [&[0i16, 16_384][..], &[-32_768]] {
            input.extend_from_slice(&((samples.len() * 2) as u32).to_le_bytes());
            for s in samples {
                input.extend_from_slice(&s.to_le_bytes());
            }
        }
        let mut output = Vec::new();
        let mut heard = Vec::new();
        phrases(input.as_slice(), &mut output, |s| {
            heard.push(s.to_vec());
            Ok(format!(" phrase {} ", heard.len()))
        })
        .unwrap();
        assert_eq!(heard, vec![vec![0.0, 0.5], vec![-1.0]]);
        let mut expected = vec![1u8];
        for text in ["phrase 1", "phrase 2"] {
            expected.extend_from_slice(&(text.len() as u32).to_le_bytes());
            expected.extend_from_slice(text.as_bytes());
        }
        assert_eq!(output, expected);
        // An odd byte count is not 16-bit audio: the worker stops.
        let odd = [3u8, 0, 0, 0, 1, 2, 3];
        assert!(phrases(odd.as_slice(), Vec::new(), |_| Ok(String::new())).is_err());
    }
}
