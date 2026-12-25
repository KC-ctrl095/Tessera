//! How many threads a command should start: as many as are free, or its fair part of what others use too.

use std::path::Path;

/// By these, builds and math libraries decide how many threads to start. Left alone each program takes as many as
/// there are processors, however much else runs beside it.
pub(crate) const THREADS: [&str; 6] = [
    CARGO_JOBS,
    "RAYON_NUM_THREADS",
    // The others go by this one where nothing is said of their own.
    ANY_MATH,
    "OPENBLAS_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_MAX_THREADS",
];
const CARGO_JOBS: &str = "CARGO_BUILD_JOBS";
const ANY_MATH: &str = "OMP_NUM_THREADS";
/// The first of them that are for programs whose threads each work on a part of their own.
const PARTS: usize = 2;

/// How many threads a program should start. `None`: as many as it likes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Threads {
    /// Where each works on a part of its own.
    pub(super) parts: Option<usize>,
    /// In a calculation, where all of them wait for the slowest, and use the processor while they do.
    pub(super) math: Option<usize>,
}

/// `on`: the processors a program sees, `cores`: what it may really use of them. `likely` and `at_most`: what nobody
/// will be using before long, and how many commands are busy then (and as many again as processors are in use by
/// something else). A build that starts too few threads takes longer all the way through, so it goes by what is
/// likely. One calculation too many slows them all down, so they go by what may come.
pub(super) fn advice(
    on: f64,
    cores: f64,
    likely: (f64, usize),
    at_most: (f64, usize),
) -> Option<Threads> {
    let threads = |(free, others): (f64, usize), least: f64| {
        let fair = cores / (others + 1) as f64;
        let threads = free.max(fair).max(least).min(cores).round().max(1.0);
        // On a machine that is as good as free nothing is told to any program.
        (threads < on * 0.75).then_some(threads as usize)
    };
    let threads = Threads {
        parts: threads(likely, (cores / 4.0).clamp(2.0, 4.0)),
        math: threads(at_most, 2.0),
    };
    (threads.parts.is_some() || threads.math.is_some()).then_some(threads)
}

/// Tell a program how many threads to start, unless the user, the project or whoever starts it did.
pub(crate) fn limit(cmd: &mut tokio::process::Command, threads: Option<Threads>, cwd: &Path) {
    let Some(threads) = threads else { return };
    let words: Vec<String> = (cmd.as_std().get_args())
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    let in_words = |name: &str| words.iter().any(|word| word.contains(name));
    // (What is in there counts only for variables that aren't set yet.)
    let settings: Vec<String> = (cwd.ancestors())
        .filter_map(|dir| small_file(&dir.join(".env")))
        .collect();
    let in_settings = |name: &str| {
        let mut lines = settings.iter().flat_map(|file| file.lines());
        lines.any(|line| {
            let line = line.trim_start().trim_start_matches("export ").trim_start();
            let value = line.strip_prefix(name);
            value.is_some_and(|value| value.trim_start().starts_with('='))
        })
    };
    let said = THREADS.map(|name| {
        let mut set = cmd.as_std().get_envs();
        set.any(|(k, v)| k == name && v.is_some())
            || in_words(name)
            || in_settings(name)
            || name == CARGO_JOBS && cargo_settings_say(cwd)
    });
    let any_math = THREADS.iter().position(|name| *name == ANY_MATH);
    for (i, name) in THREADS.into_iter().enumerate() {
        let threads = match name {
            _ if i < PARTS => threads.parts,
            // `nproc` answers with this one, and what asks it is a build.
            ANY_MATH if in_words("nproc") => threads.parts,
            _ => threads.math,
        };
        let said = said[i] || (i >= PARTS && any_math.is_some_and(|i| said[i]));
        if let Some(threads) = threads.filter(|_| !said) {
            cmd.env(name, threads.to_string());
        }
    }
}

/// Whether the user's or the project's own cargo settings say how many jobs to run: the variable would outrank them.
fn cargo_settings_say(cwd: &Path) -> bool {
    let home = std::env::var_os("CARGO_HOME").map(Into::into);
    let home = home.or_else(|| Some(dirs::home_dir()?.join(".cargo")));
    let folders = cwd.ancestors().map(|dir| dir.join(".cargo")).chain(home);
    folders
        .flat_map(|dir| ["config.toml", "config"].map(|name| dir.join(name)))
        .filter_map(|file| small_file(&file)?.parse::<toml::Table>().ok())
        .any(|settings| {
            let build = settings.get("build").and_then(|build| build.as_table());
            build.is_some_and(|build| build.contains_key("jobs"))
        })
}

fn small_file(file: &Path) -> Option<String> {
    let mut open = std::fs::OpenOptions::new();
    open.read(true);
    // A pipe put in its place must not hold up the command.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut open, libc::O_NONBLOCK);
    let file = open.open(file).ok()?;
    let about = file.metadata().ok()?;
    (about.is_file() && about.len() < 64 << 10)
        .then(|| std::io::read_to_string(file).ok())
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_gets_what_is_free_or_its_fair_part() {
        let two = |on, cores, likely, at_most| {
            let threads = advice(on, cores, likely, at_most);
            threads.map(|threads| (threads.parts.unwrap_or(0), threads.math.unwrap_or(0)))
        };
        let advice = |on, cores, free, others| two(on, cores, (free, others), (free, others));
        // A machine as good as free: nothing is said, as if Tessera weren't there.
        assert_eq!(advice(16.0, 16.0, 15.2, 0), None);
        assert_eq!(advice(16.0, 16.0, 12.0, 1), None);
        // Beside one that takes it all, half; beside many, a few.
        assert_eq!(advice(16.0, 16.0, 0.0, 1), Some((8, 8)));
        assert_eq!(advice(16.0, 16.0, 0.0, 2), Some((5, 5)));
        assert_eq!(advice(16.0, 16.0, 0.0, 4), Some((4, 3)));
        assert_eq!(advice(16.0, 16.0, -40.0, 30), Some((4, 2)));
        assert_eq!(advice(128.0, 128.0, 0.0, 200), Some((4, 2)));
        assert_eq!(advice(8.0, 8.0, 0.0, 30), Some((2, 2)));
        // What others leave free may be more than the fair part.
        assert_eq!(advice(16.0, 16.0, 10.0, 4), Some((10, 10)));
        // Small machines: two threads are no crowd.
        assert_eq!(advice(1.0, 1.0, 0.0, 5), None);
        assert_eq!(advice(2.0, 2.0, 0.0, 5), None);
        assert_eq!(advice(4.0, 4.0, 0.0, 5), Some((2, 2)));
        // A container with two processors' worth on a machine with 32: programs see all 32.
        assert_eq!(advice(32.0, 2.0, 2.0, 0), Some((2, 2)));
        assert_eq!(advice(32.0, 0.5, 0.5, 0), Some((1, 1)));
        // Beside three that nobody knows yet: a build goes on as if it were alone, a calculation doesn't.
        assert_eq!(two(16.0, 16.0, (13.0, 3), (-32.0, 3)), Some((0, 4)));
    }

    #[test]
    fn a_command_is_told_unless_somebody_said_so_before() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project/part");
        std::fs::create_dir_all(&project).unwrap();
        let told = |busy: bool, set: &[(&str, &str)], command: &str| {
            let mut cmd = tokio::process::Command::new("sh");
            cmd.args(["-c", command]).envs(set.iter().copied());
            let (parts, math) = (Some(4), Some(2));
            let threads = Threads { parts, math };
            limit(&mut cmd, busy.then_some(threads), &project);
            let told = THREADS.map(|name| {
                let mut envs = cmd.as_std().get_envs();
                let value = envs.find(|(k, _)| *k == name).and_then(|(_, v)| v);
                value.map_or("-", |v| v.to_str().unwrap()).to_string()
            });
            told.join(" ")
        };
        assert_eq!(told(false, &[], "true"), "- - - - - -");
        assert_eq!(told(true, &[], "true"), "4 4 2 2 2 2");
        // Whoever says it for all calculations means every library.
        let set = [("OMP_NUM_THREADS", "12")];
        assert_eq!(told(true, &set, "true"), "4 4 12 - - -");
        let set = [("MKL_NUM_THREADS", "12")];
        assert_eq!(told(true, &set, "true"), "4 4 2 2 12 2");
        assert_eq!(
            told(true, &[], "OMP_NUM_THREADS=8 python3 x.py"),
            "4 4 - - - -"
        );
        // A build that asks how many processors there are.
        assert_eq!(told(true, &[], "make -j$(nproc)"), "4 4 4 2 2 2");
        // What the project says for its programs, but not what it only mentions.
        let env = temp.path().join("project/.env");
        std::fs::write(&env, "# MKL_NUM_THREADS=1\nX=OMP_NUM_THREADS\n").unwrap();
        assert_eq!(told(true, &[], "true"), "4 4 2 2 2 2");
        std::fs::write(&env, "A=1\n export OMP_NUM_THREADS = 3\n").unwrap();
        assert_eq!(told(true, &[], "true"), "4 4 - - - -");
        std::fs::remove_file(env).unwrap();
        // The project's own cargo settings, from a folder above.
        let settings = temp.path().join("project/.cargo");
        std::fs::create_dir(&settings).unwrap();
        std::fs::write(settings.join("config.toml"), "[build]\ntarget = \"x\"\n").unwrap();
        assert_eq!(told(true, &[], "true"), "4 4 2 2 2 2");
        std::fs::write(settings.join("config.toml"), "[build]\njobs = 12\n").unwrap();
        assert_eq!(told(true, &[], "true"), "- 4 2 2 2 2");
        // Something that never ends to be read holds nothing up.
        #[cfg(unix)]
        {
            std::fs::remove_file(settings.join("config.toml")).unwrap();
            let pipe =
                std::ffi::CString::new(settings.join("config.toml").to_str().unwrap()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
            assert_eq!(told(true, &[], "true"), "4 4 2 2 2 2");
        }
    }
}
