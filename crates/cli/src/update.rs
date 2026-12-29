//! `tessera update`: install the newest published version. The server
//! running here does it (and asks the other computers to follow); without
//! one this program replaces itself.

use std::io::{IsTerminal, Write};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail};
use tessera_core::config::Paths;
use tessera_core::selfupdate::{self, Here, Role};
use tessera_proto::{
    ComputerUpdateState, ErrorCode, Request, UpdateStage, UpdateStatus, UpdateWay,
};
use tessera_release::{Signed, Source, newer};

use crate::backend::Backend;

const CURRENT: &str = env!("CARGO_PKG_VERSION");
/// With `--check`: there is a new version.
const THERE_IS_ONE: i32 = 2;
/// The new version gets five minutes to come up, and the old one a while to
/// be back after it.
const PATIENCE: Duration = Duration::from_secs(8 * 60);
/// The last word of this program on Windows, where the setup replaces it.
const SETUP_RUNS: &str = "The setup runs now. Tessera is up to date in a minute.";

pub async fn main(paths: &Paths, check: bool, yes: bool) -> Result<i32> {
    // Agents never install anything of Tessera's: their commands carry this
    // mark, here and on every machine.
    if !check && std::env::var_os("TESSERA").is_some_and(|v| v == "1") {
        bail!(
            "this runs inside an agent's command; only you install a new version (Settings → Updates, or `tessera update` in your own terminal)"
        );
    }
    match Backend::open_local(paths).await? {
        Some(server) => through_the_server(paths, &server, check, yes).await,
        None => alone(paths, check, yes).await,
    }
}

/// For `tessera doctor`: what is known without asking anybody.
pub fn in_a_line(paths: &Paths) -> String {
    match selfupdate::known(&paths.data_dir) {
        Some(s) if newer(&s.release.version, CURRENT) => {
            format!(
                "{CURRENT}, and {} is ready (`tessera update`)",
                s.release.version
            )
        }
        Some(_) => format!("{CURRENT}, the newest version known here"),
        None => format!("{CURRENT} (`tessera update --check` looks for a newer one)"),
    }
}

fn print_new(version: &str, date: &str, notes: &[String]) {
    println!("Tessera {version} is ready ({date}). You have {CURRENT}.");
    for n in notes {
        println!("  · {n}");
    }
}

/// Whether to go on. Without a terminal somebody has to have said so.
fn agreed(yes: bool, question: &str) -> bool {
    if yes {
        return true;
    }
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        println!("`tessera update --yes` installs it.");
        return false;
    }
    print!("{question} [Y/n] ");
    let _ = std::io::stdout().flush();
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).is_ok()
        && matches!(
            line.trim().to_ascii_lowercase().chars().next(),
            None | Some('y')
        )
}

/// One line that says what is going on, drawn over itself on a terminal.
struct Line {
    tty: bool,
    last: String,
}

impl Line {
    fn new() -> Self {
        Self {
            tty: std::io::stdout().is_terminal(),
            last: String::new(),
        }
    }

    fn say(&mut self, what: &str, percent: Option<u8>) {
        let now = match percent.filter(|_| self.tty) {
            Some(p) => format!("{what} {p} %"),
            None => what.to_string(),
        };
        if now == self.last {
            return;
        }
        if self.tty {
            print!("\r\x1b[2K{now}");
            let _ = std::io::stdout().flush();
        } else {
            println!("{now}");
        }
        self.last = now;
    }

    fn end(&mut self) {
        if self.tty && !self.last.is_empty() {
            println!();
        }
        self.last.clear();
    }
}

// ── The server does it ───────────────────────────────────────────────────

async fn through_the_server(
    paths: &Paths,
    server: &Backend,
    check: bool,
    yes: bool,
) -> Result<i32> {
    let st: UpdateStatus = match server.call_as(Request::CheckUpdates).await {
        Ok(st) => st,
        // A server from before updates.
        Err(e) if e.code == ErrorCode::BadRequest => {
            bail!(
                "the running server is too old to update itself. Run once: {}",
                selfupdate::HAND_LINE
            )
        }
        Err(e) => return Err(anyhow!(e.message)),
    };
    if let Some(p) = &st.problem {
        println!("{p}");
        return Ok(1);
    }
    let Some(latest) = &st.latest else {
        bail!("no version is known yet");
    };
    let behind: Vec<&str> = st
        .computers
        .iter()
        .filter(|c| c.state == ComputerUpdateState::Ready)
        .map(|c| c.name.as_str())
        .collect();
    if !st.available && behind.is_empty() {
        println!("Tessera {} is the newest version.", st.current);
        return Ok(0);
    }
    // Asked for with `sudo`: the server may not change its program, but this
    // command may. Then it only has to start again.
    let for_it = st.way != UpdateWay::Itself && *selfupdate::my_way() == UpdateWay::Itself;
    if st.available {
        print_new(&latest.version, &latest.date, &latest.notes);
        if let UpdateWay::ByHand { why, command, .. } = &st.way
            && !for_it
        {
            println!("{why}");
            if let Some(c) = command {
                println!("Run: {c}");
            }
            return Ok(if check { THERE_IS_ONE } else { 1 });
        }
    } else {
        println!(
            "The server has {}. Not yet: {}.",
            st.current,
            behind.join(", ")
        );
    }
    if check {
        return Ok(THERE_IS_ONE);
    }
    if !agreed(yes, "Install it now?") {
        return Ok(0);
    }
    if st.available && for_it {
        let code = alone(paths, false, true).await?;
        if code != 0 {
            return Ok(code);
        }
    }
    let version = latest.version.clone();
    let before = st.last.as_ref().map(|l| l.at);
    server
        .call(Request::InstallUpdate {
            version: version.clone(),
            computers: true,
        })
        .await
        .map_err(|e| anyhow!(e.message))?;
    if !st.available {
        println!("They follow by themselves; Settings → Updates shows how far they are.");
        return Ok(0);
    }
    // On Windows the setup puts a new program in the place of this one too.
    // To do so it ends what runs from there, and Windows tells everything in
    // the same terminal to stop with it (a script that called this one): so
    // nothing of ours is there any more when it comes to that.
    let in_its_way = cfg!(windows) && *selfupdate::my_way() == UpdateWay::Itself;
    let code = watch(server, &version, before, in_its_way).await?;
    if in_its_way {
        return Ok(code);
    }
    // This program may be another file than the server's.
    let here = Here::new(&paths.data_dir, Role::Server);
    if code == 0 && !here.replaced() {
        alone(paths, false, true).await?;
    }
    Ok(code)
}

/// Say how it goes until the server says how it went, or (`until_setup`)
/// until the setup is at work.
async fn watch(
    server: &Backend,
    version: &str,
    before: Option<u64>,
    until_setup: bool,
) -> Result<i32> {
    let until = Instant::now() + PATIENCE;
    let mut line = Line::new();
    let mut runs = false;
    while Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(400)).await;
        let asked = tokio::time::timeout(
            Duration::from_secs(5),
            server.call_as::<UpdateStatus>(Request::GetUpdates),
        );
        let asked = asked.await;
        let at_work = match &asked {
            Ok(Ok(st)) => st
                .step
                .as_ref()
                .is_some_and(|s| s.stage == UpdateStage::Restarting),
            // It has stopped for it. (One that only takes its time hasn't.)
            Ok(Err(_)) => true,
            Err(_) => false,
        };
        if until_setup && at_work {
            line.end();
            println!("{SETUP_RUNS}");
            return Ok(0);
        }
        let Ok(Ok(st)) = asked else {
            line.say("Tessera starts again…", None);
            continue;
        };
        if let Some(last) = st.last.as_ref().filter(|l| Some(l.at) != before) {
            line.end();
            if last.ok {
                println!("Tessera {} runs.", last.version);
                return Ok(0);
            }
            println!("{}", last.message);
            return Ok(1);
        }
        match &st.step {
            Some(s) => match s.stage {
                UpdateStage::Downloading => line.say("Downloading", s.percent),
                UpdateStage::Waiting => line.say("Letting what runs come to an end…", None),
                UpdateStage::Restarting => line.say("Tessera starts again…", None),
            },
            None if st.current == version && !runs => {
                runs = true;
                line.say(
                    &format!("Tessera {version} started; making sure it stays…"),
                    None,
                );
            }
            None => {}
        }
    }
    line.end();
    bail!("the server didn't come back in time; see `tessera service status`")
}

// ── No server here ───────────────────────────────────────────────────────

async fn alone(paths: &Paths, check: bool, yes: bool) -> Result<i32> {
    let source = Source::current()?;
    let found: Signed = tessera_release::latest(&source).await?;
    if let Some(old) =
        selfupdate::known(&paths.data_dir).and_then(|known| selfupdate::older(&known, &found))
    {
        bail!("{old}");
    }
    let r = &found.release;
    if !newer(&r.version, CURRENT) {
        println!("Tessera {CURRENT} is the newest version.");
        return Ok(0);
    }
    if !yes {
        print_new(&r.version, &r.date, &r.notes);
    }
    #[cfg_attr(windows, allow(unused_mut))]
    let mut here = Here::new(&paths.data_dir, Role::Server);
    // With `sudo` nothing of the administrator's is to be left in the user's
    // data: a folder of its own beside the program, where only they can put
    // one. (Where a user can too, it is the user's to update.)
    #[cfg(unix)]
    let sudo = is_root();
    #[cfg(unix)]
    if sudo {
        if let Some(owner) = whose(&here.program) {
            println!(
                "Tessera's program is in {owner}'s folder here. Run `tessera update` as {owner}, without sudo."
            );
            return Ok(1);
        }
        here.dir = here.program.with_file_name(".tessera-update");
    }
    if let UpdateWay::ByHand { why, command, .. } = selfupdate::my_way() {
        println!("{why}");
        if let Some(c) = command {
            println!("Run: {c}");
        }
        return Ok(if check { THERE_IS_ONE } else { 1 });
    }
    if check {
        return Ok(THERE_IS_ONE);
    }
    if !agreed(yes, "Install it now?") {
        return Ok(0);
    }
    let mut line = Line::new();
    line.say("Downloading", Some(0));
    let on_way = |p| line.say("Downloading", Some(p));
    #[cfg(windows)]
    {
        let done = selfupdate::windows::fetch(&source, &found, &here, on_way).await;
        line.end();
        let done = done
            .and_then(|setup| selfupdate::windows::start(&here, &setup, &r.version, false, false));
        // This program is one of those that the setup replaces.
        println!(
            "{}",
            match &done {
                Ok(_) => SETUP_RUNS,
                Err(why) => why.message.as_str(),
            }
        );
        Ok(i32::from(done.is_err()))
    }
    #[cfg(not(windows))]
    {
        let ready = selfupdate::prepare(&source, &found, &here, on_way).await;
        let done = ready.and_then(|ready| selfupdate::install(&here, &ready));
        here.tidy();
        if sudo {
            let _ = std::fs::remove_dir_all(&here.dir);
        }
        line.end();
        if let Err(why) = done {
            println!("{}", why.message);
            return Ok(1);
        }
        println!(
            "Tessera {} is installed in {}.",
            r.version,
            here.program.display()
        );
        Ok(0)
    }
}

#[cfg(unix)]
fn is_root() -> bool {
    // SAFETY: no arguments, can't fail.
    unsafe { libc::geteuid() == 0 }
}

/// The user other than the administrator whose folder the program is in.
#[cfg(unix)]
fn whose(program: &std::path::Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let uid = std::fs::metadata(program.parent()?).ok()?.uid();
    if uid == 0 {
        return None;
    }
    let names = std::fs::read_to_string("/etc/passwd").unwrap_or_default();
    let name = names.lines().find_map(|l| {
        let mut words = l.split(':');
        let name = words.next()?;
        (words.nth(1)? == uid.to_string()).then(|| name.to_string())
    });
    Some(name.unwrap_or_else(|| format!("user {uid}")))
}
