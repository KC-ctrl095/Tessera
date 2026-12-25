//! Installing Claude Code on this server and signing it in, from whatever
//! device the person has in their hand (`claude_setup`).
//!
//! Tessera has no Claude sign-in of its own, and Anthropic allows none. What
//! runs here is Anthropic's: their installer as published, and the unmodified
//! `claude auth login` of the person's own Claude Code
//! (`claude_code::setup_program` knows these two and nothing else). The
//! device shows that program's own terminal as it is, and what the person
//! types goes to that program.
//!
//! This is not a terminal on the server: a device says which of the two and
//! for which account, never a command, an argument or a variable. So it needs
//! no terminal right, only what entering a provider's key needs (a paired
//! device's own connection), and works with terminals turned off. Never for
//! machines, chats, tools or jobs.
//!
//! Nothing of it is kept: not in the terminals' record, no file, no log, no
//! event but to the connection that shows it. While it runs, its last few
//! kilobytes of screen are held in memory, so that a phone that went to the
//! browser finds it again. Afterwards `claude auth status` is all that is
//! asked.

use std::time::Duration;

use super::terminals::TermConn;
use super::*;
use crate::claude_code as cc;
use crate::terminal::{self, Closed, Host, Limits, Opening};

/// The ids of these terminals start with it (others with `t`).
const PREFIX: &str = "claude-";
/// A sign-in waits this long for a device that went away (the person is on
/// Anthropic's page, looks for a code in their mail …) or does nothing.
const SIGN_IN: Duration = Duration::from_secs(20 * 60);
/// A download over a slow line, which goes on without the device.
const INSTALL: Duration = Duration::from_secs(2 * 3600);
/// What a device that comes back is shown again of the screen.
const KEEP: usize = 16 << 10;

/// The one that runs.
struct Run {
    terminal: String,
    provider: String,
    step: ClaudeStep,
}

pub(super) struct ClaudeSetup {
    host: Host,
    run: Mutex<Option<Run>>,
    /// Held while one takes the place of another.
    starting: Mutex<()>,
}

fn limits(step: ClaudeStep) -> Limits {
    let wait = match step {
        ClaudeStep::SignIn => SIGN_IN,
        ClaudeStep::Install | ClaudeStep::Update => INSTALL,
    };
    Limits {
        max_open: 1,
        max_total: 1,
        idle: wait,
        idle_unknown: wait,
        // (It may have opened a browser of this computer, which stays.)
        idle_busy: Some(wait),
        grace: wait,
        after: wait,
        keep: KEEP,
        ..Limits::default()
    }
}

impl ClaudeSetup {
    pub(super) fn new(me: Weak<Inner>) -> Self {
        let on_close = Arc::new(move |c: &Closed| {
            if let Some(e) = me.upgrade() {
                e.claude_setup_ended(c);
            }
        });
        Self {
            host: Host::new(limits(ClaudeStep::SignIn), on_close),
            run: Mutex::new(None),
            starting: Mutex::new(()),
        }
    }

    /// What runs for `device` and the account `provider`.
    pub(super) fn running(&self, device: &str, provider: &str) -> Option<ClaudeSetupRun> {
        let open = self.host.list(Some(device));
        let run = self.run.lock();
        run.as_ref()
            .filter(|r| r.provider == provider && open.iter().any(|i| i.id == r.terminal))
            .map(|r| ClaudeSetupRun {
                step: r.step,
                terminal: r.terminal.clone(),
            })
    }

    /// The device was signed out.
    pub(super) fn close_owner(&self, device: &str, why: &str) {
        self.host.close_owner(device, why);
    }

    /// A connection went away: what it showed waits for its device.
    pub(super) fn detach_conn(&self, conn: u64) {
        self.host.detach_conn(conn);
    }

    pub(super) fn shutdown(&self) {
        self.host.close_all("the server stopped");
    }
}

/// A request that belongs here: starting one, or a terminal request about one.
pub(super) fn is_for_claude_setup(req: &Request) -> bool {
    match req {
        Request::ClaudeSetup { .. } => true,
        Request::TerminalAttach { id, .. }
        | Request::TerminalDetach { id }
        | Request::TerminalInput { id, .. }
        | Request::TerminalResize { id, .. }
        | Request::TerminalAck { id, .. }
        | Request::TerminalClose { id } => id.starts_with(PREFIX),
        _ => false,
    }
}

impl Inner {
    pub(super) async fn claude_setup_request(
        self: &Arc<Self>,
        req: Request,
        conn: &TermConn,
    ) -> ApiResult {
        let (host, device) = (&self.claude_setup.host, conn.device());
        let gone = |why: String| ApiError::new(ErrorCode::NotFound, why);
        let shown = |i: terminal::Info| TerminalInfo {
            id: i.id,
            machine: None,
            place: i.place,
            sandboxed: false,
            shell: i.shell,
            started_at: i.started_at,
            // (The person sees it: it is what they opened.)
            runs: None,
        };
        match req {
            Request::ClaudeSetup {
                step,
                provider,
                cols,
                rows,
            } => {
                let provider = provider.unwrap_or_else(|| cc::PROVIDER.into());
                let account = self.claude_account(&provider)?;
                let d = match self.providers.claude_code(&account.key()) {
                    Some(d) if d.path.as_ref().is_some_and(|p| p.is_file()) => d,
                    _ => self.claude_code_detect(&account).await,
                };
                let start = cc::setup_program(step, &d, &account, (cols, rows)).map_err(bad)?;
                to_value(shown(self.claude_setup_start(conn, step, provider, start)?))
            }
            Request::TerminalAttach { id, cols, rows } => to_value(shown(
                host.attach(&id, device, conn.sink(), Some((cols, rows)))
                    .map_err(gone)?,
            )),
            Request::TerminalDetach { id } => to_value(host.detach(&id, device).map_err(gone)?),
            Request::TerminalInput { id, data } => {
                to_value(host.type_in(&id, device, data.as_bytes()).map_err(bad)?)
            }
            Request::TerminalResize { id, cols, rows } => {
                to_value(host.resize(&id, device, cols, rows).map_err(gone)?)
            }
            Request::TerminalAck { id, upto } => {
                to_value(host.ack(&id, device, upto).map_err(gone)?)
            }
            Request::TerminalClose { id } => {
                to_value(host.close(&id, device, "closed").map_err(gone)?)
            }
            _ => Err(bad("not a request about Claude Code's setup")),
        }
    }

    fn claude_setup_start(
        &self,
        conn: &TermConn,
        step: ClaudeStep,
        provider: String,
        start: crate::pty::Start,
    ) -> Result<terminal::Info, ApiError> {
        let setup = &self.claude_setup;
        let _one = setup.starting.lock();
        // One at a time, and the newest counts: a phone put away with its
        // sign-in open must not keep the person from doing it elsewhere.
        for old in setup.host.list(None) {
            let why = if old.owner == conn.device() {
                "started again"
            } else {
                "continued on another device"
            };
            let _ = setup.host.close(&old.id, &old.owner, why);
        }
        setup.host.set_limits(limits(step));
        let id = format!("{PREFIX}{}", crate::util::random_token(16));
        *setup.run.lock() = Some(Run {
            terminal: id.clone(),
            provider,
            step,
        });
        let opening = Opening {
            id,
            owner: conn.device().into(),
            owner_name: String::new(),
            place: crate::node::hostname(),
            sandboxed: false,
            start,
        };
        setup.host.open(opening, conn.sink()).map_err(|e| {
            *setup.run.lock() = None;
            bad(e)
        })
    }

    /// One ended. When its program did so by itself, Claude Code is asked
    /// how things stand now, also when no device is there to ask.
    fn claude_setup_ended(self: Arc<Self>, c: &Closed) {
        let run = {
            let mut run = self.claude_setup.run.lock();
            if run.as_ref().is_none_or(|r| r.terminal != c.id) {
                return;
            }
            run.take()
        };
        let Some(run) = run.filter(|_| c.code.is_some()) else {
            return;
        };
        tokio::spawn(async move {
            // The device that showed it asks at once; this is for when it is gone.
            tokio::time::sleep(Duration::from_secs(3)).await;
            if let Ok(account) = self.claude_account(&run.provider)
                && self
                    .providers
                    .claim_claude_check(&account.key(), Duration::from_secs(3))
            {
                self.claude_code_detect(&account).await;
            }
        });
    }
}
