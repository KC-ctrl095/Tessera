//! `tessera service wind-down`: let the server come to rest before a
//! restart. Nothing new starts, what runs finishes, and this says what is
//! still at work until nothing is.
//!
//! The server holds new work only as long as somebody asks it to (a lease,
//! renewed here every two seconds), so a killed command leaves nothing held.

use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use tessera_core::config::Paths;
use tessera_proto::{ErrorCode, Request, WindDown, WindDownWork};

use crate::backend::Backend;

/// Some work was still running when the time was over.
pub const LEFT_OVER: i32 = 3;
/// The running server is an older one that doesn't know how.
pub const TOO_OLD: i32 = 4;
/// Ctrl+C.
const STOPPED: i32 = 130;

const LEASE: u32 = 60;
/// Kept after "safe to restart", for whoever restarts it next.
const SAFE_FOR: u32 = 600;
/// Kept when the time was over: long enough to restart anyway.
const LEFT_FOR: u32 = 120;
const EVERY: Duration = Duration::from_secs(2);

/// "90", "90s", "15m" or "2h".
pub fn parse_time(s: &str) -> Result<Duration, String> {
    let s = s.trim();
    let (number, unit) = match s.char_indices().find(|(_, c)| !c.is_ascii_digit()) {
        Some((i, _)) => s.split_at(i),
        None => (s, "s"),
    };
    let secs = match unit.trim() {
        "s" => 1,
        "m" | "min" => 60,
        "h" => 3600,
        _ => return Err("use a time like 90s, 15m or 1h".into()),
    };
    number
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(secs))
        .map(Duration::from_secs)
        .ok_or_else(|| "use a time like 90s, 15m or 1h".into())
}

/// The command an agent runs this in.
fn agents_command() -> Option<String> {
    std::env::var("TESSERA_JOB").ok().filter(|j| !j.is_empty())
}

/// `job`: who asks (None: all who do, to end every hold).
async fn ask(server: &Backend, hold_secs: u32, job: Option<String>) -> Result<Option<WindDown>> {
    match server
        .call_as::<WindDown>(Request::WindDown { hold_secs, job })
        .await
    {
        Ok(state) => Ok(Some(state)),
        Err(e) if e.code == ErrorCode::BadRequest => Ok(None),
        Err(e) => bail!("the server stopped answering: {}", e.message),
    }
}

fn took(secs: u64) -> String {
    match secs {
        0..60 => format!("{secs} s"),
        60..3600 => format!("{} min", secs / 60),
        _ => format!("{} h {} min", secs / 3600, secs % 3600 / 60),
    }
}

fn still(running: &[WindDownWork]) -> String {
    const SHOWN: usize = 4;
    let mut parts: Vec<String> = running
        .iter()
        .take(SHOWN)
        .map(|w| format!("{} ({})", w.title, took(w.secs)))
        .collect();
    if running.len() > SHOWN {
        parts.push(format!("{} more", running.len() - SHOWN));
    }
    parts.join(", ")
}

/// What "safe" leaves out: commands in the background, and whose they are.
fn ends_with_it(state: &WindDown) -> String {
    let what = match state.standing_by {
        0 => return String::new(),
        1 => "one command in the background ends with it".into(),
        n => format!("{n} commands in the background end with it"),
    };
    match &state.ends[..] {
        [] => format!(" ({what})"),
        chats => format!(" ({what}: {})", still(chats)),
    }
}

/// The own hold is over.
fn let_go(state: &WindDown) -> &'static str {
    if state.on {
        "not held from here any more; somebody else still prepares a restart"
    } else {
        "everything goes on"
    }
}

pub async fn cancel(paths: &Paths) -> Result<i32> {
    let Some(server) = Backend::open_local(paths).await? else {
        println!("no server is running");
        return Ok(0);
    };
    Ok(match ask(&server, 0, agents_command()).await? {
        Some(state) => {
            println!("{}", let_go(&state));
            0
        }
        None => TOO_OLD,
    })
}

/// Wait until nothing works any more; the exit code.
pub async fn run(paths: &Paths, timeout: Duration) -> Result<i32> {
    let Some(server) = Backend::open_local(paths).await? else {
        println!("safe to restart (no server is running)");
        return Ok(0);
    };
    // Every terminal has a hold of its own.
    let me = agents_command().unwrap_or_else(|| format!("terminal-{}", std::process::id()));
    let ask = |hold_secs| ask(&server, hold_secs, Some(me.clone()));
    let until = Instant::now() + timeout;
    let stop = tokio::signal::ctrl_c();
    tokio::pin!(stop);
    // The set of chats last told of, and when.
    let mut told: Option<(Vec<String>, Instant)> = None;
    let mut quiet = false;
    loop {
        let Some(state) = ask(LEASE).await? else {
            eprintln!("the running server is too old to wind down; restart it when nothing works");
            return Ok(TOO_OLD);
        };
        if state.running.is_empty() {
            // Seen twice: between two steps of one chat there is a moment
            // in which nothing runs.
            if quiet {
                ask(SAFE_FOR).await?;
                println!("safe to restart{}", ends_with_it(&state));
                return Ok(0);
            }
            quiet = true;
        } else {
            quiet = false;
            let mut chats: Vec<String> =
                state.running.iter().map(|w| w.session_id.clone()).collect();
            chats.sort();
            if told
                .as_ref()
                .is_none_or(|(was, at)| *was != chats || at.elapsed() >= Duration::from_secs(30))
            {
                println!("still working: {}", still(&state.running));
                told = Some((chats, Instant::now()));
            }
            if Instant::now() >= until {
                ask(LEFT_FOR).await?;
                println!(
                    "time is over, {} still at work: {}",
                    state.running.len(),
                    still(&state.running)
                );
                return Ok(LEFT_OVER);
            }
        }
        let pause = if quiet { EVERY / 2 } else { EVERY };
        tokio::select! {
            _ = tokio::time::sleep(pause) => {}
            _ = &mut stop => {
                if let Some(state) = ask(0).await? {
                    println!("stopped waiting; {}", let_go(&state));
                }
                return Ok(STOPPED);
            }
        }
    }
}

/// Before Tessera restarts its own service: a short while for what is
/// nearly done. What isn't goes on after the restart anyway, so only Ctrl+C
/// stands in the way of it (false: don't restart).
pub async fn before_restart(paths: &Paths) -> bool {
    match run(paths, Duration::from_secs(60)).await {
        Ok(code) => code != STOPPED,
        Err(e) => {
            tracing::debug!("winding down: {e}");
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_and_lines_read_as_people_write_them() {
        let secs = |s| parse_time(s).map(|d| d.as_secs());
        assert_eq!(secs("90"), Ok(90));
        assert_eq!(secs("15m"), Ok(900));
        assert_eq!(secs("2h"), Ok(7200));
        assert!(secs("soon").is_err() && secs("5 days").is_err() && secs("").is_err());
        let work = |title: &str, secs| WindDownWork {
            session_id: title.into(),
            title: title.into(),
            secs,
        };
        assert_eq!(
            still(&[work("Fix the login", 200), work("Nightly", 12)]),
            "Fix the login (3 min), Nightly (12 s)"
        );
        let many: Vec<_> = (0..9).map(|i| work("A", i)).collect();
        assert!(still(&many).ends_with("5 more"));
        let mut state = WindDown {
            on: true,
            running: Vec::new(),
            standing_by: 2,
            ends: Vec::new(),
        };
        // (An older server says how many only.)
        let count = " (2 commands in the background end with it";
        assert_eq!(ends_with_it(&state), format!("{count})"));
        state.ends = vec![work("Website", 300)];
        assert_eq!(ends_with_it(&state), format!("{count}: Website (5 min))"));
    }
}
