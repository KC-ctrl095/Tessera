//! A bot's chats follow the model and thinking level set for the bot.
//!
//! The model on a bot's profile is the owner's instruction for that bot. A
//! chat once kept the model it was created with, so a bot's long-lived
//! conversations (its hand-offs "Your chats → @bot", "@a ↔ @b", a person's
//! chat with it, a duty's follow-ups) went on with an old model after the
//! profile changed, while the profile showed the new one. Now each such chat
//! takes the bot's current model and level at the start of a turn, except
//! what a person picked for that chat itself ([`Picked`]). Rooms already
//! answer with each speaking bot's own model ([`Inner::effective_model`]).

use super::*;
use crate::store::Picked;

/// Store key: the default model Tessera set by itself.
const DEFAULT_CHOSEN_BY_TESSERA: &str = "default_model_chosen_by_tessera";

/// Store key (the bot's id follows): the model the owner last put that bot
/// on themselves, knowing its chats go there.
const SET_BY_OWNER: &str = "bot_model_set_by_owner:";

impl Inner {
    /// Put `st` on `m` the way a person's model change does: the thinking
    /// level clamped to what `m` offers (`want`, else the level last picked
    /// for `m` in the user's own chats, else the chat's), Daybreak only where
    /// `m` offers it, and the context counted for `m` (`engine/fit.rs`).
    pub(super) fn switch_model(&self, st: &mut RtState, m: ModelRef, want: Option<ThinkingLevel>) {
        if let Some(info) = self.providers.model_info(&m) {
            let want = want
                .or(info.last_thinking.filter(|_| user_chat(&st.info)))
                .unwrap_or(st.info.thinking);
            st.info.thinking = crate::thinking::clamp(want, &info.thinking, info.default_thinking);
        }
        let was = std::mem::replace(&mut st.info.model, m);
        // Wherever a limit took the chat from, it is somewhere else now.
        st.internal.account_from = None;
        if !self.providers.daybreak_available(&st.info.model) {
            st.info.daybreak = false;
        }
        if was != st.info.model {
            self.context_moved(st, &was);
        }
    }

    /// The model a bot's chats use now: its own (a role resolved), else the
    /// server's configured default. `Ok(None)`: nothing to follow (no default
    /// is configured; the first model found is no instruction).
    fn bot_model_now(&self, bot: &Bot) -> Result<Option<ModelRef>, String> {
        self.bot_model_in(None, bot)
    }

    /// The same with the roles and default of `cfg` (what a change of the
    /// settings would make of them) instead of the settings now.
    pub(super) fn bot_model_in(
        &self,
        cfg: Option<&crate::config::Config>,
        bot: &Bot,
    ) -> Result<Option<ModelRef>, String> {
        match &bot.model {
            Some(m) => match m.as_role() {
                Some(role) => self.resolve_model_in(cfg, &format!("@{role}")).map(Some),
                None => Ok(Some(m.clone())),
            },
            None => Ok(self
                .resolve_model_in(cfg, "@default")
                .ok()
                .or_else(|| match cfg {
                    Some(c) => c.default_model(),
                    None => self.config.read().default_model(),
                })),
        }
    }

    /// The bots a change of the settings from `before` to `after` puts on
    /// another model, with that model: whatever the change was (the default,
    /// a role, a table of roles, the utility model, a role others link to).
    fn moved_bots(
        &self,
        before: &crate::config::Config,
        after: &crate::config::Config,
    ) -> Vec<(Bot, ModelRef)> {
        let bots = self.bots.read().clone();
        bots.into_iter()
            .filter_map(|bot| {
                let was = self.bot_model_in(Some(before), &bot).ok().flatten();
                let now = self.bot_model_in(Some(after), &bot).ok().flatten()?;
                (was.as_ref() != Some(&now)).then_some((bot, now))
            })
            .collect()
    }

    /// What an approval card must name before the settings go from `before`
    /// to `after`: each bot whose chats would switch, and to which model.
    pub(super) fn bot_moves(
        &self,
        before: &crate::config::Config,
        after: &crate::config::Config,
    ) -> Vec<crate::tools::BotMove> {
        self.moved_bots(before, after)
            .into_iter()
            .map(|(bot, model)| crate::tools::BotMove {
                bot_id: bot.id.clone(),
                bot: bot_name(&bot),
                model,
            })
            .collect()
    }

    /// The owner put the bot on `m` in person, in words that said its chats
    /// go there (the bot's editor, the default or the bot's role in
    /// Settings, an approval card that named the bot): only then may its
    /// chats leave their provider for it (`follow_bot`). Not saved, nothing
    /// moves.
    pub(super) fn owner_set_bot_model(&self, bot_id: &str, m: &ModelRef) {
        if let Err(e) = self
            .store
            .kv_set(&format!("{SET_BY_OWNER}{bot_id}"), &m.to_string())
        {
            tracing::warn!("could not record the model set for a bot: {e}");
        }
    }

    /// Whether the owner's own last choice for the bot is on `m`'s provider.
    fn owner_put_bot_on(&self, bot_id: &str, m: &ModelRef) -> bool {
        self.store
            .kv_get(&format!("{SET_BY_OWNER}{bot_id}"))
            .ok()
            .flatten()
            .and_then(|set| set.parse::<ModelRef>().ok())
            .is_some_and(|set| set.as_role().is_none() && set.provider == m.provider)
    }

    /// Clear automatic provenance before releasing the config write lock.
    /// A discovery might be choosing a new default as soon as we clear one.
    pub(super) fn save_owner_role(
        &self,
        cfg: &crate::config::Config,
        role: &str,
    ) -> Result<(), ApiError> {
        cfg.save(&self.paths).map_err(internal)?;
        if role
            .trim()
            .trim_start_matches('@')
            .eq_ignore_ascii_case("default")
        {
            self.store
                .kv_set(DEFAULT_CHOSEN_BY_TESSERA, "")
                .map_err(internal)?;
        }
        Ok(())
    }

    /// The owner set the default or a role in person (Settings, the command
    /// line): the bots set to exactly that role are on its model by the
    /// owner's own word. A bot that only reaches it through another role was
    /// not what they set: its chats stay on their provider.
    pub(super) fn owner_set_role(&self, role: &str) {
        let role = role.trim().trim_start_matches('@').to_ascii_lowercase();
        let utility = |r: &str| matches!(r, "fast" | "utility");
        let bots = self.bots.read().clone();
        for bot in bots {
            let direct = match bot.model.as_ref() {
                Some(m) => m
                    .as_role()
                    .is_some_and(|r| r == role || (utility(r) && utility(&role))),
                None => role == "default",
            };
            if direct && let Ok(Some(m)) = self.bot_model_now(&bot) {
                self.owner_set_bot_model(&bot.id, &m);
            }
        }
    }

    /// What an existing chat (including a room) may take from the bot.
    /// A first sign-in or discovery sets a default for new chats only, even
    /// when the bot reaches it through other roles. Check and resolve under
    /// one read lock so the setting can't change between the two.
    pub(super) fn bot_model_to_follow(&self, bot: &Bot) -> Result<Option<ModelRef>, String> {
        let Some(role) = bot
            .model
            .as_ref()
            .map_or(Some("default"), ModelRef::as_role)
        else {
            return Ok(bot.model.clone());
        };
        let cfg = self.config.read();
        if self.uses_automatic_default(&cfg, role) {
            return Ok(None);
        }
        self.bot_model_in(Some(&cfg), bot)
    }

    /// A fallback can receive the same history as the bot's own model.
    /// Check the role's path in either case, not just the model it names.
    pub(super) fn uses_automatic_default(&self, cfg: &crate::config::Config, role: &str) -> bool {
        let Ok((model, path)) = cfg.role_path(role) else {
            return false; // The usual resolution will report the missing role.
        };
        path.iter().any(|r| r == "default")
            && match self.store.kv_get(DEFAULT_CHOSEN_BY_TESSERA) {
                Ok(chosen) => chosen == Some(model),
                Err(_) => true, // No proof that this default is the owner's.
            }
    }

    /// Nothing was set, so Tessera sets the default itself (the first
    /// sign-in, the first model server found): new chats use it, existing
    /// bot chats keep their model. Recorded first, so no turn in between
    /// takes it for the owner's choice; when that can't be recorded no
    /// default is set at all (new chats use the first model found anyway),
    /// rather than one that would count as the owner's.
    pub(super) fn choose_default_by_tessera(&self, model: String) {
        let mut c = self.config.write();
        if c.role_setting("default").is_some() {
            return;
        }
        if let Err(e) = self.store.kv_set(DEFAULT_CHOSEN_BY_TESSERA, &model) {
            tracing::warn!("no default model set: could not record who chose it: {e}");
            return;
        }
        c.default_model = Some(model);
        let _ = c.save(&self.paths);
    }

    /// After a sign-in or a model server found: when no default is set,
    /// the first model of `provider` becomes Tessera's own choice of one.
    pub(super) fn default_to_first_model(&self, provider: &str) {
        let first = self
            .providers
            .infos()
            .into_iter()
            .find(|p| p.id == provider)
            .and_then(|p| p.models.first().cloned());
        if let Some(m) = first {
            self.choose_default_by_tessera(format!("{provider}/{}", m.id));
        }
    }

    /// Whether choosing `m` (or `level`) in a chat of `bot_id` is a pick of
    /// the person's own, or the bot's setting (which keeps the chat following
    /// the bot, so picking the bot's model again undoes an earlier pick).
    pub(super) fn picks_model(&self, bot_id: Option<&str>, m: &ModelRef) -> bool {
        bot_id
            .and_then(|id| self.bot_by_id(id))
            .and_then(|b| self.bot_model_now(&b).ok().flatten())
            .is_none_or(|own| own != *m)
    }

    pub(super) fn picks_thinking(&self, bot_id: Option<&str>, level: ThinkingLevel) -> bool {
        bot_id
            .and_then(|id| self.bot_by_id(id))
            .is_none_or(|b| b.thinking != Some(level))
    }

    /// At the start of a turn, before anything is decided by the model: a
    /// bot's own chat goes on with the model and thinking level set for the
    /// bot now, unless a person picked them for this chat, and says so once
    /// in the chat. Only here, between turns: a turn never changes model on
    /// its way. A model that can't be used keeps the chat where it is.
    ///
    /// This is also the one place a bot's chat can leave its provider
    /// without a model pick in the chat itself, and it does so only when
    /// the owner put the bot there in person (`owner_set_bot_model`). However
    /// else the bot's model came to be on another provider (a sign-in, a
    /// role fed by another setting, a name that now matches another
    /// provider's model, restored data), the chat stays and says so once.
    pub(super) fn follow_bot(&self, rt: &Rt) {
        let (dirty, notice) = {
            let mut st = rt.st.lock();
            let info = &st.info;
            if info.private || info.internal || info.kind == SessionKind::Subagent || is_room(info)
            {
                return;
            }
            let Some(bot) = info.bot_id.as_deref().and_then(|id| self.bot_by_id(id)) else {
                return;
            };
            let had = st.internal.picked;
            let mut picked = had.unwrap_or_else(|| unrecorded(&st));
            // A chat from before chats followed their bot: nothing says a
            // person did not put it on its model by hand.
            let old = !picked.model && !picked.follows;
            let bot_name = bot_name(&bot);
            let current = st.info.model.clone();
            let name = |m: &ModelRef| {
                self.providers
                    .model_info(m)
                    .map(|i| i.name)
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| m.model.clone())
            };
            let provider = |m: &ModelRef| {
                self.providers
                    .infos()
                    .into_iter()
                    .find(|p| p.id == m.provider)
                    .map(|p| p.name)
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| m.provider.clone())
            };
            let target = if picked.model {
                Ok(None)
            } else {
                self.bot_model_to_follow(&bot)
            };
            // The chat's history goes to another provider only by a
            // person's act that said so: never for an old chat (that takes
            // a model pick in the chat), and for one that follows its bot
            // only where the owner put the bot in person, or back to the
            // account a usage limit took it from.
            if let Ok(Some(m)) = &target
                && m.provider != current.provider
                && st.internal.account_from.as_ref() != Some(m)
                && (old || !self.owner_put_bot_on(&bot.id, m))
            {
                if old {
                    // Recorded as picked: it keeps its model and level.
                    st.internal.picked = Some(Picked {
                        model: true,
                        thinking: true,
                        follows: false,
                    });
                } else if st.internal.bot_model_skipped.as_ref() == Some(m) {
                    // Said already; it goes along once the owner sets the
                    // bot's model in person.
                    return;
                } else {
                    st.internal.bot_model_skipped = Some(m.clone());
                }
                // Two accounts' models have one name: say which is which.
                let (here, there) = (name(&current), name(m));
                let (here, there) = if here == there {
                    (
                        format!("{here} ({})", provider(&current)),
                        format!("{there} ({})", provider(m)),
                    )
                } else {
                    (here, there)
                };
                let said = format!(
                    "This chat stays on {here}. {bot_name} is set to {there}: pick it in the model menu to switch."
                );
                drop(st);
                self.save(rt);
                self.notice(rt, NoticeLevel::Info, said);
                return;
            }
            // An old chat with something to follow on its own provider
            // follows from now on. With nothing known to follow yet (no
            // default, the default Tessera chose, a role that can't be
            // found) it is decided when there is.
            if old && matches!(target, Ok(Some(_))) {
                picked.follows = true;
            }
            let recorded = (picked.model || picked.follows) && had != Some(picked);
            if recorded {
                st.internal.picked = Some(picked);
            }
            let listed = bot.model.as_ref().is_some_and(|m| m.as_role().is_none());
            let target = match target {
                Ok(Some(m)) if m != current => match self.providers.unavailable(&m, listed) {
                    Some(why) => Err((
                        m.clone(),
                        format!("{}, set for {bot_name}, {why}", name(&m)),
                    )),
                    None => Ok(Some(m)),
                },
                Ok(_) => Ok(None),
                Err(e) => Err((
                    bot.model.clone().unwrap_or_else(|| current.clone()),
                    format!("the model set for {bot_name} can't be found ({e})"),
                )),
            };
            // Say why the chat stayed once per model, not at every turn.
            let mut explain = |key: ModelRef, text: String| {
                if st.internal.bot_model_skipped.as_ref() == Some(&key) {
                    (recorded, None)
                } else {
                    st.internal.bot_model_skipped = Some(key);
                    (true, Some((NoticeLevel::Warning, text)))
                }
            };
            match target {
                Err((key, why)) => explain(key, format!("Still using {}: {why}.", name(&current))),
                // The move was announced when the limit was reached. If
                // continuing on another account is off now, explain why
                // we're still there instead of retrying a full account.
                Ok(Some(m))
                    if m.model == current.model
                        && self.providers.kind_of(&m.provider)
                            == self.providers.kind_of(&current.provider)
                        && self.account_full(&m.provider, &m.model) =>
                {
                    if self.config.read().accounts.continue_on_next {
                        (recorded, None)
                    } else {
                        let text = format!(
                            "Still using {}: {} reached its limit.",
                            provider(&current),
                            provider(&m)
                        );
                        explain(m, text)
                    }
                }
                Ok(Some(m)) => {
                    let level = bot
                        .thinking
                        .filter(|_| !picked.thinking)
                        .unwrap_or(st.info.thinking);
                    let said = format!("Now using {}, as set for {bot_name}.", name(&m));
                    self.switch_model(&mut st, m, Some(level));
                    st.internal.bot_model_skipped = None;
                    (true, Some((NoticeLevel::Info, said)))
                }
                Ok(None) => {
                    let cleared = st.internal.bot_model_skipped.take().is_some();
                    // Same model: only the bot's thinking level may differ.
                    let info = self.providers.model_info(&current);
                    let level = bot
                        .thinking
                        .filter(|_| !picked.thinking)
                        .map(|l| session_thinking(info.as_ref(), Some(l)))
                        .filter(|l| *l != st.info.thinking);
                    match level {
                        Some(l) => {
                            st.info.thinking = l;
                            (true, None)
                        }
                        None => (recorded || cleared, None),
                    }
                }
            }
        };
        if dirty {
            self.save(rt);
        }
        if let Some((level, text)) = notice {
            self.notice(rt, level, text);
        }
    }
}

/// What holds for a chat with no [`Picked`] record, one from before chats
/// followed their bot: nothing picked and not a follower (`follow_bot`
/// lets it follow within its provider), except a duty's chat (each run
/// starts a new chat on the bot's model anyway; an old one keeps the model
/// its duty may have set).
fn unrecorded(st: &RtState) -> Picked {
    let job = st.info.kind == SessionKind::Job;
    Picked {
        model: job,
        thinking: job,
        follows: false,
    }
}

/// The chat's [`Picked`] record for a person's pick to be written into,
/// made for a chat that had none. Making it says nothing about the model:
/// such a chat stays an old one until its model is picked or `follow_bot`
/// settles it.
pub(super) fn picked(st: &mut RtState) -> &mut Picked {
    let new = unrecorded(st);
    st.internal.picked.get_or_insert(new)
}

/// The bot as a notice or an approval names it.
fn bot_name(bot: &Bot) -> String {
    if bot.name.trim().is_empty() {
        format!("@{}", bot.handle)
    } else {
        bot.name.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_support;
    use super::*;
    use crate::store::SessionInternal;

    fn m(s: &str) -> ModelRef {
        s.parse().unwrap()
    }

    fn scout(model: Option<ModelRef>) -> Bot {
        Bot {
            id: "bot-scout".into(),
            name: "Scout".into(),
            handle: "scout".into(),
            avatar: String::new(),
            color: "#336699".into(),
            role: "garden assistant".into(),
            personality: String::new(),
            instructions: String::new(),
            model,
            thinking: None,
            permission: PermissionMode::Default,
            tools: ToolPreset::Assistant,
            allowed_tools: Vec::new(),
            cwd: None,
            own_memory: true,
            read_other_chats: None,
            knows_personal: None,
            share_user_profile: true,
            can_message: Vec::new(),
            askable: None,
            knowledge: Vec::new(),
            starters: Vec::new(),
            machines: None,
            secrets: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    /// The fixture's provider with more models, and other providers made
    /// from it (`id` or `id@base_url`).
    fn setup(me: &Inner, models: &[&str], providers: &[&str]) {
        let mut p = me
            .providers
            .configs()
            .into_iter()
            .find(|p| p.id == "fixture")
            .unwrap();
        for id in models {
            let mut extra = p.models[0].clone();
            extra.id = id.to_string();
            extra.reasoning = Some(true);
            p.models.push(extra);
        }
        me.providers.upsert(p.clone());
        for spec in providers {
            let mut other = p.clone();
            let (id, url) = spec.split_once('@').unwrap_or((spec, &p.base_url));
            other.id = id.into();
            other.base_url = url.into();
            me.providers.upsert(other);
        }
    }

    /// A chat made since chats follow their bot.
    const FOLLOWS: Picked = Picked {
        model: false,
        thinking: false,
        follows: true,
    };

    /// The owner changes the bot in its editor.
    async fn edit_bot(engine: &Engine, change: impl FnOnce(&mut Bot)) {
        let mut bot = engine.0.bot_by_id("bot-scout").unwrap();
        change(&mut bot);
        engine.handle(Request::SaveBot { bot }, None).await.unwrap();
    }

    /// The bot changed without its editor (restored data, another path).
    fn set_bot(me: &Inner, change: impl FnOnce(&mut Bot)) {
        let mut bots = me.bots.write();
        change(bots.iter_mut().find(|b| b.id == "bot-scout").unwrap());
    }

    fn chat(me: &Inner, dir: &std::path::Path, kind: SessionKind) -> Arc<Rt> {
        let bot = me.bot_by_id("bot-scout").unwrap();
        me.create_session(
            Some(dir.display().to_string()),
            None,
            Some("Your chats → @scout".into()),
            kind,
            None,
            None,
            Some(&bot),
        )
        .unwrap()
    }

    fn notices(me: &Inner, rt: &Rt) -> Vec<String> {
        let id = rt.st.lock().info.id.clone();
        me.store
            .entries(&id, 0)
            .unwrap()
            .into_iter()
            .filter_map(|e| match e.body {
                EntryBody::Notice { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    /// An old hand-off chat on one local model while
    /// its bot names another model of the same server follows the bot. An
    /// old chat whose bot is set to another provider stays where it is,
    /// is recorded as picked and says so once: its history never goes to
    /// another provider without a person's act in that chat.
    #[tokio::test]
    async fn an_old_chat_stays_on_its_provider_and_says_so_once() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small"], &["cloud"]);
        me.bots.write().push(scout(Some(m("fixture/model"))));
        let handoff = chat(me, dir.path(), SessionKind::Channel);
        let direct = chat(me, dir.path(), SessionKind::Chat);
        for rt in [&handoff, &direct] {
            rt.st.lock().internal.picked = None;
        }
        set_bot(me, |b| b.model = Some(m("cloud/small")));
        for rt in [&handoff, &direct] {
            me.follow_bot(rt);
            me.follow_bot(rt);
            assert_eq!(rt.st.lock().info.model, m("fixture/model"));
            assert_eq!(
                notices(me, rt),
                [
                    "This chat stays on model. Scout is set to small: pick it in the model menu to switch."
                ]
            );
            assert_eq!(
                rt.st.lock().internal.picked,
                Some(Picked {
                    model: true,
                    thinking: true,
                    follows: false
                })
            );
        }
        // Kept after a restart too: the record is saved.
        let id = direct.st.lock().info.id.clone();
        let (_, stored) = me.store.get_session(&id).unwrap().unwrap();
        assert!(stored.picked.is_some_and(|p| p.model));
    }

    /// Changing anything but the model of an old chat (the thinking level,
    /// fast mode, the title…) is no word about where its history may go:
    /// it stays an old chat, on its provider.
    #[tokio::test]
    async fn only_a_model_pick_decides_where_an_old_chat_goes() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small", "gpt-oss-20b"], &["cloud"]);
        me.bots.write().push(scout(Some(m("cloud/small"))));
        let change = |id: &str, what: &str| Request::UpdateSession {
            session_id: id.into(),
            title: (what == "title").then(|| "Renamed".into()),
            model: None,
            thinking: (what == "thinking").then_some(ThinkingLevel::Low),
            permission: (what == "permission").then_some(PermissionMode::Default),
            pinned: (what == "pinned").then_some(true),
            archived: (what == "archived").then_some(false),
            cwd: (what == "cwd").then(|| dir.path().display().to_string()),
            members: None,
            fast: (what == "fast").then_some(true),
            subagents: (what == "subagents").then_some(false),
        };
        for what in [
            "thinking",
            "fast",
            "title",
            "permission",
            "pinned",
            "archived",
            "cwd",
            "subagents",
        ] {
            // An old chat the owner had moved to a local model by hand.
            let rt = chat(me, dir.path(), SessionKind::Chat);
            let id = {
                let mut st = rt.st.lock();
                st.internal.picked = None;
                st.info.model = m("fixture/gpt-oss-20b");
                st.info.id.clone()
            };
            engine.handle(change(&id, what), None).await.unwrap();
            me.follow_bot(&rt);
            me.follow_bot(&rt);
            assert_eq!(
                rt.st.lock().info.model,
                m("fixture/gpt-oss-20b"),
                "after a change of {what}"
            );
            assert_eq!(
                notices(me, &rt),
                [
                    "This chat stays on gpt-oss-20b. Scout is set to small: pick it in the model menu to switch."
                ],
                "after a change of {what}"
            );
        }
    }

    /// A chat made since chats follow their bot follows the bot's editor
    /// to another provider: that change is the owner's own act there.
    #[tokio::test]
    async fn a_new_chat_follows_its_bot_to_another_provider() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small"], &["cloud"]);
        me.bots.write().push(scout(Some(m("fixture/model"))));
        let rt = chat(me, dir.path(), SessionKind::Channel);
        assert_eq!(rt.st.lock().internal.picked, Some(FOLLOWS));
        edit_bot(&engine, |b| b.model = Some(m("cloud/small"))).await;
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("cloud/small"));
        assert_eq!(notices(me, &rt), ["Now using small, as set for Scout."]);
    }

    /// However else a bot's model comes to be on another provider (restored
    /// data, a role in a settings file, a role fed by another setting, a
    /// name that now matches another provider's model), its chats stay and
    /// say so once, and go on following: the owner setting the model
    /// in person moves them.
    #[tokio::test]
    async fn a_bot_model_nobody_set_knowingly_moves_no_chat_to_another_provider() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small"], &["cloud"]);
        let stays =
            "This chat stays on model. Scout is set to small: pick it in the model menu to switch.";
        // The bot's own model, changed without its editor.
        me.bots.write().push(scout(Some(m("fixture/model"))));
        let rt = chat(me, dir.path(), SessionKind::Channel);
        set_bot(me, |b| b.model = Some(m("cloud/small")));
        me.follow_bot(&rt);
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/model"));
        assert_eq!(notices(me, &rt), [stays]);
        assert_eq!(rt.st.lock().internal.picked, Some(FOLLOWS));
        // Within the provider nothing is asked.
        set_bot(me, |b| b.model = Some(m("fixture/small")));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/small"));
        // A role: written into the settings file, then fed by a role it
        // links to, then by the utility model.
        let roles = |set: &dyn Fn(&mut crate::config::Config)| set(&mut me.config.write());
        roles(&|c| {
            c.models
                .roles
                .insert("garden".into(), "fixture/model".into());
        });
        set_bot(me, |b| b.model = Some(ModelRef::role("garden")));
        let role_chat = chat(me, dir.path(), SessionKind::Chat);
        assert_eq!(role_chat.st.lock().info.model, m("fixture/model"));
        let changes: [&dyn Fn(&mut crate::config::Config); 3] = [
            &|c| {
                c.models.roles.insert("garden".into(), "cloud/small".into());
            },
            &|c| {
                c.models.roles.insert("deep".into(), "cloud/small".into());
                c.models.roles.insert("garden".into(), "@deep".into());
            },
            &|c| {
                c.utility_model = Some("cloud/small".into());
                c.models.roles.insert("garden".into(), "@fast".into());
            },
        ];
        for change in changes {
            roles(change);
            me.follow_bot(&role_chat);
            assert_eq!(role_chat.st.lock().info.model, m("fixture/model"));
            assert_eq!(notices(me, &role_chat), [stays]);
        }
        // The owner sets a role the bot's role only links to: that says
        // nothing about this bot.
        let set_role = |role: &str, model: &str| Request::SetModelRole {
            role: role.into(),
            model: Some(model.into()),
        };
        engine
            .handle(set_role("fast", "cloud/small"), None)
            .await
            .unwrap();
        me.follow_bot(&role_chat);
        assert_eq!(role_chat.st.lock().info.model, m("fixture/model"));
        // The bot's own role is set in person: its chats go along.
        engine
            .handle(set_role("garden", "cloud/small"), None)
            .await
            .unwrap();
        me.follow_bot(&role_chat);
        assert_eq!(role_chat.st.lock().info.model, m("cloud/small"));
        assert_eq!(
            notices(me, &role_chat),
            [stays, "Now using small, as set for Scout."]
        );
    }

    /// An agent's change of the settings: the card names each bot it moves
    /// (worked out from the settings as they would be, whatever the key),
    /// and only the bots it named go to another provider.
    #[tokio::test]
    async fn a_settings_card_names_the_bots_it_moves_and_only_those_follow() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small"], &["cloud"]);
        {
            let mut c = me.config.write();
            c.models
                .roles
                .insert("garden".into(), "fixture/model".into());
            c.models.roles.insert("deep".into(), "@garden".into());
            c.utility_model = Some("fixture/model".into());
        }
        let bot = |id: &str, name: &str, model: Option<ModelRef>| Bot {
            id: id.into(),
            name: name.into(),
            handle: name.to_lowercase(),
            ..scout(model)
        };
        me.bots.write().extend([
            bot("bot-scout", "Scout", Some(ModelRef::role("garden"))),
            bot("bot-relay", "Relay", Some(ModelRef::role("fast"))),
            bot("bot-nova", "Nova", None),
            bot("bot-forge", "Forge", Some(ModelRef::role("deep"))),
            bot("bot-own", "Own", Some(m("fixture/model"))),
        ]);
        let key = |k: &str| crate::tools::settings::parse_key(k).unwrap();
        let moves = |k: &str, v: serde_json::Value| -> Vec<String> {
            me.setting_moves(&key(k), &v)
                .iter()
                .map(|m| format!("{} to {}", m.bot, m.model))
                .collect()
        };
        let to = serde_json::json!("cloud/small");
        // A role, as its key really is (`[models]` holds the roles
        // themselves), and the bot whose role links to it.
        assert_eq!(
            moves("models.garden", to.clone()),
            ["Scout to cloud/small", "Forge to cloud/small"]
        );
        // The utility model feeds @fast.
        assert_eq!(moves("utility_model", to.clone()), ["Relay to cloud/small"]);
        assert_eq!(moves("models.fast", to.clone()), ["Relay to cloud/small"]);
        // The default, by either name.
        assert_eq!(moves("default_model", to.clone()), ["Nova to cloud/small"]);
        assert_eq!(moves("models.default", to.clone()), ["Nova to cloud/small"]);
        // What makes titles, summaries and the memory review is named too.
        let helper = |k: &str, v: &serde_json::Value| me.setting_helper_model(&key(k), v);
        assert_eq!(helper("utility_model", &to).as_deref(), Some("cloud/small"));
        assert_eq!(helper("models.memory", &to).as_deref(), Some("cloud/small"));
        assert_eq!(helper("models.garden", &to), None);
        assert_eq!(
            helper("utility_model", &serde_json::json!("fixture/model")),
            None
        );
        // Nothing about models, a role no bot uses, a value that can't be set.
        assert!(moves("memory.enabled", serde_json::json!(false)).is_empty());
        assert!(moves("models.spare", to.clone()).is_empty());
        let table = serde_json::json!({"garden": "cloud/small"});
        assert!(moves("models.roles", table.clone()).is_empty());
        assert!(
            me.change_setting(&key("models.roles"), &table, &[])
                .is_err()
        );
        // Approved with a card that named Scout only (the settings changed
        // in between): Scout's chat goes, Forge's stays and says why.
        let scout_chat = chat(me, dir.path(), SessionKind::Chat);
        let forge = me.bot_by_id("bot-forge").unwrap();
        let forge_chat = me
            .create_session(
                Some(dir.path().display().to_string()),
                None,
                None,
                SessionKind::Chat,
                None,
                None,
                Some(&forge),
            )
            .unwrap();
        let named = me.setting_moves(&key("models.garden"), &to);
        me.change_setting(&key("models.garden"), &to, &named[..1])
            .unwrap();
        for rt in [&scout_chat, &forge_chat] {
            me.follow_bot(rt);
        }
        assert_eq!(scout_chat.st.lock().info.model, m("cloud/small"));
        assert_eq!(
            notices(me, &scout_chat),
            ["Now using small, as set for Scout."]
        );
        assert_eq!(forge_chat.st.lock().info.model, m("fixture/model"));
        assert_eq!(
            notices(me, &forge_chat),
            [
                "This chat stays on model. Forge is set to small: pick it in the model menu to switch."
            ]
        );
    }

    #[tokio::test]
    async fn a_late_discovery_does_not_overwrite_a_default_or_its_origin() {
        let (engine, _dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        me.config.write().default_model = None;
        // Both discoveries saw no default before either could write it.
        me.choose_default_by_tessera("fixture/first".into());
        me.choose_default_by_tessera("fixture/late".into());
        assert_eq!(
            me.config.read().default_model.as_deref(),
            Some("fixture/first")
        );
        assert!(me.uses_automatic_default(&me.config.read(), "default"));
        engine
            .handle(
                Request::SetDefaultModel {
                    model: m("fixture/model"),
                },
                None,
            )
            .await
            .unwrap();
        me.choose_default_by_tessera("fixture/model".into());
        assert!(!me.uses_automatic_default(&me.config.read(), "default"));
        me.choose_default_by_tessera("fixture/late".into());
        assert_eq!(
            me.config.read().default_model.as_deref(),
            Some("fixture/model")
        );
    }

    /// A sign-in that finds no default set makes the provider's first model
    /// Tessera's own choice of one (every sign-in goes through this): no
    /// chat moves for it. Where that can't be recorded, no default is set.
    #[tokio::test]
    async fn a_sign_in_default_is_tesseras_choice_and_moves_no_chat() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small"], &["cloud"]);
        me.bots.write().push(scout(None));
        let rt = chat(me, dir.path(), SessionKind::Chat);
        // A default that is set stays.
        me.default_to_first_model("cloud");
        assert_eq!(
            me.config.read().default_model.as_deref(),
            Some("fixture/model")
        );
        me.config.write().default_model = None;
        me.default_to_first_model("cloud");
        assert_eq!(
            me.config.read().default_model.as_deref(),
            Some("cloud/model")
        );
        assert!(me.uses_automatic_default(&me.config.read(), "default"));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/model"));
        assert!(notices(me, &rt).is_empty(), "{:?}", notices(me, &rt));
        // The owner picks that very model as the default: an instruction.
        engine
            .handle(
                Request::SetDefaultModel {
                    model: m("cloud/model"),
                },
                None,
            )
            .await
            .unwrap();
        assert!(!me.uses_automatic_default(&me.config.read(), "default"));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("cloud/model"));
    }

    /// A chat a usage limit moved to the next account goes back to the
    /// bot's own account (and nowhere else) without anyone's new word.
    #[tokio::test]
    async fn a_chat_moved_by_a_limit_goes_back_to_the_account_it_came_from() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &[], &["second", "third"]);
        me.bots.write().push(scout(Some(m("fixture/model"))));
        let rt = chat(me, dir.path(), SessionKind::Chat);
        assert!(me.move_to_account(&rt, &m("fixture/model"), &m("second/model")));
        assert_eq!(rt.st.lock().internal.account_from, Some(m("fixture/model")));
        // Not to a third place the bot was put on some other way.
        set_bot(me, |b| b.model = Some(m("third/model")));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("second/model"));
        assert_eq!(
            notices(me, &rt).last().unwrap(),
            "This chat stays on model (second). Scout is set to model (third): pick it in the model menu to switch."
        );
        set_bot(me, |b| b.model = Some(m("fixture/model")));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/model"));
        assert_eq!(rt.st.lock().internal.account_from, None);
    }

    /// A default Tessera set by itself (the first sign-in, the first model
    /// server found) is nobody's instruction: no existing chat moves. A
    /// default the owner sets in person is followed.
    #[tokio::test]
    async fn a_default_tessera_chose_by_itself_moves_no_chat() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small"], &["cloud"]);
        me.bots.write().push(scout(None));
        let recorded = chat(me, dir.path(), SessionKind::Channel);
        let legacy = chat(me, dir.path(), SessionKind::Chat);
        legacy.st.lock().internal.picked = None;
        me.config.write().default_model = None;
        me.choose_default_by_tessera("cloud/small".into());
        assert_eq!(
            me.config.read().default_model.as_deref(),
            Some("cloud/small")
        );
        for rt in [&recorded, &legacy] {
            me.follow_bot(rt);
            assert_eq!(rt.st.lock().info.model, m("fixture/model"));
            assert!(notices(me, rt).is_empty(), "{:?}", notices(me, rt));
        }
        // The owner sets the default in person: the chat made since follows.
        me.config.write().default_model = Some("fixture/small".into());
        me.follow_bot(&recorded);
        assert_eq!(recorded.st.lock().info.model, m("fixture/small"));
        assert_eq!(
            notices(me, &recorded),
            ["Now using small, as set for Scout."]
        );
    }

    #[tokio::test]
    async fn an_automatic_default_moves_no_chat_through_a_role() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small"], &["cloud"]);
        me.bots.write().push(scout(Some(ModelRef::role("default"))));
        let rt = chat(me, dir.path(), SessionKind::Chat);
        let set_default = || Request::SetDefaultModel {
            model: m("cloud/model"),
        };
        // Even a provider the owner chose before is not a new instruction
        // when that setting is gone and a sign-in chooses it again.
        engine.handle(set_default(), None).await.unwrap();
        me.config.write().default_model = None;
        me.choose_default_by_tessera("cloud/model".into());
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/model"));
        assert!(notices(me, &rt).is_empty());
        // Through a chain, even on the same provider.
        me.config.write().set_role("garden", Some("@fast")).unwrap();
        me.config
            .write()
            .set_role("fast", Some("@default"))
            .unwrap();
        set_bot(me, |b| b.model = Some(ModelRef::role("garden")));
        me.config.write().default_model = None;
        me.choose_default_by_tessera("fixture/small".into());
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/model"));
        assert!(notices(me, &rt).is_empty());
        // The same model, named independently, still counts.
        me.config
            .write()
            .set_role("garden", Some("fixture/small"))
            .unwrap();
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/small"));
        set_bot(me, |b| b.model = Some(ModelRef::role("default")));
        engine.handle(set_default(), None).await.unwrap();
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("cloud/model"));
    }

    #[tokio::test]
    async fn an_automatic_default_is_not_a_room_speakers_model() {
        let (engine, _dir, rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &[], &["cloud"]);
        me.bots.write().push(scout(None));
        {
            let mut st = rt.st.lock();
            st.info.kind = SessionKind::Channel;
            st.info.members.push("bot-scout".into());
            st.speaker = Some("bot-scout".into());
        }
        me.config
            .write()
            .set_role("garden", Some("@default"))
            .unwrap();
        me.config.write().default_model = None;
        me.choose_default_by_tessera("cloud/model".into());
        for role in [None, Some("default"), Some("garden")] {
            set_bot(me, |b| b.model = role.map(ModelRef::role));
            assert_eq!(me.effective_model(&rt.st.lock()), m("fixture/model"));
        }
        set_bot(me, |b| b.model = Some(ModelRef::role("default")));
        engine
            .handle(
                Request::SetDefaultModel {
                    model: m("cloud/model"),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(me.effective_model(&rt.st.lock()), m("cloud/model"));
    }

    #[tokio::test]
    async fn an_automatic_default_cannot_take_over_a_failing_turn() {
        let (engine, _dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &[], &["cloud", "backup"]);
        {
            let mut cfg = me.config.write();
            cfg.default_model = None;
            cfg.set_role("spare", Some("@default")).unwrap();
            cfg.models.fallback.insert(
                "fixture/model".into(),
                vec!["@spare".into(), "@default".into(), "backup/model".into()],
            );
        }
        let fallbacks = || me.fallback_candidates(&m("fixture/model"));
        me.choose_default_by_tessera("cloud/model".into());
        assert_eq!(fallbacks(), [m("backup/model")]);
        engine
            .handle(
                Request::SetDefaultModel {
                    model: m("cloud/model"),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(fallbacks(), [m("cloud/model"), m("backup/model")]);
    }

    #[tokio::test]
    async fn turning_off_continue_on_next_explains_the_other_account_once() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &[], &["second"]);
        me.bots.write().push(scout(Some(m("fixture/model"))));
        let rt = chat(me, dir.path(), SessionKind::Chat);
        me.config.write().accounts.continue_on_next = true;
        me.providers.plan_limits().record(
            "fixture",
            vec![PlanLimit {
                window: "five_hour".into(),
                label: "5-hour limit".into(),
                used_percent: Some(100.0),
                status: None,
                resets_at: Some(now_ms() + 3_600_000),
                updated_at: now_ms(),
            }],
            crate::limits::Report::All,
        );
        assert!(me.move_to_account(&rt, &m("fixture/model"), &m("second/model")));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("second/model"));
        assert_eq!(notices(me, &rt).len(), 1);
        me.config.write().accounts.continue_on_next = false;
        me.follow_bot(&rt);
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("second/model"));
        assert_eq!(
            &notices(me, &rt)[1..],
            ["Still using second: fixture reached its limit."]
        );
        me.providers
            .plan_limits()
            .record("fixture", vec![], crate::limits::Report::All);
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/model"));
    }

    #[tokio::test]
    async fn an_old_chat_can_return_from_a_limit_switch_but_not_guess_its_origin() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &[], &["second"]);
        me.bots.write().push(scout(Some(m("fixture/model"))));
        me.config.write().accounts.continue_on_next = true;
        let rt = chat(me, dir.path(), SessionKind::Chat);
        rt.st.lock().internal.picked = None;
        assert!(me.move_to_account(&rt, &m("fixture/model"), &m("second/model")));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/model"));
        // A rollback that erased both records is indistinguishable from a
        // person choosing the second account. Don't infer a return trip.
        {
            let mut st = rt.st.lock();
            st.info.model = m("second/model");
            st.internal = SessionInternal::default();
        }
        me.follow_bot(&rt);
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("second/model"));
        assert!(rt.st.lock().internal.picked.is_some_and(|p| p.model));
        assert_eq!(
            notices(me, &rt)
                .iter()
                .filter(|s| s.starts_with("This chat stays"))
                .count(),
            1
        );
    }
    /// A turn a restart cut off goes on with the model it was on, even if
    /// the bot's model changed meanwhile: its open tool calls came from that
    /// model. The next turn a new message starts follows the bot.
    #[tokio::test]
    async fn a_turn_continued_after_a_restart_keeps_its_model() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small"], &[]);
        me.bots.write().push(scout(Some(m("fixture/model"))));
        let rt = chat(me, dir.path(), SessionKind::Channel);
        let id = rt.st.lock().info.id.clone();
        set_bot(me, |b| b.model = Some(m("fixture/small")));
        // The model is decided as the turn starts, before its first wait
        // (the fixture's provider is not there, so it waits on that).
        let model_once_started = |want: ModelRef| {
            let rt = rt.clone();
            async move {
                let mut started = false;
                for _ in 0..400 {
                    let (status, model) = {
                        let st = rt.st.lock();
                        (st.info.status, st.info.model.clone())
                    };
                    started |= status != SessionStatus::Idle;
                    if started && model == want {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                }
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                assert!(started, "the turn started");
                rt.st.lock().info.model.clone()
            }
        };
        let stop = || async {
            engine
                .handle(
                    Request::AbortTurn {
                        session_id: id.clone(),
                    },
                    None,
                )
                .await
                .unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(30), engine.wait_idle(&id))
                .await
                .unwrap();
        };
        me.cut_off.lock().insert(id.clone());
        me.resume_one(rt.clone());
        assert_eq!(
            model_once_started(m("fixture/model")).await,
            m("fixture/model")
        );
        stop().await;
        assert!(notices(me, &rt).iter().all(|n| !n.starts_with("Now using")));
        me.send(
            &id,
            vec![ContentPart::text("go on")],
            Delivery::Auto,
            vec![],
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            model_once_started(m("fixture/small")).await,
            m("fixture/small")
        );
        stop().await;
    }

    #[tokio::test]
    async fn a_custom_model_id_from_the_providers_settings_is_followed() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["my-fine-tune"], &[]);
        let listed = me.providers.model_info(&m("fixture/model")).unwrap();
        assert!(me.providers.set_discovered("fixture", vec![listed]));
        me.bots.write().push(scout(Some(m("fixture/model"))));
        let rt = chat(me, dir.path(), SessionKind::Channel);
        set_bot(me, |b| b.model = Some(m("fixture/my-fine-tune")));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/my-fine-tune"));
        set_bot(me, |b| b.model = Some(m("fixture/gone")));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/my-fine-tune"));
        assert!(
            notices(me, &rt)
                .last()
                .is_some_and(|n| n.contains("is no longer offered by its provider")),
            "{:?}",
            notices(me, &rt)
        );
    }

    #[tokio::test]
    async fn old_chats_follow_their_bot_and_old_duty_chats_keep_theirs() {
        // What older servers stored: no record of who picked the model.
        let stored: SessionInternal = serde_json::from_str("{\"revision\": 3}").unwrap();
        assert_eq!(stored.picked, None);
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small"], &[]);
        me.bots.write().push(scout(Some(m("fixture/model"))));
        let handoff = chat(me, dir.path(), SessionKind::Channel);
        let direct = chat(me, dir.path(), SessionKind::Chat);
        let duty = chat(me, dir.path(), SessionKind::Job);
        for rt in [&handoff, &direct, &duty] {
            assert_eq!(rt.st.lock().info.model, m("fixture/model"));
            rt.st.lock().internal.picked = None;
        }
        set_bot(me, |b| b.model = Some(m("fixture/small")));
        for rt in [&handoff, &direct, &duty] {
            me.follow_bot(rt);
        }
        assert_eq!(handoff.st.lock().info.model, m("fixture/small"));
        assert_eq!(direct.st.lock().info.model, m("fixture/small"));
        assert_eq!(duty.st.lock().info.model, m("fixture/model"));
        assert_eq!(
            notices(me, &handoff),
            ["Now using small, as set for Scout."]
        );
        assert_eq!(notices(me, &direct), ["Now using small, as set for Scout."]);
        assert!(notices(me, &duty).is_empty());
        // Recorded now, and said once: the next turn adds nothing.
        assert_eq!(handoff.st.lock().internal.picked, Some(FOLLOWS));
        me.follow_bot(&handoff);
        assert_eq!(notices(me, &handoff).len(), 1);
    }

    #[tokio::test]
    async fn a_model_that_cannot_be_used_keeps_the_chat_and_says_so_once() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(
            me,
            &["small"],
            &["spare", "hosted@https://models.example.invalid/v1"],
        );
        me.bots.write().push(scout(Some(m("fixture/model"))));
        let rt = chat(me, dir.path(), SessionKind::Channel);
        // A provider removed after the bot was set to it.
        edit_bot(&engine, |b| b.model = Some(m("spare/model"))).await;
        assert!(me.providers.remove("spare"));
        me.follow_bot(&rt);
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/model"));
        assert_eq!(
            notices(me, &rt),
            [
                "Still using model: model, set for Scout, can't be used because its provider was removed."
            ]
        );
        // A hosted provider nobody signed in to.
        edit_bot(&engine, |b| b.model = Some(m("hosted/model"))).await;
        me.follow_bot(&rt);
        // A role that no longer exists.
        set_bot(me, |b| b.model = Some(ModelRef::role("gone")));
        me.follow_bot(&rt);
        me.follow_bot(&rt);
        let said = notices(me, &rt);
        assert_eq!(said.len(), 3, "{said:?}");
        assert_eq!(
            said[1],
            "Still using model: model, set for Scout, can't be used until its provider is signed in again."
        );
        assert!(
            said[2].starts_with(
                "Still using model: the model set for Scout can't be found (no model role `@gone`"
            ),
            "{said:?}"
        );
        assert_eq!(rt.st.lock().info.model, m("fixture/model"));
        // Usable again: the chat follows and the next problem is said anew.
        set_bot(me, |b| b.model = Some(m("fixture/small")));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/small"));
        assert_eq!(rt.st.lock().internal.bot_model_skipped, None);
        assert_eq!(notices(me, &rt)[3], "Now using small, as set for Scout.");
    }

    #[tokio::test]
    async fn a_role_bot_follows_the_role_as_it_changes() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        setup(me, &["small"], &[]);
        me.config
            .write()
            .models
            .roles
            .insert("garden".into(), "fixture/model".into());
        me.bots.write().push(scout(Some(ModelRef::role("garden"))));
        let rt = chat(me, dir.path(), SessionKind::Chat);
        assert_eq!(rt.st.lock().info.model, m("fixture/model"));
        me.follow_bot(&rt);
        assert!(notices(me, &rt).is_empty());
        me.config
            .write()
            .models
            .roles
            .insert("garden".into(), "fixture/small".into());
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.model, m("fixture/small"));
        assert_eq!(notices(me, &rt), ["Now using small, as set for Scout."]);
    }

    #[tokio::test]
    async fn thinking_follows_the_bot_unless_a_person_picked_it() {
        let (engine, dir, _rt) = test_support::engine().await;
        let me = &engine.0;
        // A family with thinking levels on a server of the user's.
        setup(me, &["gpt-oss-20b"], &[]);
        me.bots.write().push(scout(Some(m("fixture/gpt-oss-20b"))));
        set_bot(me, |b| b.thinking = Some(ThinkingLevel::High));
        let rt = chat(me, dir.path(), SessionKind::Channel);
        let info = me.providers.model_info(&m("fixture/gpt-oss-20b"));
        let high = session_thinking(info.as_ref(), Some(ThinkingLevel::High));
        let low = session_thinking(info.as_ref(), Some(ThinkingLevel::Low));
        assert_ne!(high, low, "the fixture model offers both levels");
        assert_eq!(rt.st.lock().info.thinking, high);
        set_bot(me, |b| b.thinking = Some(ThinkingLevel::Low));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.thinking, low);
        // The chat's own level shows it; nothing is said about it.
        assert!(notices(me, &rt).is_empty());
        // A person's level for this chat stays.
        rt.st.lock().internal.picked = Some(Picked {
            model: false,
            thinking: true,
            follows: true,
        });
        set_bot(me, |b| b.thinking = Some(ThinkingLevel::High));
        me.follow_bot(&rt);
        assert_eq!(rt.st.lock().info.thinking, low);
    }
}
