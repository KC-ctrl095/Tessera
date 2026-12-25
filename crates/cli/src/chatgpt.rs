//! Signing in to ChatGPT from a terminal: in the browser of this computer
//! when it has one, which leads back to a port here (`tessera-signin`), else
//! with a code in any browser. The server keeps the attempt either way.
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Result, bail};
use tessera_proto::*;
use tessera_signin::{Said, WayBack, may_open, same_state, state_in};
use tokio::task::JoinSet;

use crate::backend::Backend;

/// What the person does next.
pub enum Step {
    Browser { url: String },
    Code { code: String, url: String },
}

/// A sign-in the person is at.
pub struct Going {
    backend: Backend,
    now: SignIn,
    /// Waits for the browser; ends with this.
    back: JoinSet<Said>,
    heard: Arc<AtomicBool>,
}

fn older_server(e: &ApiError) -> bool {
    e.code == ErrorCode::BadRequest && e.message.contains("unknown variant")
}

/// A browser of this computer that the person at this terminal sees.
pub fn has_browser() -> bool {
    let set = |name: &str| std::env::var_os(name).is_some_and(|v| !v.is_empty());
    if set("SSH_CONNECTION") || set("SSH_TTY") {
        return false;
    }
    cfg!(any(windows, target_os = "macos")) || set("DISPLAY") || set("WAYLAND_DISPLAY")
}

pub async fn open_browser(url: &str) -> bool {
    let mut open = if cfg!(windows) {
        let mut c = Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    } else if cfg!(target_os = "macos") {
        Command::new("open")
    } else {
        Command::new("xdg-open")
    };
    open.arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let Ok(mut child) = open.spawn() else {
        return false;
    };
    // It says at once when there is nothing to open it with; some stay for
    // as long as the browser does.
    for _ in 0..15 {
        if let Ok(Some(status)) = child.try_wait() {
            return status.success();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    true
}

/// Begin it. `by_code`: not in a browser here.
pub async fn begin(backend: &Backend, by_code: bool) -> Result<(Step, Going)> {
    let start = |way: &str, port: Option<u16>, id: Option<String>| Request::StartSignIn {
        provider: tessera_core::auth::CODEX_PROVIDER.into(),
        way: way.into(),
        port,
        here: false,
        id,
    };
    let mut going = Going {
        backend: backend.clone(),
        now: SignIn::default(),
        back: JoinSet::new(),
        heard: Arc::default(),
    };
    if !by_code
        && has_browser()
        && let Ok(way) = WayBack::listen().await
    {
        match backend
            .call_as::<SignIn>(start("browser", Some(way.port()), None))
            .await
        {
            Ok(s) => {
                let url = s.url.clone().unwrap_or_default();
                going.now = s;
                if may_open(&url) && open_browser(&url).await {
                    going.listen(way, state_in(&url));
                    return Ok((Step::Browser { url }, going));
                }
            }
            Err(e) if older_server(&e) => {}
            Err(e) => bail!("{}", e.message),
        }
    }
    let id = Some(going.now.id.clone()).filter(|id| !id.is_empty());
    going.now = match backend.call_as::<SignIn>(start("code", None, id)).await {
        Ok(s) => s,
        Err(e) if older_server(&e) => {
            let old: OAuthStart = backend
                .call_as(Request::StartOauth {
                    provider: tessera_core::auth::CODEX_PROVIDER.into(),
                })
                .await?;
            SignIn {
                state: "waiting".into(),
                code: old.user_code,
                code_url: Some(old.url),
                ..SignIn::default()
            }
        }
        Err(e) => bail!("{}", e.message),
    };
    match (going.now.code.clone(), going.now.code_url.clone()) {
        (Some(code), Some(url)) => Ok((Step::Code { code, url }, going)),
        _ => bail!("{}", why_not(&going.now)),
    }
}

fn why_not(s: &SignIn) -> String {
    match (&s.message, s.why.as_deref()) {
        (Some(message), _) => message.clone(),
        (None, Some("replaced")) => "Continued on another device.".into(),
        (None, _) => "Tessera restarted. Try again.".into(),
    }
}

/// "Signed in as ann@example.com · Plus".
pub fn done(s: &SignIn) -> String {
    let who = s.account.as_ref().map(|a| format!(" as {a}"));
    let plan = s.plan.as_ref().map(|p| {
        let mut letters = p.chars();
        let first = letters.next().map(|c| c.to_ascii_uppercase());
        format!(" · {}{}", first.unwrap_or_default(), letters.as_str())
    });
    let same = s.same_as.as_ref().map(|name| {
        format!(
            ". That is the same ChatGPT account as “{name}”: they share one plan and its limits"
        )
    });
    format!(
        "Signed in{}{}{}",
        who.unwrap_or_default(),
        plan.unwrap_or_default(),
        same.unwrap_or_default()
    )
}

impl Going {
    fn listen(&mut self, way: WayBack, state: String) {
        let (backend, id, heard) = (
            self.backend.clone(),
            self.now.id.clone(),
            self.heard.clone(),
        );
        self.back.spawn(async move {
            way.serve(None, |answer| {
                let (backend, id) = (backend.clone(), id.clone());
                let mine = same_state(&state_in(&answer), &state);
                if mine {
                    heard.store(true, Ordering::Release);
                }
                async move {
                    if !mine {
                        return Said::NotThis;
                    }
                    let ask = Request::AnswerSignIn { id, answer };
                    match backend.call_as::<SignIn>(ask).await {
                        Ok(s) if s.state == "signed_in" => Said::SignedIn,
                        Ok(s) if s.state == "failed" => Said::Failed(s.message.unwrap_or_default()),
                        Ok(s) if s.state == "gone" => Said::NotThis,
                        Ok(_) => Said::GoesOn,
                        Err(e) => Said::Failed(e.message),
                    }
                }
            })
            .await
        });
    }

    /// For whoever stops waiting: the port is free and the server forgets it.
    pub fn id(&self) -> String {
        self.now.id.clone()
    }

    /// Until the person is through, or it ended another way.
    pub async fn wait(mut self) -> Result<SignIn> {
        loop {
            tokio::time::sleep(Duration::from_millis(1200)).await;
            if self.now.id.is_empty() {
                // An older server: it tells the end only by the account.
                let all: Vec<ProviderInfo> = self
                    .backend
                    .call_as(Request::ListProviders { refresh: false })
                    .await?;
                let mine = all
                    .into_iter()
                    .find(|p| p.id == tessera_core::auth::CODEX_PROVIDER && p.authenticated);
                if let Some(p) = mine {
                    return Ok(SignIn {
                        account: p.account,
                        ..self.now
                    });
                }
                continue;
            }
            let ask = Request::GetSignIn {
                id: self.now.id.clone(),
            };
            // (Away for a moment: the server goes on with it.)
            let Ok(now) = self.backend.call_as::<SignIn>(ask).await else {
                continue;
            };
            if matches!(now.state.as_str(), "waiting" | "finishing") {
                continue;
            }
            if self.heard.load(Ordering::Acquire) {
                // The page in the browser is written to its end first.
                let _ = tokio::time::timeout(Duration::from_secs(2), self.back.join_next()).await;
            }
            if now.state == "signed_in" {
                return Ok(now);
            }
            bail!("{}", why_not(&now));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_says_who_and_which_plan() {
        let s = SignIn {
            account: Some("ann@example.com".into()),
            plan: Some("plus".into()),
            ..SignIn::default()
        };
        assert_eq!(done(&s), "Signed in as ann@example.com · Plus");
        assert_eq!(done(&SignIn::default()), "Signed in");
    }
}
