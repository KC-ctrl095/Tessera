//! Vosk's v0.3.45 C ABI. Loaded only in the low-priority voice subprocess.
use super::live::{CHUNK_BYTES, OUTPUT, Words};
use libloading::Library;
use std::{
    ffi::{c_char, c_void},
    io::{self, Read, Write},
    path::Path,
};

type Ptr = *mut c_void;

#[derive(serde::Deserialize)]
struct Text {
    #[serde(default)]
    text: String,
    #[serde(default)]
    partial: String,
}

fn bad() -> io::Error {
    io::Error::other("Live speech worker failed.")
}

// Keep the native handles and library together until the worker exits. The
// caller kills the whole job on cancellation, a deadline, or lost pipes.
pub(super) fn run(library: &Path, model: &Path) -> io::Result<()> {
    // Vosk takes the model's folder as a C string, on Windows in the system's
    // own 8-bit letters, and adds `/am/final.mdl` to it. From inside the
    // folder there is no name that has to survive that.
    std::env::set_current_dir(model)?;
    // SAFETY: the parent passes paths inside the pinned official release.
    // Symbol types match vosk_api.h for that release. All handle use and
    // result copies happen on this thread, before unloading the library.
    unsafe {
        #[cfg(windows)]
        let lib: Library = {
            use libloading::os::windows::{
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
            };
            // Load dependent DLLs only beside Vosk or from Windows.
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
            ($name:ident, $ty:ty) => {
                let $name = lib
                    .get::<$ty>(concat!("vosk_", stringify!($name), "\0").as_bytes())
                    .map_err(|_| bad())?;
            };
        }
        bind!(set_log_level, unsafe extern "C" fn(i32));
        bind!(model_new, unsafe extern "C" fn(*const c_char) -> Ptr);
        bind!(model_free, unsafe extern "C" fn(Ptr));
        bind!(recognizer_new, unsafe extern "C" fn(Ptr, f32) -> Ptr);
        bind!(recognizer_free, unsafe extern "C" fn(Ptr));
        bind!(
            recognizer_accept_waveform_s,
            unsafe extern "C" fn(Ptr, *const i16, i32) -> i32
        );
        bind!(
            recognizer_partial_result,
            unsafe extern "C" fn(Ptr) -> *const c_char
        );
        bind!(
            recognizer_result,
            unsafe extern "C" fn(Ptr) -> *const c_char
        );
        bind!(
            recognizer_final_result,
            unsafe extern "C" fn(Ptr) -> *const c_char
        );
        set_log_level(-1);
        let model = model_new(c".".as_ptr());
        if model.is_null() {
            return Err(bad());
        }
        let mut input = io::stdin().lock();
        let mut output = io::stdout().lock();
        let result = loop {
            let recognizer = recognizer_new(model, 16_000.0);
            if recognizer.is_null() {
                break Err(bad());
            }
            let result = frames(&mut input, &mut output, |audio| {
                let (ptr, endpoint) = if audio.is_empty() {
                    (recognizer_final_result(recognizer), false)
                } else {
                    match recognizer_accept_waveform_s(
                        recognizer,
                        audio.as_ptr(),
                        audio.len() as i32,
                    ) {
                        0 => (recognizer_partial_result(recognizer), false),
                        1 => (recognizer_result(recognizer), true),
                        _ => return Err(bad()),
                    }
                };
                if ptr.is_null() {
                    return Err(bad());
                }
                // Vosk owns this NUL-terminated string only until the next call.
                let json = std::ffi::CStr::from_ptr(ptr).to_bytes();
                if json.len() > OUTPUT {
                    return Err(bad());
                }
                let text = serde_json::from_slice::<Text>(json).map_err(|_| bad())?;
                Ok((text, endpoint))
            });
            recognizer_free(recognizer);
            match result {
                Err(e)
                    if e.kind() == io::ErrorKind::UnexpectedEof
                        || e.kind() == io::ErrorKind::BrokenPipe =>
                {
                    break Ok(());
                }
                Err(e) => break Err(e),
                Ok(()) => {}
            }
        };
        model_free(model);
        result
    }
}

fn append(text: &mut String, suffix: &str) {
    if !suffix.is_empty() {
        if !text.is_empty() {
            text.push(' ');
        }
        text.push_str(suffix);
    }
}

fn frames(
    mut input: impl Read,
    mut output: impl Write,
    mut recognize: impl FnMut(&[i16]) -> io::Result<(Text, bool)>,
) -> io::Result<()> {
    output.write_all(&[1])?;
    output.flush()?;
    let mut committed = String::new();
    let mut previous = Words::default();
    loop {
        let mut size = [0; 2];
        input.read_exact(&mut size)?;
        let len = u16::from_le_bytes(size) as usize;
        if len > CHUNK_BYTES || !len.is_multiple_of(2) {
            return Err(bad());
        }
        let mut pcm = [0u8; CHUNK_BYTES];
        input.read_exact(&mut pcm[..len])?;
        let end = len == 0;
        let mut samples = [0i16; CHUNK_BYTES / 2];
        for (sample, b) in samples.iter_mut().zip(pcm[..len].as_chunks::<2>().0) {
            *sample = i16::from_le_bytes(*b);
        }
        let (result, endpoint) = recognize(&samples[..len / 2])?;
        if endpoint || end {
            append(&mut committed, result.text.trim());
        }
        let mut words = Words {
            text: committed.clone(),
            stable: committed.encode_utf16().count() as u32,
            endpoint: endpoint && !result.text.trim().is_empty(),
        };
        append(&mut words.text, result.partial.trim());
        let payload = if end || words != previous {
            previous = words;
            serde_json::to_vec(&previous)?
        } else {
            Vec::new()
        };
        if payload.len() > OUTPUT {
            return Err(bad());
        }
        output.write_all(&(payload.len() as u16).to_le_bytes())?;
        output.write_all(&payload)?;
        output.flush()?;
        if end {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fake_decoder_commits_only_ended_words_and_preserves_pcm() {
        let mut output = Vec::new();
        // Three single-sample frames and one End frame.
        let input = [2, 0, 0, 128, 2, 0, 1, 0, 2, 0, 2, 0, 0, 0];
        let mut calls = 0;
        frames(input.as_slice(), &mut output, |pcm| {
            let (text, partial, endpoint) = match calls {
                0 => {
                    assert_eq!(pcm, &[i16::MIN]);
                    ("", "good", false)
                }
                1 => {
                    assert_eq!(pcm, &[1]);
                    ("good day", "", true)
                }
                2 => {
                    assert_eq!(pcm, &[2]);
                    ("", "how", false)
                }
                _ => {
                    assert!(pcm.is_empty());
                    ("how are you", "", false)
                }
            };
            calls += 1;
            Ok((
                Text {
                    text: text.into(),
                    partial: partial.into(),
                },
                endpoint,
            ))
        })
        .unwrap();
        assert_eq!(output[0], 1);
        let mut frames = &output[1..];
        for (text, stable, endpoint) in [
            ("good", 0, false),
            ("good day", 8, true),
            ("good day how", 8, false),
            ("good day how are you", 20, false),
        ] {
            let n = u16::from_le_bytes([frames[0], frames[1]]) as usize;
            let words: Words = serde_json::from_slice(&frames[2..2 + n]).unwrap();
            assert_eq!(
                (&*words.text, words.stable, words.endpoint),
                (text, stable, endpoint)
            );
            frames = &frames[2 + n..];
        }
        assert!(frames.is_empty());
    }
}
