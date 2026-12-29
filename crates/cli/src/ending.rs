//! The program's end: what still runs is put away, and a command that did
//! its work ends with its own answer.

use std::sync::mpsc;
use std::time::Duration;

use tokio::runtime::{Runtime, is_rt_shutdown_err};

/// Run a command to its end, whatever comes of it, and put away what still
/// runs: every task is dropped, blocking work gets a moment to finish.
///
/// A task in the middle of a store call goes on without its worker while the
/// others put everything away, the timers last (a new chat's title, asked for
/// as `tessera run` ends, is often such a one). The next timer it wants is a
/// panic, and here that ends the program at once, as a crash. By then all
/// other tasks are gone, so this one is held where it is, and the end goes on.
pub fn run<T>(rt: Runtime, command: impl Future<Output = T>) -> T {
    let end = rt.block_on(command);
    close(rt);
    end
}

fn close(rt: Runtime) {
    let (done, end) = mpsc::channel();
    let held = done.clone();
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let said = info.payload();
        let said = said
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| said.downcast_ref::<String>().map(String::as_str));
        // What tokio says when a timer is asked for after the timers are gone.
        let too_late = |said| is_rt_shutdown_err(&std::io::Error::other(said));
        if said.is_some_and(too_late) {
            let _ = held.send(());
            // (Where a panic only ends its task, as in tests, tokio does that.)
            if cfg!(panic = "abort") {
                loop {
                    std::thread::park();
                }
            }
            return;
        }
        before(info);
    }));
    std::thread::spawn(move || {
        rt.shutdown_timeout(Duration::from_millis(300));
        let _ = done.send(());
    });
    let _ = end.recv();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    /// The title of a chat that `tessera run` just answered, or what a start
    /// still does when the command has failed already: its store call comes
    /// back when the timers are gone.
    #[test]
    fn a_task_that_outlives_the_timers_is_no_crash() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let reached = Arc::new(AtomicUsize::new(0));
        let at = reached.clone();
        let panics = Arc::new(AtomicUsize::new(0));
        let (seen, before) = (panics.clone(), std::panic::take_hook());
        std::panic::set_hook(Box::new(move |info| {
            // Whatever its words are: other tests' panics come from elsewhere.
            if info.location().is_some_and(|l| l.file().contains("tokio")) {
                seen.fetch_add(1, SeqCst);
            }
            before(info);
        }));
        let end: Result<(), &str> = run(rt, async move {
            let (begun, begins) = tokio::sync::oneshot::channel();
            tokio::spawn(async move {
                tokio::task::block_in_place(|| {
                    begun.send(()).unwrap();
                    std::thread::sleep(Duration::from_millis(200));
                });
                at.fetch_add(1, SeqCst);
                tokio::time::sleep(Duration::from_millis(1)).await;
                at.fetch_add(1, SeqCst);
            });
            begins.await.unwrap();
            Err("no such chat")
        });
        assert_eq!(end, Err("no such chat"), "the reason is told");
        assert_eq!(reached.load(SeqCst), 1, "it went on, up to the timer");
        assert_eq!(panics.load(SeqCst), 0, "a panic is the end of the program");
    }
}
