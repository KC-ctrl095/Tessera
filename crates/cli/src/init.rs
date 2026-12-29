//! Tessera as the first process of a container. There it inherits every
//! process whose parent has ended, and each of those stays in the process
//! list until somebody asks how it went. The server only knows what it
//! started itself, so it runs one step below, and this process does nothing
//! but that and pass on the signals it gets.
use std::os::unix::process::CommandExt;

/// Runs `args` again one step below, if this is the first process. The exit
/// code is the server's own; `None`: go on here.
pub fn first_process(args: &[std::ffi::OsString]) -> Option<i32> {
    let stays = args.iter().skip(1).any(|a| a == "serve" || a == "node");
    if std::process::id() != 1 || !stays {
        return None;
    }
    // The container's keys are in this process's environment too.
    tessera_secure::harden_process();
    // By its own name: that's how a Tessera is told from other programs.
    let program = std::env::current_exe().unwrap_or_else(|_| "/proc/self/exe".into());
    // SAFETY: signal sets on this stack; nothing else runs in this process
    // yet. A blocked signal waits for `sigwaitinfo` instead of being dropped.
    unsafe {
        let mut all: libc::sigset_t = std::mem::zeroed();
        libc::sigfillset(&mut all);
        let mut before: libc::sigset_t = std::mem::zeroed();
        libc::sigprocmask(libc::SIG_BLOCK, &all, &mut before);
        let mut server = std::process::Command::new(program);
        server.args(&args[1..]);
        server.arg0(&args[0]);
        server.pre_exec(move || {
            libc::sigprocmask(libc::SIG_SETMASK, &before, std::ptr::null_mut());
            Ok(())
        });
        let Ok(server) = server.spawn() else {
            libc::sigprocmask(libc::SIG_SETMASK, &before, std::ptr::null_mut());
            return None;
        };
        let server = server.id() as i32;
        loop {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            let signal = libc::sigwaitinfo(&all, &mut info);
            if signal != libc::SIGCHLD {
                // A Ctrl+C from the terminal reaches the server without us.
                if signal > 0 && info.si_code <= 0 {
                    libc::kill(server, signal);
                }
                continue;
            }
            let mut status = 0;
            loop {
                let ended = libc::waitpid(-1, &mut status, libc::WNOHANG);
                if ended == server {
                    return Some(if libc::WIFEXITED(status) {
                        libc::WEXITSTATUS(status)
                    } else {
                        128 + libc::WTERMSIG(status)
                    });
                }
                if ended <= 0 {
                    break;
                }
            }
        }
    }
}
