//! Signing in to a ChatGPT account.
//!
//! One attempt per account, held here until the person is back from OpenAI's
//! page: waiting, finishing, signed in, failed (and why) or gone. A newer one
//! silently takes the place of an older one. Only the device that began it is
//! told of it, and only when it asks: nothing is sent around. An attempt has
//! up to two ways, and whichever comes first counts:
//!
//! · the page: OpenAI's sign-in page leads back to a port of the device it was
//!   opened on (`tessera-signin`), and that device hands on what came back;
//! · the code: typed in on any device, asked about from here.
//!
//! Both end with a code that only the verifier kept here turns into tokens.
use super::*;
use crate::auth::{DeviceAnswer, DeviceCode, PendingPage, PendingSignIn, Tokens};
use std::time::Duration;
use tessera_proto::SignIn;
use tessera_signin::{PORTS, Said, WayBack, same_state};

/// As long as OpenAI's codes are good: time to find a password, or a mail.
const PATIENCE_MS: u64 = 15 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Why {
    Expired,
    Cancelled,
    /// OpenAI turned the account away and didn't say why.
    NoAccess,
    /// …because its workspace doesn't allow it.
    NoEntitlement,
    /// …because its plan doesn't include it.
    NoPlan,
    NoCodes,
    Offline,
    Refused,
    NotSaved,
}

impl Why {
    fn word(self) -> &'static str {
        match self {
            Self::Expired => "expired",
            Self::Cancelled => "cancelled",
            Self::NoAccess | Self::NoEntitlement => "no_access",
            Self::NoPlan => "no_plan",
            Self::NoCodes => "no_codes",
            Self::Offline => "offline",
            Self::Refused => "refused",
            Self::NotSaved => "not_saved",
        }
    }

    /// What OpenAI answered to a login it had just given out. Only its own
    /// words name a reason, never a guess from the account.
    fn turned_away(e: &crate::llm::LlmError) -> Option<Self> {
        if e.message.contains(crate::auth::NOT_IN_PLAN) {
            return Some(Self::NoPlan);
        }
        if !matches!(e.http_status, Some(401 | 403)) {
            return None;
        }
        Some(if e.message.contains("missing_codex_entitlement") {
            Self::NoEntitlement
        } else {
            Self::NoAccess
        })
    }

    fn says(self) -> &'static str {
        match self {
            Self::Expired => "The sign-in took too long.",
            Self::Cancelled => "The sign-in was cancelled on OpenAI's page.",
            Self::NoAccess => "This ChatGPT account can't be used here. OpenAI turned it away.",
            Self::NoEntitlement => {
                "This ChatGPT account can't be used here. An administrator of your work or school account has to allow Codex first."
            }
            Self::NoPlan => "This ChatGPT plan can't be used here. It takes Plus or a higher plan.",
            Self::NoCodes => "OpenAI gives out no codes right now.",
            Self::Offline => "OpenAI doesn't answer. Is the computer running Tessera online?",
            Self::Refused => "OpenAI didn't accept the sign-in.",
            Self::NotSaved => "Tessera couldn't save the sign-in. Is its disk full?",
        }
    }
}

#[derive(Debug, Clone)]
enum Stage {
    Waiting,
    Finishing,
    SignedIn {
        account: Option<String>,
        plan: Option<String>,
        same_as: Option<String>,
    },
    Failed(Why),
}

struct Attempt {
    pending: PendingSignIn,
    stage: Stage,
    /// Ends all of it.
    end: CancellationToken,
    /// Ends the asking about the present code (and the clock).
    asking: CancellationToken,
}

impl Attempt {
    fn new(pending: PendingSignIn) -> Self {
        let end = CancellationToken::new();
        Self {
            pending,
            stage: Stage::Waiting,
            asking: end.child_token(),
            end,
        }
    }

    fn shown(&self, provider: &str, base: &str) -> SignIn {
        let mut out = SignIn {
            id: self.pending.id.clone(),
            provider: provider.into(),
            ..Default::default()
        };
        match &self.stage {
            Stage::Waiting | Stage::Finishing => {
                let waits = matches!(self.stage, Stage::Waiting);
                out.state = if waits { "waiting" } else { "finishing" }.into();
                out.url = self
                    .pending
                    .page
                    .as_ref()
                    .map(|p| crate::auth::codex_page(base, p));
                if let Some(c) = &self.pending.code {
                    out.code = Some(c.user_code.clone());
                    out.code_url = Some(crate::auth::device_page(base));
                }
                let until = self
                    .pending
                    .code
                    .as_ref()
                    .map_or(self.pending.until, |c| c.until);
                out.left_ms = until.saturating_sub(now_ms());
            }
            Stage::SignedIn {
                account,
                plan,
                same_as,
            } => {
                out.state = "signed_in".into();
                out.account = account.clone();
                out.plan = plan.clone();
                out.same_as = same_as.clone();
            }
            Stage::Failed(why) => failed(&mut out, *why),
        }
        out
    }
}

fn failed(out: &mut SignIn, why: Why) {
    out.state = "failed".into();
    out.why = Some(why.word().into());
    out.message = Some(why.says().into());
}

fn gone(id: &str) -> SignIn {
    SignIn {
        id: id.into(),
        state: "gone".into(),
        ..Default::default()
    }
}

/// The attempts, by the account they are for.
#[derive(Default)]
pub(super) struct SignIns(Mutex<HashMap<String, Attempt>>, Mutex<Replaced>);

/// The last few attempts whose place another one took (id and device).
type Replaced = std::collections::VecDeque<(String, Option<String>)>;

/// How a device wants to sign in.
pub(super) struct Wanted {
    pub way: String,
    pub port: Option<u16>,
    pub here: bool,
    pub id: Option<String>,
}

impl Inner {
    /// Only ChatGPT accounts sign in here.
    async fn may_sign_in(&self, provider: &str) -> Result<(), ApiError> {
        let kind = self.providers.kind_of(provider);
        if provider == crate::claude_code::PROVIDER || kind == Some(ProviderKind::ClaudeCode) {
            // Signing in is Claude Code's own business, never Tessera's.
            return Err(bad(self
                .claude_code_status(true, Some(provider), None)
                .await?
                .hint));
        }
        if !(provider == CODEX_PROVIDER || kind == Some(ProviderKind::OpenaiCodex)) {
            return Err(bad(format!("`{provider}` does not use browser sign-in")));
        }
        Ok(())
    }

    pub(super) async fn start_sign_in(
        self: &Arc<Self>,
        provider: &str,
        wanted: Wanted,
        device: Option<&str>,
    ) -> Result<SignIn, ApiError> {
        self.may_sign_in(provider).await?;
        if wanted.way != "browser" {
            return Ok(self
                .sign_in_by_code(provider, wanted.id, device, false)
                .await);
        }
        let port = wanted.port.unwrap_or(PORTS[0]);
        if !PORTS.contains(&port) {
            return Err(bad("OpenAI doesn't lead back to that port"));
        }
        let listens = if wanted.here {
            // An earlier attempt of ours may still hold the port.
            self.end_sign_in(provider, None);
            match WayBack::listen().await {
                Ok(way) => Some(way),
                // Something else holds both (OpenAI's own program, signing in).
                Err(_) => return Ok(self.sign_in_by_code(provider, None, device, false).await),
            }
        } else {
            None
        };
        // The account the browser is signed in to was just turned away.
        let turned_away = self.sign_ins.0.lock().get(provider).is_some_and(|a| {
            let Stage::Failed(why) = a.stage else {
                return false;
            };
            matches!(why, Why::NoAccess | Why::NoEntitlement | Why::NoPlan)
        });
        let attempt = Attempt::new(PendingSignIn {
            id: crate::auth::random_secret(16),
            device: device.map(str::to_string),
            until: now_ms() + PATIENCE_MS,
            old: false,
            page: Some(PendingPage {
                state: crate::auth::random_secret(32),
                verifier: crate::auth::random_secret(64),
                port: listens.as_ref().map_or(port, WayBack::port),
                here: wanted.here,
                another: turned_away
                    || self.providers.configs().iter().any(|c| {
                        c.kind == ProviderKind::OpenaiCodex
                            && c.id != provider
                            && self.auth.get(&c.id).is_some()
                    }),
            }),
            code: None,
        });
        let shown = attempt.shown(provider, self.auth.sign_in_base());
        self.put_sign_in(provider, attempt);
        if let Some(way) = listens {
            self.listen_for_sign_in(provider, &shown.id, way);
        }
        Ok(shown)
    }

    /// A code for a new attempt, or one more for the attempt `id`.
    async fn sign_in_by_code(
        self: &Arc<Self>,
        provider: &str,
        id: Option<String>,
        device: Option<&str>,
        old: bool,
    ) -> SignIn {
        let http = self.providers.http().clone();
        let base = self.auth.sign_in_base().to_string();
        let got = crate::auth::codex_device_start(&http, &base).await;
        let mut all = self.sign_ins.0.lock();
        let same = all.get_mut(provider).filter(|a| {
            Some(&a.pending.id) == id.as_ref()
                && a.pending.device.as_deref() == device
                && matches!(a.stage, Stage::Waiting)
        });
        let why = match got {
            Ok(Some(code)) => {
                let until = code.until;
                if let Some(a) = same {
                    a.pending.code = Some(code);
                    a.pending.until = until;
                    a.asking.cancel();
                    a.asking = a.end.child_token();
                    self.auth.keep_sign_in(provider, Some(a.pending.clone()));
                    self.tend_sign_in(provider, a);
                    return a.shown(provider, &base);
                }
                drop(all);
                let attempt = Attempt::new(PendingSignIn {
                    id: crate::auth::random_secret(16),
                    device: device.map(str::to_string),
                    until,
                    old,
                    page: None,
                    code: Some(code),
                });
                let shown = attempt.shown(provider, &base);
                self.put_sign_in(provider, attempt);
                return shown;
            }
            Ok(None) => Why::NoCodes,
            Err(e) => {
                tracing::warn!("asking OpenAI for a sign-in code: {e:#}");
                Why::Offline
            }
        };
        if let Some(a) = same {
            a.end.cancel();
            a.stage = Stage::Failed(why);
            self.auth.keep_sign_in(provider, None);
            return a.shown(provider, &base);
        }
        let mut out = gone(id.as_deref().unwrap_or_default());
        out.provider = provider.into();
        failed(&mut out, why);
        out
    }

    /// The way older apps begin it: always by code.
    pub(super) async fn start_oauth(
        self: &Arc<Self>,
        provider: &str,
        device: Option<&str>,
    ) -> Result<OAuthStart, ApiError> {
        self.may_sign_in(provider).await?;
        let s = self.sign_in_by_code(provider, None, device, true).await;
        let (Some(code), Some(url)) = (s.code, s.code_url) else {
            return Err(ApiError::new(
                ErrorCode::Provider,
                s.message.unwrap_or_default(),
            ));
        };
        Ok(OAuthStart {
            instructions: format!(
                "Open {url} on any device, sign in to ChatGPT, and enter the code {code}. This finishes automatically."
            ),
            url,
            auto_complete: true,
            user_code: Some(code),
        })
    }

    /// This one counts from now on.
    fn put_sign_in(self: &Arc<Self>, provider: &str, attempt: Attempt) {
        let mut all = self.sign_ins.0.lock();
        // Its device was signed out in between, or while Tessera wasn't
        // running: whoever holds it now could sign in with their own account.
        if !self.lets_in(attempt.pending.device.as_deref()) {
            if !all.contains_key(provider) {
                self.auth.keep_sign_in(provider, None);
            }
            return;
        }
        self.auth
            .keep_sign_in(provider, Some(attempt.pending.clone()));
        self.tend_sign_in(provider, &attempt);
        if let Some(older) = all.insert(provider.to_string(), attempt) {
            older.end.cancel();
            let mut replaced = self.sign_ins.1.lock();
            replaced.truncate(15);
            replaced.push_front((older.pending.id, older.pending.device));
        }
    }

    /// Forget the attempt for `provider` (`id`: only that one).
    pub(super) fn end_sign_in(&self, provider: &str, id: Option<&str>) {
        let mut all = self.sign_ins.0.lock();
        if all
            .get(provider)
            .is_some_and(|a| id.is_none_or(|id| a.pending.id == id))
            && let Some(a) = all.remove(provider)
        {
            a.end.cancel();
            self.auth.keep_sign_in(provider, None);
        }
    }

    /// Whether `device` may (still) use this server; `None` is the server's
    /// own computer.
    fn lets_in(&self, device: Option<&str>) -> bool {
        let browsers = self.config.read().server.web_access;
        device.is_none_or(|id| self.store.lets_in(id, browsers).unwrap_or(false))
    }

    /// `device` was signed out: what it began ends with it.
    pub(super) fn end_sign_ins_of(&self, device: &str) {
        let mut all = self.sign_ins.0.lock();
        all.retain(|provider, a| {
            let stays = a.pending.device.as_deref() != Some(device);
            if !stays {
                a.end.cancel();
                self.auth.keep_sign_in(provider, None);
            }
            stays
        });
    }

    /// The account the attempt `id` of this device is for.
    fn sign_in_of(&self, id: &str, device: Option<&str>) -> Option<String> {
        let all = self.sign_ins.0.lock();
        all.iter()
            .find(|(_, a)| a.pending.id == id && a.pending.device.as_deref() == device)
            .map(|(provider, _)| provider.clone())
    }

    pub(super) fn get_sign_in(&self, id: &str, device: Option<&str>) -> SignIn {
        let Some(provider) = self.sign_in_of(id, device) else {
            let mut out = gone(id);
            let replaced = self.sign_ins.1.lock();
            if replaced
                .iter()
                .any(|(i, d)| i == id && d.as_deref() == device)
            {
                out.why = Some("replaced".into());
            }
            return out;
        };
        match self.sign_ins.0.lock().get(&provider) {
            Some(a) if a.pending.id == id => a.shown(&provider, self.auth.sign_in_base()),
            _ => gone(id),
        }
    }

    pub(super) fn cancel_sign_in(&self, id: &str, device: Option<&str>) {
        if let Some(provider) = self.sign_in_of(id, device) {
            self.end_sign_in(&provider, Some(id));
        }
    }

    /// What OpenAI's page came back with.
    pub(super) async fn answer_sign_in(
        self: &Arc<Self>,
        id: &str,
        answer: &str,
        device: Option<&str>,
    ) -> Result<SignIn, ApiError> {
        let Some(provider) = self.sign_in_of(id, device) else {
            return Ok(gone(id));
        };
        let answer = answer.trim();
        let query = answer.split_once('?').map_or(answer, |(_, q)| q);
        let query = query.split('#').next().unwrap_or_default();
        let said: HashMap<String, String> = url::form_urlencoded::parse(query.as_bytes())
            .into_owned()
            .collect();
        let of = |name: &str| said.get(name).map(String::as_str).unwrap_or_default();
        let page = {
            let all = self.sign_ins.0.lock();
            let page = all
                .get(&provider)
                .filter(|a| a.pending.id == id)
                .and_then(|a| a.pending.page.clone());
            // Before anything else is believed of it: any page and any
            // program on that computer can call the address.
            match page {
                Some(p) if same_state(of("state"), &p.state) => p,
                _ => return Err(bad("That address belongs to another sign-in.")),
            }
        };
        let error = of("error");
        let why = if !error.is_empty() {
            let more = of("error_description").to_ascii_lowercase();
            tracing::warn!("ChatGPT sign-in came back without a code");
            Some(match error {
                "access_denied" if more.contains("missing_codex_entitlement") => Why::NoEntitlement,
                "access_denied" => Why::Cancelled,
                _ => Why::Refused,
            })
        } else {
            of("code").is_empty().then_some(Why::Refused)
        };
        if let Some(why) = why {
            self.fail_sign_in(&provider, id, why);
        } else {
            let back = crate::auth::way_back(page.port);
            self.finish_sign_in(&provider, id, of("code"), &page.verifier, back)
                .await;
        }
        Ok(self.get_sign_in(id, device))
    }

    fn fail_sign_in(&self, provider: &str, id: &str, why: Why) {
        let old = {
            let mut all = self.sign_ins.0.lock();
            let Some(a) = all
                .get_mut(provider)
                .filter(|a| a.pending.id == id && !matches!(a.stage, Stage::SignedIn { .. }))
            else {
                return;
            };
            a.stage = Stage::Failed(why);
            a.end.cancel();
            self.auth.keep_sign_in(provider, None);
            a.pending.old
        };
        tracing::info!("ChatGPT sign-in for {provider} failed: {}", why.word());
        // An older app waits for these words. Not for the end of a code: the
        // one who gave it up long ago would hear of it on every device.
        if old && why != Why::Expired {
            let _ = self.events.send(Event::Notice {
                session_id: None,
                level: NoticeLevel::Error,
                message: format!("ChatGPT sign-in failed: {}", why.says()),
            });
        }
    }

    /// Turn the code into a login. In a task of its own: the code works once,
    /// and the browser or app that brought it may be gone before the answer.
    async fn finish_sign_in(
        self: &Arc<Self>,
        provider: &str,
        id: &str,
        code: &str,
        verifier: &str,
        way_back: String,
    ) {
        {
            let mut all = self.sign_ins.0.lock();
            let Some(a) = all
                .get_mut(provider)
                .filter(|a| a.pending.id == id && matches!(a.stage, Stage::Waiting))
            else {
                return; // The other way was quicker, or the page was loaded again.
            };
            a.stage = Stage::Finishing;
            a.asking.cancel();
            // After a restart there is nothing left to go on with: the code is spent.
            self.auth.keep_sign_in(provider, None);
        }
        let (me, provider, id) = (self.clone(), provider.to_string(), id.to_string());
        let (code, verifier) = (code.to_string(), verifier.to_string());
        let work = tokio::spawn(async move {
            let http = me.providers.http().clone();
            let base = me.auth.sign_in_base().to_string();
            let got = crate::auth::codex_exchange(&http, &base, &code, &verifier, &way_back).await;
            match got {
                Ok(tokens) => me.signed_in(&provider, &id, tokens).await,
                Err(e) => {
                    let refused = e
                        .downcast_ref::<crate::auth::TokenRejected>()
                        .is_some_and(|r| r.status < 500);
                    let why = if refused { Why::Refused } else { Why::Offline };
                    tracing::warn!("finishing the ChatGPT sign-in: {e:#}");
                    me.fail_sign_in(&provider, &id, why);
                }
            }
        });
        let _ = work.await;
    }

    async fn signed_in(self: &Arc<Self>, provider: &str, id: &str, t: Tokens) {
        let cred = Credential::Oauth {
            access: t.access,
            refresh: t.refresh.unwrap_or_default(),
            expires: t.expires,
            account_id: t.account_id,
            email: t.email.clone(),
        };
        // The same ChatGPT account signed in under another name shares its limits.
        let same_as = self.same_chatgpt_account(provider, &cred);
        let before = {
            // Cancelled or begun anew meanwhile: this login is not wanted.
            let all = self.sign_ins.0.lock();
            if !all.get(provider).is_some_and(|a| a.pending.id == id) {
                return;
            }
            if provider == CODEX_PROVIDER && !self.providers.exists(provider) {
                self.providers.upsert(crate::providers::codex_preset());
            }
            let before = self.auth.get(provider);
            if let Err(e) = self.auth.set(provider, cred) {
                tracing::error!("saving ChatGPT credentials: {e}");
                drop(all);
                return self.fail_sign_in(provider, id, Why::NotSaved);
            }
            before
        };
        self.providers.forget_limits(provider);
        if let Some(plan) = &t.plan {
            self.auth.observe_plan(provider, plan);
        }
        let errors = self.providers.discover(Some(provider)).await;
        if let Some(why) = errors.iter().find_map(|(_, e)| Why::turned_away(e)) {
            // What worked before stays.
            let undone = match before {
                Some(before) => self.auth.set(provider, before),
                None => self.auth.remove(provider),
            };
            if let Err(e) = undone {
                tracing::error!("saving the credential store: {e}");
            }
            self.providers.forget_inventory(provider);
            let _ = self.events.send(Event::ProvidersChanged);
            return self.fail_sign_in(provider, id, why);
        }
        // Tessera's own choice of a default, like every other sign-in: no
        // existing chat moves for it.
        self.default_to_first_model(provider);
        let old = {
            let mut all = self.sign_ins.0.lock();
            all.get_mut(provider)
                .filter(|a| a.pending.id == id)
                .is_some_and(|a| {
                    a.stage = Stage::SignedIn {
                        account: t.email.clone(),
                        plan: t.plan,
                        same_as: same_as.clone(),
                    };
                    a.end.cancel();
                    a.pending.old
                })
        };
        let _ = self.events.send(Event::ProvidersChanged);
        if !old {
            return;
        }
        let tell = |level, message| {
            let _ = self.events.send(Event::Notice {
                session_id: None,
                level,
                message,
            });
        };
        let who = t.email.map(|e| format!(" as {e}")).unwrap_or_default();
        tell(NoticeLevel::Info, format!("Signed in to ChatGPT{who}."));
        if let Some(name) = same_as {
            tell(
                NoticeLevel::Warning,
                format!(
                    "That is the same ChatGPT account as “{name}”: they share one plan and its limits. Sign in with another ChatGPT account for more."
                ),
            );
        }
    }

    /// Ask OpenAI whether the code was typed in, until it was, it ran out or
    /// the attempt ends. Without a code: only the clock.
    fn tend_sign_in(self: &Arc<Self>, provider: &str, a: &Attempt) {
        let me = Arc::downgrade(self);
        let (provider, id) = (provider.to_string(), a.pending.id.clone());
        let (until, code, stop) = (a.pending.until, a.pending.code.clone(), a.asking.clone());
        let http = self.providers.http().clone();
        let base = self.auth.sign_in_base().to_string();
        tokio::spawn(async move {
            let asked = tokio::select! {
                () = stop.cancelled() => return,
                asked = ask_until(&http, &base, code.as_ref(), until) => asked,
            };
            let Some(me) = me.upgrade() else { return };
            match asked {
                Ok((code, verifier)) => {
                    let back = format!("{base}/deviceauth/callback");
                    me.finish_sign_in(&provider, &id, &code, &verifier, back)
                        .await;
                }
                Err(why) => me.fail_sign_in(&provider, &id, why),
            }
        });
    }

    /// The browser runs on this computer: wait here for its way back.
    fn listen_for_sign_in(self: &Arc<Self>, provider: &str, id: &str, way: WayBack) {
        let Some((device, end)) = self
            .sign_ins
            .0
            .lock()
            .get(provider)
            .filter(|a| a.pending.id == id)
            .map(|a| (a.pending.device.clone(), a.end.clone()))
        else {
            return;
        };
        let (me, id) = (Arc::downgrade(self), id.to_string());
        tokio::spawn(async move {
            let told = |query: String| {
                let (me, id, device) = (me.clone(), id.clone(), device.clone());
                async move {
                    let Some(me) = me.upgrade() else {
                        return Said::GoesOn;
                    };
                    how_it_went(me.answer_sign_in(&id, &query, device.as_deref()).await)
                }
            };
            // (Ended by the answer itself, the page still gets its words.)
            let serving = way.serve(None, told);
            tokio::pin!(serving);
            tokio::select! {
                _ = &mut serving => {}
                () = end.cancelled() => {
                    let _ = tokio::time::timeout(Duration::from_secs(1), serving).await;
                }
            }
        });
    }

    /// After a restart: the attempts that were waiting go on.
    pub(super) fn resume_sign_ins(self: &Arc<Self>) {
        for (provider, pending) in self.auth.pending_sign_ins() {
            if pending.until <= now_ms() {
                self.auth.keep_sign_in(&provider, None);
                continue;
            }
            let listens = pending.page.as_ref().filter(|p| p.here).map(|p| p.port);
            let id = pending.id.clone();
            self.put_sign_in(&provider, Attempt::new(pending));
            if let Some(port) = listens {
                let me = self.clone();
                tokio::spawn(async move {
                    match WayBack::listen_on(&[port]).await {
                        Ok(way) => me.listen_for_sign_in(&provider, &id, way),
                        Err(e) => tracing::warn!("the sign-in can't come back by itself: {e}"),
                    }
                });
            }
        }
    }
}

/// For the page in the browser.
fn how_it_went(answer: Result<SignIn, ApiError>) -> Said {
    match answer {
        Err(_) => Said::NotThis,
        Ok(s) => match s.state.as_str() {
            "signed_in" => Said::SignedIn,
            "failed" => Said::Failed(s.message.unwrap_or_default()),
            "gone" => Said::NotThis,
            _ => Said::GoesOn,
        },
    }
}

async fn ask_until(
    http: &reqwest::Client,
    base: &str,
    code: Option<&DeviceCode>,
    until: u64,
) -> Result<(String, String), Why> {
    let Some(dc) = code else {
        tokio::time::sleep(Duration::from_millis(until.saturating_sub(now_ms()))).await;
        return Err(Why::Expired);
    };
    let mut pause = dc.interval;
    loop {
        tokio::time::sleep(Duration::from_secs(pause)).await;
        if now_ms() >= dc.until {
            return Err(Why::Expired);
        }
        match crate::auth::codex_device_ask(http, base, dc).await {
            Ok(DeviceAnswer::Approved { code, verifier }) => return Ok((code, verifier)),
            Ok(DeviceAnswer::Waiting) => {}
            Ok(DeviceAnswer::SlowDown) => pause += 5,
            Ok(DeviceAnswer::Expired) => return Err(Why::Expired),
            Ok(DeviceAnswer::Cancelled) => return Err(Why::Cancelled),
            Ok(DeviceAnswer::Refused) => return Err(Why::Refused),
            // The connection, or OpenAI, for a moment: the person is still typing.
            Err(e) => tracing::debug!("asking about a sign-in code: {e:#}"),
        }
    }
}
