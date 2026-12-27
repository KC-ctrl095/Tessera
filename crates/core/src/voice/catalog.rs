//! What the server's speech engines are made of: official releases, each
//! pinned to its size and SHA-256 (checked before anything is unpacked or
//! run). To move to a newer release, download it, compare its fingerprint
//! with the one the project publishes, and change the entry here.

/// One file to download.
#[derive(Debug, Clone, Copy)]
pub struct Download {
    pub url: &'static str,
    pub sha256: &'static str,
    pub size: u64,
}

/// A program in an archive: unpacked into `voice/<dir>`, then `bin` is
/// looked for anywhere inside it (releases differ in their layout).
#[derive(Debug, Clone, Copy)]
pub struct Program {
    pub dir: &'static str,
    pub bin: &'static str,
    pub archive: Download,
}

/// whisper.cpp (MIT), speech to text. Its CPU builds pick the best code for
/// the processor at start (SSE4.2 machines without AVX included).
pub fn whisper() -> Option<Program> {
    const DIR: &str = "whisper-b5454";
    let (bin, archive) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => (
            "whisper-cli",
            Download {
                url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-ubuntu-x64.tar.gz",
                sha256: "a72becf15d7917f990f6313867a52638b82b7f9ef237fb0c980dac56a135781c",
                size: 10_364_195,
            },
        ),
        ("linux", "aarch64") => (
            "whisper-cli",
            Download {
                url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-ubuntu-arm64.tar.gz",
                sha256: "6b95ebfc60447df48e70ef00a73bdc3f41679ed2d01ef465827206a2ff325149",
                size: 4_608_377,
            },
        ),
        ("windows", "x86_64") => (
            "whisper-cli.exe",
            Download {
                url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-x64.zip",
                sha256: "6ba69e3482d7826214f90a6a9c84ca07782aec1e1d0c6a7c30c994fd5d816ccb",
                size: 8_928_640,
            },
        ),
        ("windows", "aarch64") => (
            "whisper-cli.exe",
            Download {
                url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-win-cpu-arm64.zip",
                sha256: "28c37e7b598c3d9bbfef94f3bd67f2ee6f12b7c86f3da5edcf5e4308d615ff6d",
                size: 4_371_193,
            },
        ),
        // macOS: no ready-made program is published; a `whisper-cli` the user
        // installed (Homebrew's whisper-cpp) is used instead.
        _ => return None,
    };
    Some(Program {
        dir: DIR,
        bin,
        archive,
    })
}

/// Vosk (Apache-2.0), official native CPU builds. See the v0.3.45 release.
pub fn stream_runtime() -> Option<Program> {
    let (bin, filename, sha256, size) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => (
            "libvosk.so",
            "vosk-linux-x86_64-0.3.45.zip",
            "bbdc8ed85c43979f6443142889770ea95cbfbc56cffb5c5dcd73afa875c5fbb2",
            7_185_065,
        ),
        ("linux", "aarch64") => (
            "libvosk.so",
            "vosk-linux-aarch64-0.3.45.zip",
            "45e95d37755deb07568e79497d7feba8c03aee5a9e071df29961aa023fd94541",
            2_367_582,
        ),
        ("windows", "x86_64") => (
            "libvosk.dll",
            "vosk-win64-0.3.45.zip",
            "f1dcc9cca460630f81ea8f71794f69c80bed6556d2a4e6237b5785e1d2dff34b",
            14_882_445,
        ),
        _ => return None,
    };
    let url = match filename {
        "vosk-linux-x86_64-0.3.45.zip" => {
            "https://github.com/alphacep/vosk-api/releases/download/v0.3.45/vosk-linux-x86_64-0.3.45.zip"
        }
        "vosk-linux-aarch64-0.3.45.zip" => {
            "https://github.com/alphacep/vosk-api/releases/download/v0.3.45/vosk-linux-aarch64-0.3.45.zip"
        }
        _ => "https://github.com/alphacep/vosk-api/releases/download/v0.3.45/vosk-win64-0.3.45.zip",
    };
    Some(Program {
        dir: "vosk-0.3.45",
        bin,
        archive: Download { url, sha256, size },
    })
}

/// sherpa-onnx (Apache-2.0) with onnxruntime (MIT), the libraries only, for
/// the final hearing of an English phrase (`voice::sherpa`). Stay on v1.12.34
/// until `sherpa.rs`'s config layout is checked against a newer `c-api.h`.
pub fn final_runtime() -> Option<Program> {
    let (bin, name, sha256, size) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => (
            "libsherpa-onnx-c-api.so",
            "sherpa-onnx-v1.12.34-linux-x64-shared-no-tts-lib.tar.bz2",
            "ba3b5fff1b088cca74188a25c61a57005ceac03b0379132e9b868a780f53f106",
            8_491_210,
        ),
        ("linux", "aarch64") => (
            "libsherpa-onnx-c-api.so",
            "sherpa-onnx-v1.12.34-linux-aarch64-shared-cpu-lib.tar.bz2",
            "6bf987728aee2fcaca0f962cab328e2b14900f52a6e687aca050fb0d386b785c",
            11_730_145,
        ),
        ("windows", "x86_64") => (
            "sherpa-onnx-c-api.dll",
            "sherpa-onnx-v1.12.34-win-x64-shared-MT-Release-no-tts-lib.tar.bz2",
            "f0adb1f7bd4497369989317737418dd580507683b625c6a45e20cf9cfd31ea4e",
            6_728_972,
        ),
        _ => return None,
    };
    let url = match name {
        "sherpa-onnx-v1.12.34-linux-x64-shared-no-tts-lib.tar.bz2" => {
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.12.34/sherpa-onnx-v1.12.34-linux-x64-shared-no-tts-lib.tar.bz2"
        }
        "sherpa-onnx-v1.12.34-linux-aarch64-shared-cpu-lib.tar.bz2" => {
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.12.34/sherpa-onnx-v1.12.34-linux-aarch64-shared-cpu-lib.tar.bz2"
        }
        _ => {
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.12.34/sherpa-onnx-v1.12.34-win-x64-shared-MT-Release-no-tts-lib.tar.bz2"
        }
    };
    Some(Program {
        dir: "sherpa-onnx-1.12.34",
        bin,
        archive: Download { url, sha256, size },
    })
}

/// NVIDIA's Parakeet TDT 110M for English (CC-BY-4.0), int8, as sherpa-onnx
/// publishes it: on a server without AVX2 it hears a five second phrase in
/// about half a second, with a third to a half of the small Vosk model's
/// mistakes, punctuation and capitals included.
pub const FINAL_MODEL: Program = Program {
    dir: "parakeet-tdt-110m-en-int8",
    bin: "encoder.int8.onnx",
    archive: Download {
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2",
        sha256: "f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b",
        size: 108_035_095,
    },
};

pub const STREAM_MODEL_NAME: &str = "vosk-model-small-en-us-0.15";
pub const STREAM_MODELS: &str = "vosk-models-0.15";
pub const STREAM_MODEL: Program = Program {
    dir: STREAM_MODELS,
    bin: "final.mdl",
    archive: Download {
        url: "https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip",
        sha256: "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498",
        size: 41_205_931,
    },
};

#[derive(Debug, Clone, Copy)]
pub(super) struct StreamModel {
    pub name: &'static str,
    pub program: Program,
}

/// The common English model also handles British English. Vosk doesn't
/// publish a small British English model of its own.
pub(super) fn stream_model(language: &str) -> Option<StreamModel> {
    let primary = language.split('-').next()?.to_ascii_lowercase();
    let (name, program) = match primary.as_str() {
        "" if language.is_empty() => (STREAM_MODEL_NAME, STREAM_MODEL),
        "en" => (STREAM_MODEL_NAME, STREAM_MODEL),
        "nl" => (
            "vosk-model-small-nl-0.22",
            Program {
                dir: "vosk-models-nl-0.22",
                bin: "final.mdl",
                archive: Download {
                    url: "https://alphacephei.com/vosk/models/vosk-model-small-nl-0.22.zip",
                    sha256: "039811c3b829de64e4f123a9f684a53784005b212a346ac0b899dc7efce2ed0a",
                    size: 40_441_176,
                },
            },
        ),
        "de" => (
            "vosk-model-small-de-0.15",
            Program {
                dir: "vosk-models-de-0.15",
                bin: "final.mdl",
                archive: Download {
                    url: "https://alphacephei.com/vosk/models/vosk-model-small-de-0.15.zip",
                    sha256: "b7e53c90b1f0a38456f4cd62b366ecd58803cd97cd42b06438e2c131713d5e43",
                    size: 46_499_967,
                },
            },
        ),
        "fr" => (
            "vosk-model-small-fr-0.22",
            Program {
                dir: "vosk-models-fr-0.22",
                bin: "final.mdl",
                archive: Download {
                    url: "https://alphacephei.com/vosk/models/vosk-model-small-fr-0.22.zip",
                    sha256: "cabf6180e177eb9b3a9a9d43a437bd5e549f3a7d09525e5d69a3fed787be12ad",
                    size: 42_233_323,
                },
            },
        ),
        "es" => (
            "vosk-model-small-es-0.42",
            Program {
                dir: "vosk-models-es-0.42",
                bin: "final.mdl",
                archive: Download {
                    url: "https://alphacephei.com/vosk/models/vosk-model-small-es-0.42.zip",
                    sha256: "09b239888f633ef2f0b4e09736e3d9936acfd810bc65d53fad45261762c6511f",
                    size: 39_817_833,
                },
            },
        ),
        _ => return None,
    };
    Some(StreamModel { name, program })
}

/// Piper (MIT), text to speech; it brings its own ONNX runtime and
/// espeak-ng data.
pub fn piper() -> Option<Program> {
    const DIR: &str = "piper-2023.11.14-2";
    let (bin, archive) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => (
            "piper",
            Download {
                url: "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz",
                sha256: "a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992",
                size: 26_460_462,
            },
        ),
        ("linux", "aarch64") => (
            "piper",
            Download {
                url: "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_aarch64.tar.gz",
                sha256: "fea0fd2d87c54dbc7078d0f878289f404bd4d6eea6e7444a77835d1537ab88eb",
                size: 26_004_717,
            },
        ),
        ("windows", "x86_64") => (
            "piper.exe",
            Download {
                url: "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip",
                sha256: "f3c58906402b24f3a96d92145f58acba6d86c9b5db896d207f78dc80811efcea",
                size: 22_477_236,
            },
        ),
        // macOS: both published archives hold a program for Intel's
        // processors without the libraries it needs.
        _ => return None,
    };
    Some(Program {
        dir: DIR,
        bin,
        archive,
    })
}

/// Whisper speech models (MIT), quantized for small computers. At the
/// repository commit the pins were checked against (its `main` can move on).
pub fn model(id: &str) -> Option<(&'static str, Download)> {
    match id {
        "tiny" => Some((
            "ggml-tiny-q5_1.bin",
            Download {
                url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny-q5_1.bin",
                sha256: "818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7",
                size: 32_152_673,
            },
        )),
        "base" => Some((
            "ggml-base-q5_1.bin",
            Download {
                url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base-q5_1.bin",
                sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898",
                size: 59_707_625,
            },
        )),
        // English-only models: the same sizes, far fewer mistakes on English
        // (measured on 172 clips: tiny.en 7 % word errors on clear read
        // speech where tiny made 57 %, mostly by looping on short clips).
        "tiny.en" => Some((
            "ggml-tiny.en-q5_1.bin",
            Download {
                url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny.en-q5_1.bin",
                sha256: "c77c5766f1cef09b6b7d47f21b546cbddd4157886b3b5d6d4f709e91e66c7c2b",
                size: 32_166_155,
            },
        )),
        "base.en" => Some((
            "ggml-base.en-q5_1.bin",
            Download {
                url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.en-q5_1.bin",
                sha256: "4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f",
                size: 59_721_011,
            },
        )),
        _ => None,
    }
}

/// A Piper voice: its model and its settings file. Only voices whose
/// recordings allow any use (CC0 or CC BY 4.0) are offered.
#[derive(Debug, Clone, Copy)]
pub struct VoiceDef {
    pub id: &'static str,
    pub label: &'static str,
    pub language: &'static str,
    pub onnx: Download,
    pub json: Download,
}

macro_rules! voice {
    ($id:literal, $label:literal, $lang:literal, $path:literal,
     $onnx_sha:literal, $onnx_size:literal, $json_sha:literal, $json_size:literal) => {
        VoiceDef {
            id: $id,
            label: $label,
            language: $lang,
            onnx: Download {
                url: concat!(
                    "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/",
                    $path,
                    "/",
                    $id,
                    ".onnx"
                ),
                sha256: $onnx_sha,
                size: $onnx_size,
            },
            json: Download {
                url: concat!(
                    "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/",
                    $path,
                    "/",
                    $id,
                    ".onnx.json"
                ),
                sha256: $json_sha,
                size: $json_size,
            },
        }
    };
}

pub const VOICES: &[VoiceDef] = &[
    // CC0 (NabuCasa voice datasets).
    voice!(
        "en_US-joe-medium",
        "English (US), Joe",
        "en",
        "en/en_US/joe/medium",
        "58afce0321b8d9c46d7cdf9c16500cc55a793b4220212dba6b70fb788b3baf06",
        63_201_294,
        "3d6d5410b3795cb1950595247ef8f06190719e6fdbfa3a2356d8ec368e1aad33",
        4_794
    ),
    // CC BY 4.0 (University of Edinburgh).
    voice!(
        "en_GB-alba-medium",
        "English (UK), Alba",
        "en",
        "en/en_GB/alba/medium",
        "401369c4a81d09fdd86c32c5c864440811dbdcc66466cde2d64f7133a66ad03b",
        63_201_294,
        "aa965a2f02ecced632c2694e1fc72bbff6d65f265fab567ca945918c73dd89f4",
        4_888
    ),
    // CC BY 4.0 (Multilingual LibriSpeech).
    voice!(
        "nl_NL-mls-medium",
        "Nederlands",
        "nl",
        "nl/nl_NL/mls/medium",
        "88312e0fbf505b87caf2373d94c1384892e86b1bf2ee482cf65dc8ba179cc7d3",
        76_584_246,
        "6ddb215d38f1392ab935ad45441b82ada1eeae0452a2d6849ed71ea4f2e0aa63",
        5_856
    ),
    // CC0 (Thorsten-Voice).
    voice!(
        "de_DE-thorsten-medium",
        "Deutsch, Thorsten",
        "de",
        "de/de_DE/thorsten/medium",
        "7e64762d8e5118bb578f2eea6207e1a35a8e0c30595010b666f983fc87bb7819",
        63_201_294,
        "974adee790533adb273a1ac88f49027d2a1b8f0f2cf4905954a4791e79264e85",
        4_819
    ),
    // CC BY 4.0 (SIWIS).
    voice!(
        "fr_FR-siwis-medium",
        "Français, Siwis",
        "fr",
        "fr/fr_FR/siwis/medium",
        "641d1ab097da2b81128c076810edb052b385decc8be3381814802a64a73baf99",
        63_201_294,
        "39479916c2db192b5ac9764daddd0c744d83e023ad890c6976c0633ae4df8959",
        4_875
    ),
    // CC0 (NabuCasa voice datasets).
    voice!(
        "es_ES-davefx-medium",
        "Español, Davefx",
        "es",
        "es/es_ES/davefx/medium",
        "6658b03b1a6c316ee4c265a9896abc1393353c2d9e1bca7d66c2c442e222a917",
        63_201_294,
        "0e0dda87c732f6f38771ff274a6380d9252f327dca77aa2963d5fbdf9ec54842",
        4_817
    ),
];

pub fn voice(id: &str) -> Option<&'static VoiceDef> {
    VOICES.iter().find(|v| v.id == id)
}

/// The voice for a language hint ("nl", "en-GB"…); English otherwise.
pub fn voice_for(language: &str) -> &'static VoiceDef {
    let lang = language.trim().to_ascii_lowercase();
    let short = lang.split(['-', '_']).next().unwrap_or("");
    if lang == "en-gb" || lang == "en_gb" {
        return &VOICES[1];
    }
    VOICES
        .iter()
        .find(|v| v.language == short)
        .unwrap_or(&VOICES[0])
}

#[cfg(test)]
mod tests {
    use super::*;

    const VOICES_URL: &str = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/";

    #[test]
    fn every_pin_is_a_full_sha256_over_https() {
        let mut all: Vec<Download> = VOICES.iter().flat_map(|v| [v.onnx, v.json]).collect();
        all.extend(
            ["tiny", "base", "tiny.en", "base.en"]
                .iter()
                .filter_map(|m| model(m))
                .map(|m| m.1),
        );
        all.extend(whisper().map(|p| p.archive));
        all.extend(piper().map(|p| p.archive));
        all.extend(stream_runtime().map(|p| p.archive));
        all.extend(final_runtime().map(|p| p.archive));
        all.push(FINAL_MODEL.archive);
        all.extend(
            ["en", "nl", "de", "fr", "es"].map(|l| stream_model(l).unwrap().program.archive),
        );
        for d in all {
            assert!(
                d.url.starts_with("https://github.com/")
                    || d.url.starts_with("https://alphacephei.com/vosk/models/")
                    || d.url.starts_with(VOICES_URL)
                    || d.url.starts_with("https://huggingface.co/ggerganov/"),
                "{}",
                d.url
            );
            assert_eq!(d.sha256.len(), 64, "{}", d.url);
            assert!(
                d.sha256
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
                "{}",
                d.url
            );
            assert!(d.size > 1_000, "{}", d.url);
        }
    }

    #[test]
    fn streaming_uses_one_pinned_model_per_language() {
        let model_dir = |lang| stream_model(lang).unwrap().program.dir;
        assert_eq!(model_dir("en-GB"), model_dir(""));
        assert_eq!(model_dir("NL-be"), model_dir("nl"));
        let dirs = ["en", "nl", "de", "fr", "es"].map(model_dir);
        assert_eq!(
            dirs.into_iter()
                .collect::<std::collections::HashSet<_>>()
                .len(),
            5
        );
        assert!(stream_model("ja").is_none());
        assert!(stream_model("-en").is_none());
    }
    #[test]
    fn a_language_picks_its_voice_and_english_is_the_fallback() {
        assert_eq!(voice_for("nl").id, "nl_NL-mls-medium");
        assert_eq!(voice_for("de-AT").id, "de_DE-thorsten-medium");
        assert_eq!(voice_for("en-GB").id, "en_GB-alba-medium");
        assert_eq!(voice_for("").id, "en_US-joe-medium");
        assert_eq!(voice_for("ja").id, "en_US-joe-medium");
        assert!(voice("fr_FR-siwis-medium").is_some());
        assert!(voice("../../etc/passwd").is_none());
    }
}
