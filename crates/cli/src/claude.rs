//! Claude Code from a terminal on the server's computer: Anthropic's own
//! installer and Claude Code's own sign-in, run right here with this
//! terminal, exactly as if the user had typed them. Tessera sees nothing of
//! it, and asks `claude auth status` afterwards.

use std::io::IsTerminal as _;
use std::process::Command;

use anyhow::{Result, bail};
use tessera_core::claude_code as cc;
use tessera_proto::{ClaudeCodeInfo, ClaudeStep, Request};

use crate::backend::Backend;

/// Anthropic's installer (it brings an older Claude Code up to date too).
/// False: it didn't finish; its own words are on the screen.
pub fn install() -> bool {
    cc::installer().is_ok_and(|(program, args)| {
        Command::new(program)
            .args(args)
            .status()
            .is_ok_and(|s| s.success())
    })
}

/// The unmodified `claude auth login` of the server's usual account.
pub fn sign_in(info: &ClaudeCodeInfo) -> bool {
    Command::new(info.command.as_deref().unwrap_or("claude"))
        .args(["auth", "login"])
        .status()
        .is_ok_and(|s| s.success())
}

/// What is missing (a server from before it said so knows only the two).
pub fn next(info: &ClaudeCodeInfo) -> Option<ClaudeStep> {
    info.next.or(match (info.installed, info.signed_in) {
        (false, _) => Some(ClaudeStep::Install),
        (_, false) => Some(ClaudeStep::SignIn),
        _ => None,
    })
}

/// `tessera login claude`.
pub async fn login(backend: &Backend) -> Result<()> {
    let here = !matches!(backend, Backend::Remote { local: false, .. });
    let asked = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    let mut did = None;
    loop {
        let info: ClaudeCodeInfo = backend
            .call_as(Request::ClaudeCodeStatus {
                refresh: true,
                provider: None,
            })
            .await?;
        // On another computer, or with nobody at the keyboard: what to do there.
        let Some(step) = next(&info).filter(|_| here && asked) else {
            println!("{}", info.hint);
            return Ok(());
        };
        if did == Some(step) {
            bail!("{}", info.hint);
        }
        did = Some(step);
        let done = match step {
            ClaudeStep::SignIn => sign_in(&info),
            ClaudeStep::Install | ClaudeStep::Update => {
                if let Some(why) = info.blocked {
                    bail!("{why}");
                }
                let what = if step == ClaudeStep::Install {
                    "Claude Code isn't installed on this computer yet. Install it now with Anthropic's installer?"
                } else {
                    "This Claude Code is too old. Bring it up to date with Anthropic's installer?"
                };
                if !crate::node::confirm(what, true) {
                    println!("By hand: {}", cc::INSTALL);
                    return Ok(());
                }
                install()
            }
        };
        println!();
        if !done && step != ClaudeStep::SignIn {
            bail!("The installer didn't finish. What it said stands above.");
        }
    }
}
