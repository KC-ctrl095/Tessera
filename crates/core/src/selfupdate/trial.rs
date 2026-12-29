//! A new program on trial: it stays only if it comes up.
//!
//! [`begin`] is the first thing a server or machine does. With an update's
//! note there, the program before puts the new one in its place (`place.rs`)
//! and becomes it; the new one's start is counted, and until the program has been up for
//! half a minute every way it can end starts it again: a failure, a crash
//! (its signals) and `exit` do so from inside this process, so the terminal,
//! container or app that started it sees one process all along; a kill or a
//! power cut is counted by whoever starts it next. After three starts, or
//! five minutes without coming up, the program before goes back in its
//! place and runs. That decision is made in one place ([`Pending::found_by`],
//! by the program that starts), so it doesn't matter who starts it.

use std::sync::{Arc, OnceLock};

#[cfg(unix)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(unix)]
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use super::note::{Pending, Start};
use super::{Here, again};

/// Up for this long: it stays.
#[cfg(unix)]
const STAYS: Duration = Duration::from_secs(30);
/// Not up by then: it hangs.
#[cfg(unix)]
const LIMIT: Duration = Duration::from_secs(300);

type IsUp = Box<dyn Fn() -> bool + Send>;
type Then = Box<dyn FnOnce() + Send>;

/// This program's trial.
#[derive(Clone)]
pub struct Trial(Arc<Inner>);

struct Inner {
    here: Here,
    note: Mutex<Pending>,
    /// Whether it is up right now, and who wants to know that it stays.
    up: Mutex<Option<(IsUp, Then)>>,
    #[cfg(unix)]
    over: AtomicBool,
    /// Held while on trial: a second Tessera started on the same data has no
    /// part in it.
    #[cfg(unix)]
    _alone: std::fs::File,
}

static CURRENT: OnceLock<Trial> = OnceLock::new();

/// Look at the note, if there is one, and do what it asks for. `Some`: this
/// program is on trial.
pub fn begin(here: Here) -> Option<Trial> {
    here.pending()?;
    #[cfg(unix)]
    let alone = alone(&here)?;
    // (Whoever had it may have changed the note as it ended.)
    let mut note = here.pending()?;
    match note.found_by(env!("CARGO_PKG_VERSION")) {
        Start::Forget => {
            here.forget();
            None
        }
        Start::Interrupted => {
            let why = if cfg!(windows) {
                format!(
                    "The setup didn't change anything, so {} still runs. Try again.",
                    note.from
                )
            } else {
                format!(
                    "The update was cut short, so {} still runs. Try again.",
                    note.from
                )
            };
            here.record(&note.done(false, why, true));
            here.forget();
            here.tidy();
            None
        }
        Start::CameBack(why) => {
            tracing::warn!("{why}");
            let known = here
                .last()
                .is_some_and(|d| !d.outcome.ok && d.outcome.version == note.version);
            // Started from beside its place: the new one still lies there,
            // so the note stays, or the next start would try it again.
            let beside = crate::platform::program() != here.program;
            if !(beside && known) {
                here.record(&note.done(false, why, false));
            }
            if !beside {
                here.forget();
            }
            None
        }
        Start::PutBack(why) => {
            put_back(&here, &mut note, why);
            None
        }
        #[cfg(windows)]
        Start::Place(_) => None,
        #[cfg(not(windows))]
        Start::Place(sha256) => {
            if let Err(why) = put_there(&here, &mut note, &sha256) {
                tracing::warn!("not updated to {}: {}", note.version, why.message);
                here.record(&note.done(false, why.message, why.retry));
                here.forget();
                here.tidy();
            }
            None
        }
        Start::Try => {
            note.starts += 1;
            if let Err(e) = here.note(&note) {
                tracing::warn!("couldn't count this start: {e}");
            }
            tracing::info!(
                "Tessera {} runs for the first time (start {})",
                note.version,
                note.starts
            );
            let trial = Trial(Arc::new(Inner {
                here,
                note: Mutex::new(note),
                up: Mutex::new(None),
                #[cfg(unix)]
                over: AtomicBool::new(false),
                #[cfg(unix)]
                _alone: alone,
            }));
            if CURRENT.set(trial.clone()).is_err() {
                return None;
            }
            #[cfg(unix)]
            {
                crash::catch(&trial.0.here.program);
                // SAFETY: a plain function that lives as long as the program.
                unsafe { libc::atexit(at_exit) };
                let watched = trial.clone();
                let _ = std::thread::Builder::new()
                    .name("tessera-trial".into())
                    .spawn(move || watched.watch());
            }
            Some(trial)
        }
    }
}

/// This program's trial, while it lasts.
pub fn current() -> Option<Trial> {
    CURRENT.get().filter(|t| !t.is_over()).cloned()
}

/// On trial right now (nothing else is installed meanwhile).
pub fn on() -> bool {
    current().is_some()
}

/// On trial, and the user's other computers follow as soon as it stays.
pub fn brings_computers() -> bool {
    current().is_some_and(|t| t.0.note.lock().computers)
}

/// It ends because somebody wants it to, or because of something no other
/// version could do better: that is no failed start.
pub fn stopped() {
    #[cfg(unix)]
    if let Some(t) = CURRENT
        .get()
        .filter(|t| !t.0.over.swap(true, Ordering::SeqCst))
    {
        crash::let_go();
        let mut note = t.0.note.lock();
        note.starts = note.starts.saturating_sub(1);
        let _ = t.0.here.note(&note);
    }
}

/// What it says as it ends, kept for the person.
pub fn trouble(what: &str) {
    if let Some(t) = CURRENT.get().filter(|t| !t.is_over()) {
        let mut note = t.0.note.lock();
        note.trouble = Some(crate::util::one_line(what, 300));
        let _ = t.0.here.note(&note);
    }
}

impl Trial {
    /// `is_up` is asked every second from now on; once it has said yes for
    /// half a minute, `then` is called: the program stays.
    pub fn up_when(
        &self,
        is_up: impl Fn() -> bool + Send + 'static,
        then: impl FnOnce() + Send + 'static,
    ) {
        *self.0.up.lock() = Some((Box::new(is_up), Box::new(then)));
        // Windows' setup has replaced everything already: there is nothing
        // to put back, only to say.
        #[cfg(not(unix))]
        self.passed();
    }

    fn is_over(&self) -> bool {
        #[cfg(unix)]
        return self.0.over.load(Ordering::SeqCst);
        #[cfg(not(unix))]
        return self.0.up.lock().is_none();
    }

    fn passed(&self) {
        let note = self.0.note.lock().clone();
        self.0.here.record(&note.done(true, String::new(), false));
        self.0.here.forget();
        tracing::info!("Tessera {} stays", note.version);
        #[cfg(target_os = "linux")]
        if self.0.here.role == super::Role::Server
            && let Some(unit) = again::Unit::mine()
        {
            unit.refresh(&self.0.here.program);
        }
        let up = self.0.up.lock().take();
        if let Some((_, then)) = up {
            then();
        }
    }

    #[cfg(unix)]
    fn watch(&self) {
        let began = Instant::now();
        let mut since: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_secs(1));
            if self.is_over() {
                return;
            }
            let up = self.0.up.lock().as_ref().is_some_and(|(is_up, _)| is_up());
            if !up {
                since = None;
                if began.elapsed() < LIMIT || self.0.over.swap(true, Ordering::SeqCst) {
                    continue;
                }
                // Decided here, done by the next start: what runs now could
                // be in the way of it.
                let mut note = self.0.note.lock().clone();
                note.back = Some(note.hung());
                let _ = self.0.here.note(&note);
                again::in_place(&self.0.here.program);
                return;
            }
            if since.get_or_insert_with(Instant::now).elapsed() >= STAYS
                && !self.0.over.swap(true, Ordering::SeqCst)
            {
                crash::let_go();
                self.passed();
                return;
            }
        }
    }
}

/// Whoever ends the process while on trial starts it again (three times, see
/// [`Pending::found_by`]).
#[cfg(unix)]
extern "C" fn at_exit() {
    if let Some(t) = CURRENT.get().filter(|t| !t.is_over()) {
        std::thread::sleep(crash::PAUSE);
        again::in_place(&t.0.here.program);
    }
}

/// Put the new program in its place and become it. Returns only if that is
/// impossible: then this one goes on.
#[cfg(not(windows))]
fn put_there(here: &Here, note: &mut Pending, sha256: &str) -> Result<(), super::Stopped> {
    note.starts += 1;
    let _ = here.note(note);
    super::place::put(here, sha256, || {
        note.starts = 0;
        note.sha256 = None;
        here.note(note)
            .map_err(|e| super::stopped(format!("The update couldn't be noted: {e}")))
    })?;
    again::in_place(&here.program);
    // (It was seen to run, or programs can't be tried where our data is.)
    let why = format!(
        "Tessera {} doesn't run on this computer, so {} runs again.",
        note.version, note.from
    );
    put_back(here, note, why);
    Ok(())
}

/// Put the program before back in its place and run it. Returns only if
/// that is impossible: then the new one has to do.
fn put_back(here: &Here, note: &mut Pending, why: String) {
    tracing::warn!("{why}");
    note.back = Some(why.clone());
    // First written down, then done: cut off in between, the next start
    // goes on here.
    let _ = here.note(note);
    // As when the new one came: nobody is to change it on the way. (What
    // can't be ended is no reason to stay with a program that doesn't work.)
    if let Err(why) = super::place::nobody_else(here) {
        tracing::warn!("{}", why.message);
    }
    let previous = here.previous();
    let back = !note.shared && std::fs::rename(&previous, &here.program).is_ok();
    super::synced(here.program.parent());
    if back {
        again::in_place(&here.program);
    } else if says(&previous).as_ref() == Some(&note.from) {
        // Nothing can be changed there, or it isn't ours to change (the
        // Tessera that shares it runs well with it): from where it is.
        again::in_place(&previous);
    } else if says(&here.program).as_ref() == Some(&note.from) {
        // Another Tessera that shares the program was quicker.
        again::in_place(&here.program);
    }
    here.record(&note.done(
        false,
        format!(
            "Tessera {} doesn't keep running here, and there is no version before it to go back to.",
            note.version
        ),
        false,
    ));
    here.forget();
}

/// The version of a program file.
pub(super) fn says(program: &std::path::Path) -> Option<String> {
    let out = std::process::Command::new(program)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    let said = String::from_utf8_lossy(&out.stdout).into_owned();
    said.split_whitespace().nth(1).map(str::to_string)
}

/// The lock of whoever is on trial. An earlier start may just be ending.
#[cfg(unix)]
fn alone(here: &Here) -> Option<std::fs::File> {
    let file = std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(here.named("trial").with_extension("lock"))
        .ok()?;
    for _ in 0..40 {
        if super::locked(&file) {
            return Some(file);
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    None
}

/// A crash (a panic ends in one too) starts the program again from its
/// signal: nothing else of this process can be relied on any more.
#[cfg(unix)]
mod crash {
    use std::ffi::{CString, c_char, c_int};
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    use std::path::Path;
    use std::sync::atomic::{AtomicPtr, Ordering};
    use std::time::Duration;

    /// Between two starts, so a program that ends at once doesn't spin.
    pub(super) const PAUSE: Duration = Duration::from_secs(2);
    const SIGNALS: [c_int; 5] = [
        libc::SIGABRT,
        libc::SIGSEGV,
        libc::SIGBUS,
        libc::SIGILL,
        libc::SIGFPE,
    ];

    /// The program, its arguments and its environment as `execve` takes
    /// them, made while all is well. Never freed: the program ends with them.
    struct Command {
        program: *const c_char,
        args: *const *const c_char,
        env: *const *const c_char,
    }
    static COMMAND: AtomicPtr<Command> = AtomicPtr::new(std::ptr::null_mut());

    fn list(words: impl Iterator<Item = Vec<u8>>) -> *const *const c_char {
        let mut all: Vec<*const c_char> = words
            .filter_map(|w| CString::new(w).ok())
            .map(|w| w.into_raw().cast_const())
            .collect();
        all.push(std::ptr::null());
        Box::leak(all.into_boxed_slice()).as_ptr()
    }

    pub(super) fn catch(program: &Path) {
        let Ok(program) = CString::new(program.as_os_str().as_bytes()) else {
            return;
        };
        let command = Box::new(Command {
            program: program.into_raw(),
            args: list(std::env::args_os().map(OsStringExt::into_vec)),
            env: list(std::env::vars_os().map(|(k, v)| {
                let mut line = k.into_vec();
                line.push(b'=');
                line.extend(v.into_vec());
                line
            })),
        });
        COMMAND.store(Box::into_raw(command), Ordering::SeqCst);
        set(crashed as *const () as libc::sighandler_t);
    }

    pub(super) fn let_go() {
        set(libc::SIG_DFL);
    }

    fn set(to: libc::sighandler_t) {
        // SAFETY: a zeroed action with a handler that only makes calls that
        // are allowed in one; on the threads' own signal stacks (a stack
        // that overflowed is no place to run on).
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = to;
            action.sa_flags = libc::SA_ONSTACK;
            libc::sigemptyset(&mut action.sa_mask);
            for signal in SIGNALS {
                libc::sigaction(signal, &action, std::ptr::null_mut());
            }
        }
    }

    extern "C" fn crashed(_: c_int) {
        // SAFETY: `nanosleep`, `sigprocmask`, `execve` and `_exit` may be
        // called from a signal handler; the command was made beforehand.
        unsafe {
            let pause = libc::timespec {
                tv_sec: PAUSE.as_secs() as _,
                tv_nsec: 0,
            };
            libc::nanosleep(&pause, std::ptr::null_mut());
            // A program started from here would keep this signal blocked.
            let mut none: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut none);
            libc::sigprocmask(libc::SIG_SETMASK, &none, std::ptr::null_mut());
            if let Some(c) = COMMAND.load(Ordering::SeqCst).as_ref() {
                libc::execve(c.program, c.args, c.env);
            }
            libc::_exit(1);
        }
    }
}
