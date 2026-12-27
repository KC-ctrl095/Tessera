//! A folder's own Claude Code setup (`crate::claude_folder`) starts only
//! where a person has agreed to it: one question per folder and content.
//!
//! Without a yes Claude Code runs with the person's own settings only
//! (`--setting-sources user`), and Tessera tells it the project's CLAUDE.md.
//! With one it reads the folder itself, so what was looked at has to be what
//! it finds: the files are compared again before the first message goes in,
//! and a change while it runs is not taken up (its `ConfigChange` hook).

use std::collections::BTreeMap;

use super::*;
use crate::claude_folder::{self, Setup, Source};

/// The card's tool: apps name its buttons after it.
pub const TOOL: &str = "folder_setup";
/// Every answer so far (`meta`): file → content → yes or not now.
const ANSWERS: &str = "claude_folders";
/// Set once the folders used before Tessera asked are known.
const RESTORED: &str = "claude_folders_restored";
/// Contents remembered of one file, and files altogether.
const CONTENTS: usize = 12;
const FILES: usize = 4000;
/// The longest card. A longer one says that it isn't everything.
const CARD: usize = 24_000;

#[derive(serde::Serialize, serde::Deserialize, Clone, Copy)]
struct Said {
    yes: bool,
    at: u64,
}

type Answers = BTreeMap<String, BTreeMap<String, Said>>;

#[derive(Debug, PartialEq)]
enum Answer {
    Yes,
    NotNow,
    /// Nobody has said. `changed`: about another content they have.
    Open {
        changed: bool,
    },
}

/// How a run uses the folder it starts in.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Use {
    /// The person's own settings only.
    pub own_only: bool,
    /// What was agreed to.
    pub agreed: Option<String>,
    /// What its files say: that has to be the same once Claude Code runs.
    declared: Option<String>,
}

impl Use {
    fn own_only() -> Self {
        Self {
            own_only: true,
            ..Default::default()
        }
    }
}

/// What is known of a folder before anybody is asked.
enum Known {
    Use(Use),
    Open {
        setup: Setup,
        all: Answers,
        changed: bool,
    },
}

/// What this chat was told, while it is loaded.
#[derive(Default)]
pub(in crate::engine) struct Told {
    /// That it goes on without this content.
    without: Option<String>,
    /// Not now, for this chat alone (a terminal's: a script answers there too).
    not_now: Option<String>,
    /// Asked in this turn, and they wrote or did nothing instead: what they
    /// wrote isn't held up by the same question.
    pub unanswered: Option<String>,
}

fn answer(all: &Answers, setup: &Setup) -> Answer {
    let (mut open, mut changed, mut not_now) = (false, false, false);
    for s in &setup.sources {
        let known = all.get(&s.key);
        match known.and_then(|k| k.get(&s.digest)) {
            Some(said) => not_now |= !said.yes,
            None => {
                open = true;
                changed |= known.is_some();
            }
        }
    }
    match (open, not_now) {
        (true, _) => Answer::Open { changed },
        (false, true) => Answer::NotNow,
        (false, false) => Answer::Yes,
    }
}

fn agreed(all: &Answers, s: &Source) -> bool {
    let said = all.get(&s.key).and_then(|k| k.get(&s.digest));
    said.is_some_and(|said| said.yes)
}

fn remember(all: &mut Answers, setup: &Setup, yes: bool, at: u64) {
    for s in &setup.sources {
        // Not now is said of what is new: what was agreed to stays so.
        if !yes && agreed(all, s) {
            continue;
        }
        let known = all.entry(s.key.clone()).or_default();
        known.insert(s.digest.clone(), Said { yes, at });
        while known.len() > CONTENTS {
            let oldest = known.iter().min_by_key(|(_, said)| said.at);
            let Some(digest) = oldest.map(|(d, _)| d.clone()) else {
                break;
            };
            known.remove(&digest);
        }
    }
    while all.len() > FILES {
        let last = |k: &BTreeMap<String, Said>| k.values().map(|s| s.at).max();
        let Some(file) = all.iter().min_by_key(|(_, k)| last(k)).map(|(f, _)| f) else {
            break;
        };
        let file = file.clone();
        all.remove(&file);
    }
}

/// The question: what starts and when, each command as it stands.
fn card(setup: &Setup, all: &Answers, changed: bool, cwd: &Path) -> ApprovalRequest {
    let new: Vec<&Source> = (setup.sources.iter()).filter(|s| !agreed(all, s)).collect();
    let mut text = String::new();
    for start in new.iter().flat_map(|s| &s.starts) {
        text.push_str(&format!("{}:\n", start.when));
        for line in start.what.iter().flat_map(|w| w.lines()) {
            text.push_str(&format!("  {line}\n"));
        }
    }
    if text.len() > CARD {
        text.truncate(crate::util::floor_char(&text, CARD));
        text.push_str("\n…\nThere is more. Look at the files before you agree.\n");
    }
    let title = match changed {
        true => "Use this folder's changed Claude Code setup?",
        false => "Use this folder's own Claude Code setup?",
    };
    let more: Vec<String> = (new.iter()).map(|s| s.path.display().to_string()).collect();
    let visible = crate::util::visible_controls_lines;
    ApprovalRequest {
        id: new_id(),
        call_id: String::new(),
        tool: TOOL.into(),
        summary: visible(&format!("{title}\n{}", text.trim_end())),
        reason: match changed {
            true => "It changed since you last answered. It would run without asking.".into(),
            false => "It comes with the folder and would run without asking.".into(),
        },
        more: visible(&more.join("\n")),
        covers: String::new(),
        covers_short: String::new(),
        helper: String::new(),
        folder: crate::util::visible_controls(&cwd.display().to_string()),
        arguments: json!({}),
        once: true,
    }
}

/// The answer to a `ConfigChange` hook: whether the change is taken up.
fn changed_line(fine: bool) -> Value {
    match fine {
        true => json!({}),
        false => json!({"decision": "block", "reason": "Nobody has agreed to this yet."}),
    }
}

impl Inner {
    /// Folders where a Claude Code chat has run before Tessera asked count as
    /// agreed to, with what they hold now. Once, beside the start: a folder on
    /// a disk that doesn't answer must not hold it up.
    pub(in crate::engine) fn claude_folders_restore(self: &Arc<Self>) {
        if matches!(self.store.kv_get(RESTORED), Ok(Some(_))) {
            self.claude_folders.send_replace(true);
            return;
        }
        // (Before the first chat there is nothing to look for, and that one
        // needn't wait for it.)
        if self.store.no_chats().unwrap_or(false) && self.store.kv_set(RESTORED, "1").is_ok() {
            self.claude_folders.send_replace(true);
            return;
        }
        let me = self.clone();
        std::thread::spawn(move || {
            let restore = || -> Result<()> {
                me.store.claude_code_folders(|cwd| {
                    let setup = claude_folder::read(Path::new(cwd), true);
                    match setup.is_empty() {
                        true => Ok(()),
                        false => me.claude_folder_said(&setup, true),
                    }
                })?;
                me.store.kv_set(RESTORED, "1")
            };
            if let Err(e) = restore() {
                tracing::warn!("folders already used with Claude Code are not known: {e}");
            }
            me.claude_folders.send_replace(true);
        });
    }

    fn claude_folder_answers(&self) -> Answers {
        let kept = self.store.kv_get(ANSWERS).ok().flatten();
        kept.and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or_default()
    }

    fn claude_folder_said(&self, setup: &Setup, yes: bool) -> Result<()> {
        self.store.kv_update(ANSWERS, |old| {
            let mut all: Answers = old
                .and_then(|v| serde_json::from_str(&v).ok())
                .unwrap_or_default();
            remember(&mut all, setup, yes, now_ms());
            Ok(serde_json::to_string(&all)?)
        })?;
        // The same question may be open in another chat.
        self.settles.notify_waiters();
        Ok(())
    }

    /// What the chat's folder brings now, or `dir` in its place.
    async fn claude_folder_read(&self, rt: &Rt, dir: Option<&Path>) -> Setup {
        let (cwd, servers) = {
            let st = rt.st.lock();
            (
                dir.unwrap_or(Path::new(&st.info.cwd)).to_path_buf(),
                self.claude_external_allowed(&st, None),
            )
        };
        tokio::task::spawn_blocking(move || claude_folder::read(&cwd, servers))
            .await
            .unwrap_or_default()
    }

    /// YOLO is a yes to everything, also for what a chat in YOLO started.
    /// Only where it counts as YOLO, though: without a sandbox it asks. And
    /// not for Tessera's own helper, which nobody started.
    fn claude_folder_unasked(&self, st: &RtState) -> bool {
        let own = self.effective_permission(st);
        let parent = st.parent_ceiling.as_ref().map(|(_, parent)| parent.load());
        let config = self.config.read();
        !st.info.internal
            && [Some(own), parent]
                .into_iter()
                .flatten()
                .any(|mode| config.sandbox_permission(mode) == PermissionMode::Auto)
    }

    /// How a run started now uses the chat's folder, as far as nobody has to
    /// be asked or told first. `ahead`: nobody has sent anything yet, and it
    /// starts in this one, whatever is chosen meanwhile. What the folder brings
    /// runs as soon as Claude Code starts, and they may still choose another
    /// permission or send nothing: there YOLO is no yes.
    async fn claude_folder_known(&self, rt: &Rt, ahead: Option<&Path>) -> Known {
        let unasked = self.claude_folder_unasked(&rt.st.lock());
        if unasked && ahead.is_none() {
            return Known::Use(Use::default());
        }
        let setup = self.claude_folder_read(rt, ahead).await;
        let digest = setup.digest();
        let all = self.claude_folder_answers();
        match answer(&all, &setup) {
            Answer::Yes => Known::Use(Use {
                own_only: false,
                // (As its turn in YOLO has it, which looks at nothing.)
                agreed: (!unasked).then_some(digest),
                declared: Some(setup.declared()),
            }),
            // The message starts it, with what is there then.
            _ if unasked => Known::Open {
                setup,
                all,
                changed: false,
            },
            Answer::NotNow => Known::Use(Use::own_only()),
            Answer::Open { .. } if rt.st.lock().folder.not_now.as_ref() == Some(&digest) => {
                Known::Use(Use::own_only())
            }
            Answer::Open { changed } => Known::Open {
                setup,
                all,
                changed,
            },
        }
    }

    /// The same for a run in `dir` nobody has written to yet: `None` where its
    /// turn has a question or a word about the folder first, where only YOLO
    /// speaks for what the folder brings, or where the folder doesn't answer.
    pub(super) async fn claude_folder_ahead(&self, rt: &Rt, dir: &Path) -> Option<Use> {
        if !*self.claude_folders.borrow() {
            return None;
        }
        let known = self.claude_folder_known(rt, Some(dir));
        match tokio::time::timeout(start::LOOK, known).await.ok()? {
            Known::Use(used) => Some(used),
            Known::Open { .. } => None,
        }
    }

    /// How a run started now uses the chat's folder. Asks first where someone
    /// is there to answer. `None`: the turn was stopped, or its model left.
    pub(super) async fn claude_folder(
        self: &Arc<Self>,
        rt: &Rt,
        cancel: &CancellationToken,
        here: &CancellationToken,
    ) -> Option<Use> {
        // (A private chat reads nothing of any folder.)
        if rt.st.lock().info.private {
            return Some(Use::default());
        }
        let mut ready = self.claude_folders.subscribe();
        let _ = tokio::time::timeout(Duration::from_secs(10), ready.wait_for(|r| *r)).await;
        loop {
            let (setup, all, changed) = match self.claude_folder_known(rt, None).await {
                Known::Use(used) => return Some(used),
                Known::Open {
                    setup,
                    all,
                    changed,
                } => (setup, all, changed),
            };
            let digest = setup.digest();
            let own_only = Use::own_only();
            if rt.st.lock().folder.unanswered.as_ref() == Some(&digest) {
                return Some(own_only);
            }
            if !self.claude_folder_someone_asks(rt) {
                let new = rt.st.lock().folder.without.replace(digest.clone());
                // Tessera's own helper says nothing in the chat.
                if new != Some(digest) && !rt.st.lock().info.internal {
                    self.notice(
                        rt,
                        NoticeLevel::Info,
                        match changed {
                            true => {
                                "This folder's own Claude Code setup changed. It was not used: nobody has agreed to it yet."
                            }
                            false => {
                                "This folder's own Claude Code setup was not used: nobody has agreed to it yet."
                            }
                        },
                    );
                }
                return Some(own_only);
            }
            let (on, cwd, lean) = {
                let st = rt.st.lock();
                let cwd = PathBuf::from(&st.info.cwd);
                (st.approvals_on.clone(), cwd, st.info.lean)
            };
            let request = card(&setup, &all, changed, &cwd);
            let again = |_| {
                if self.claude_folder_unasked(&rt.st.lock()) {
                    return Risk::None;
                }
                match answer(&self.claude_folder_answers(), &setup) {
                    Answer::Yes => Risk::None,
                    Answer::NotNow => Risk::Block {
                        reason: "Answered in another chat.".into(),
                    },
                    Answer::Open { .. } => Risk::Ask {
                        reason: String::new(),
                        key: String::new(),
                    },
                }
            };
            // Nothing runs yet that a message could be handed to: what they
            // write from here on is there for the card at once.
            let given = {
                let mut st = rt.st.lock();
                let given = st.user_word().given;
                st.gave(None);
                given
            };
            let stop = cancel.child_token();
            let ask = self.ask_approval_as(rt, &on, request, &stop, None, &again);
            tokio::pin!(ask);
            let (outcome, _) = tokio::select! {
                answered = &mut ask => answered,
                _ = here.cancelled() => {
                    stop.cancel();
                    ask.await
                }
            };
            rt.st.lock().gave(Some(given));
            if cancel.is_cancelled() || here.is_cancelled() {
                return None;
            }
            let open = matches!(
                answer(&self.claude_folder_answers(), &setup),
                Answer::Open { .. }
            );
            let kept = match outcome {
                // Nobody was asked any more: looked at once again.
                ApprovalOutcome::Allowed(_)
                    if !open || self.claude_folder_unasked(&rt.st.lock()) =>
                {
                    Ok(())
                }
                ApprovalOutcome::Allowed(_) => self.claude_folder_said(&setup, true),
                ApprovalOutcome::Declined if lean => {
                    rt.st.lock().folder.not_now = Some(digest);
                    Ok(())
                }
                ApprovalOutcome::Declined => self.claude_folder_said(&setup, false),
                ApprovalOutcome::Rule(_) if !open => Ok(()),
                ApprovalOutcome::Stopped => return None,
                // No answer: without it for now, and asked again next time.
                _ => {
                    rt.st.lock().folder.unanswered = Some(digest);
                    return Some(own_only);
                }
            };
            if let Err(e) = kept {
                tracing::warn!("the answer about a folder's Claude Code setup was not kept: {e}");
                return Some(own_only);
            }
            // What is there now is looked at, not what was there when the
            // card opened.
        }
    }

    /// Whether this turn is a person's: they wrote last, in a chat of theirs.
    fn claude_folder_someone_asks(&self, rt: &Rt) -> bool {
        let id = {
            let st = rt.st.lock();
            if st.info.internal || st.info.kind == SessionKind::Subagent || st.bot_depth > 0 {
                return false;
            }
            st.info.id.clone()
        };
        let last = self.store.history(&id).ok().and_then(|all| {
            all.iter().rev().find_map(|e| match &e.body {
                EntryBody::User { author, .. } => Some(author.is_none()),
                _ => None,
            })
        });
        last == Some(true)
    }

    /// Whether what Claude Code may just have read is what was agreed to.
    pub(super) async fn claude_folder_is(&self, rt: &Rt, used: &Use) -> bool {
        match &used.declared {
            Some(declared) => self.claude_folder_read(rt, None).await.declared() == *declared,
            None => true,
        }
    }

    /// Claude Code's `ConfigChange` hook: a file of the folder changed while
    /// it runs. It takes that up only if it was agreed to; the next turn asks.
    pub(super) fn claude_folder_changed(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        request_id: String,
        tx: mpsc::UnboundedSender<String>,
    ) {
        let (me, rt) = (self.clone(), rt.clone());
        tokio::spawn(async move {
            let fine =
                me.claude_folder_unasked(&rt.st.lock()) || me.claude_folder_agreed(&rt).await;
            let _ = tx.send(cc::hook_line(&request_id, changed_line(fine)));
        });
    }

    /// The same between two turns, where nobody has sent anything: YOLO is no
    /// yes to it either. `false`: a turn in YOLO wouldn't notice that this one
    /// goes without the new setup, so it is of no more use.
    pub(super) async fn claude_folder_changed_at_rest(
        &self,
        rt: &Rt,
        request_id: &str,
        tx: mpsc::UnboundedSender<String>,
    ) -> bool {
        let agreed = self.claude_folder_agreed(rt).await;
        let _ = tx.send(cc::hook_line(request_id, changed_line(agreed)));
        agreed || !self.claude_folder_unasked(&rt.st.lock())
    }

    /// Whether what the folder brings now was agreed to, or it brings nothing.
    async fn claude_folder_agreed(&self, rt: &Rt) -> bool {
        let setup = self.claude_folder_read(rt, None).await;
        answer(&self.claude_folder_answers(), &setup) == Answer::Yes
    }

    /// The project's CLAUDE.md, for a run that leaves the folder's own setup
    /// out: Claude Code reads the two together or not at all. Beside it what
    /// was found in there. (Empty where Claude Code reads it itself.)
    pub(super) fn claude_folder_instructions(&self, start: &Start) -> (String, Vec<String>) {
        if !start.folder.own_only || start.context.is_none() {
            return Default::default();
        }
        let dir = &start.set.dir;
        let (text, findings) =
            crate::prompt::claude_md(dir, &self.protected_paths(), &self.redaction_secrets());
        match text.is_empty() {
            true => (text, findings),
            false => (
                format!("\n\n# Project instructions (CLAUDE.md)\n{text}"),
                findings,
            ),
        }
    }

    /// The chat's Permissions: whether the folder's own setup is used. `set`
    /// changes it. `None`: it has none, or there is nothing to decide.
    pub(in crate::engine) async fn claude_folder_used(
        &self,
        id: &str,
        set: Option<bool>,
    ) -> Result<Option<bool>, ApiError> {
        let rt = self.rt(id)?;
        {
            let st = rt.st.lock();
            if st.info.private || !self.runs_claude_code(&st) {
                return Ok(None);
            }
        }
        let setup = self.claude_folder_read(&rt, None).await;
        if setup.is_empty() {
            return Ok(None);
        }
        if let Some(yes) = set {
            self.store
                .kv_update(ANSWERS, |old| {
                    let mut all: Answers = old
                        .and_then(|v| serde_json::from_str(&v).ok())
                        .unwrap_or_default();
                    // Said of all of it here, also of what was agreed to.
                    for s in &setup.sources {
                        if let Some(known) = all.get_mut(&s.key) {
                            known.remove(&s.digest);
                        }
                    }
                    remember(&mut all, &setup, yes, now_ms());
                    Ok(serde_json::to_string(&all)?)
                })
                .map_err(internal)?;
            rt.st.lock().folder = Told::default();
            self.settles.notify_waiters();
        }
        Ok(Some(
            answer(&self.claude_folder_answers(), &setup) == Answer::Yes,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::claude_folder::Start;

    fn source(key: &str, digest: &str) -> Source {
        Source {
            path: key.into(),
            key: key.into(),
            digest: digest.into(),
            declared: digest.into(),
            starts: vec![Start {
                when: format!("When {key}"),
                what: vec![format!("run-{digest}\nsecond line")],
            }],
        }
    }

    fn setup(of: &[(&str, &str)]) -> Setup {
        Setup {
            sources: of.iter().map(|(k, d)| source(k, d)).collect(),
        }
    }

    #[test]
    fn an_answer_is_for_a_file_and_its_content() {
        let mut all = Answers::default();
        let first = setup(&[("a", "1"), ("b", "1")]);
        assert_eq!(answer(&all, &Setup::default()), Answer::Yes);
        assert_eq!(answer(&all, &first), Answer::Open { changed: false });
        remember(&mut all, &first, true, 1);
        assert_eq!(answer(&all, &first), Answer::Yes);
        // One of them changed: asked of that one, and the other stays agreed.
        let second = setup(&[("a", "2"), ("b", "1")]);
        assert_eq!(answer(&all, &second), Answer::Open { changed: true });
        let ask = card(&second, &all, true, Path::new("/x"));
        assert!(ask.summary.contains("When a:\n  run-2\n  second line"));
        assert!(!ask.summary.contains("When b"), "{}", ask.summary);
        assert!(ask.summary.starts_with("Use this folder's changed"));
        remember(&mut all, &second, false, 2);
        assert_eq!(answer(&all, &second), Answer::NotNow);
        assert_eq!(answer(&all, &first), Answer::Yes, "back to what was agreed");
        // A new file beside one that was refused is a new question.
        let third = setup(&[("a", "2"), ("c", "1")]);
        assert_eq!(answer(&all, &third), Answer::Open { changed: false });
    }

    #[test]
    fn the_newest_contents_are_kept() {
        let mut all = Answers::default();
        for n in 0..40 {
            remember(&mut all, &setup(&[("a", &n.to_string())]), true, n);
        }
        assert_eq!(all["a"].len(), CONTENTS);
        assert_eq!(answer(&all, &setup(&[("a", "39")])), Answer::Yes);
        assert_eq!(
            answer(&all, &setup(&[("a", "0")])),
            Answer::Open { changed: true }
        );
    }

    #[test]
    fn a_card_too_long_says_so() {
        let mut long = setup(&[("a", "1")]);
        long.sources[0].starts[0].what = vec!["ü".repeat(CARD)];
        let ask = card(&long, &Answers::default(), false, Path::new("/x"));
        assert!(
            ask.summary.contains("There is more."),
            "{}",
            ask.summary.len()
        );
        assert!(ask.summary.len() < CARD + 200);
    }
}
