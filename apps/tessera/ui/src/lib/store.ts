// Central reactive store. Server events are applied incrementally; RPC
// wrappers live in `api`. Everything the UI renders about the server comes
// from here.
import { motionMs } from "./motion";
import { batch, createMemo, createSignal } from "solid-js";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import type { ApprovalRequest } from "../proto/ApprovalRequest";
import type { Attachment } from "../proto/Attachment";
import type { CloudflareZone } from "../proto/CloudflareZone";
import type { MosaicLayout } from "../proto/MosaicLayout";
import type { RemoteStatus } from "../proto/RemoteStatus";
import type { SecretKind } from "../proto/SecretKind";
import type { ChatSecretChoice } from "../proto/ChatSecretChoice";
import type { SetupStatus } from "../proto/SetupStatus";
import type { ClaudeCodeInfo } from "../proto/ClaudeCodeInfo";
import type { AccountSettings } from "../proto/AccountSettings";
import type { ProviderKind } from "../proto/ProviderKind";
import type { Guide } from "../proto/Guide";
import type { ApprovalDecision } from "../proto/ApprovalDecision";
import type { AssistantPart } from "../proto/AssistantPart";
import type { Bot } from "../proto/Bot";
import type { ContentPart } from "../proto/ContentPart";
import type { PictureRef } from "../proto/PictureRef";
import type { Delivery } from "../proto/Delivery";
import type { DeviceInfo } from "../proto/DeviceInfo";
import type { DirEntry } from "../proto/DirEntry";
import type { Entry } from "../proto/Entry";
import type { Event } from "../proto/Event";
import type { Job } from "../proto/Job";
import type { MemoryState } from "../proto/MemoryState";
import type { MemoryTarget } from "../proto/MemoryTarget";
import type { ModelInfo } from "../proto/ModelInfo";
import type { ModelRef } from "../proto/ModelRef";
import type { HelperLimits } from "../proto/HelperLimits";
import type { HelperSettings } from "../proto/HelperSettings";
import type { ModelRoles } from "../proto/ModelRoles";
import type { BoardContent } from "../proto/BoardContent";
import type { PairingCode } from "../proto/PairingCode";
import type { PermissionMode } from "../proto/PermissionMode";
import type { ProviderInfo } from "../proto/ProviderInfo";
import type { ProviderSpec } from "../proto/ProviderSpec";
import type { QueuedMessage } from "../proto/QueuedMessage";
import type { RemoteAccessInfo } from "../proto/RemoteAccessInfo";
import type { Request } from "../proto/Request";
import type { RewindResult } from "../proto/RewindResult";
import type { RunningTool } from "../proto/RunningTool";
import type { SearchHit } from "../proto/SearchHit";
import type { SecretInfo } from "../proto/SecretInfo";
import type { ServerInfo } from "../proto/ServerInfo";
import type { SessionListPage } from "../proto/SessionListPage";
import type { SessionListCursor } from "../proto/SessionListCursor";
import type { SessionInfo } from "../proto/SessionInfo";
import type { SessionSnapshot } from "../proto/SessionSnapshot";
import type { SkillInfo } from "../proto/SkillInfo";
import type { SmallMode } from "../proto/SmallMode";
import type { ThinkingLevel } from "../proto/ThinkingLevel";
import type { Transcript } from "../proto/Transcript";
import type { VoiceConfig } from "../proto/VoiceConfig";
import type { SpeechAudio } from "../proto/SpeechAudio";
import type { WebSearchInfo } from "../proto/WebSearchInfo";
import type { AskAnswer } from "../proto/AskAnswer";
import type { Whiteboard } from "../proto/Whiteboard";
import type { Note } from "../proto/Note";
import type { NoteInfo } from "../proto/NoteInfo";
import type { NoteVersion } from "../proto/NoteVersion";
import { connectionGeneration } from "./connectionGeneration";
import { backend } from "./backend";
import { machinesChanged } from "./machines";
import { heardNow, heardThen, type ClientConfig, type ConnectionStatus } from "./transport";
import { inPicture } from "./picture";
import type { NewChatDraft } from "./workspace";
import { toast } from "./ui";
import { lsGet, lsSet, reducedMotion } from "./util";

export type ToolResultEntry = Extract<Entry, { kind: "tool_result" }>;
export type AssistantEntry = Extract<Entry, { kind: "assistant" }>;

export interface StreamState {
  /** Tool-call `arguments` are the raw (possibly partial) JSON string while streaming. */
  content: AssistantPart[];
  model: ModelRef;
  startedAt: number;
  /** `stream_ended` received; kept visible until the final entry arrives to avoid flicker. */
  ended: boolean;
  /** Bot id of the speaker (bot chats, channels). */
  author?: string;
  thinkStart?: number;
  thinkEnd?: number;
  thinkingSummary?: boolean;
  inputBytes?: Partial<Record<number, number>>;
}

export interface LiveTool extends RunningTool {
  startedAt: number;
}

/** A message written here, from the tap on Send until it has its place in the chat's history (lib/send.ts). */
export interface PendingSend {
  id: string;
  paneId?: string;
  content: ContentPart[];
  /** The files sent with it (pictures are in `content`). */
  files: Attachment[];
  delivery: Delivery;
  voice?: boolean;
  at: number;
  /** Its words are the chat's goal (`/goal`). */
  goal?: boolean;
  /** On its way right now. */
  going?: boolean;
  /** Couldn't go yet, or no answer came: it goes with the next connection. */
  waits?: boolean;
  /** The server has it. Its pictures are needed here until it has its place. */
  sent?: boolean;
  /** Why the server won't take it. */
  refused?: string;
  /** The message it takes the place of, and whether the files changed since then go back too (lib/rewindAction.ts). */
  edits?: { seq: number; ts: number; files: boolean };
  /** Saved on this device, so closing the app doesn't lose it. */
  kept?: boolean;
}

export interface SessionState {
  info: SessionInfo;
  entries: Entry[];
  /** Invalidates history-derived views when entries are rewritten without changing the array's length. */
  entriesVersion: number;
  /** Server revision of destructive history edits, independent of sequence numbers. */
  historyRevision: number;
  /** tool_result entries by call_id. */
  results: Record<string, ToolResultEntry>;
  loaded: boolean;
  loading: boolean;
  /** Older entries are fetched only as the user reaches the top. */
  hasOlderHistory: boolean;
  loadingOlderHistory: boolean;
  streaming: StreamState | null;
  running: Record<string, LiveTool>;
  /** Commands that go on in the background (`info.commands`), and what they have printed. No turn waits for them. */
  background: Record<string, LiveTool>;
  approvals: ApprovalRequest[];
  /** Messages waiting for the busy agent: what is for now first (`inChat`), then follow-ups. */
  queued: QueuedMessage[];
  /** Messages sent from here that have no place in the chat's history yet. */
  pending: PendingSend[];
  /** Locally measured thinking time per assistant entry seq. */
  thinkMs: Record<number, number>;
  /** Locally measured tool run time per call id. */
  toolMs: Record<string, number>;
  /** When the current turn started (client clock), while busy. */
  turnStart: number | null;
  /** When `info.status` last changed (client clock): how long it has been compacting, say. */
  statusSince: number;
  /** History after entry `from` is being rewound: those rows fade out, then go. `local`: this device asked. */
  rewind: { from: number; local: boolean } | null;
  /** Gone on the server. It stays here for what was written into it and never arrived. */
  deleted?: boolean;
}

/** A new chat whose first messages are written and which the server has not made yet. */
export interface StartingChat extends SessionState {
  start: {
    paneId: string;
    /** What the tile showed then (lib/workspace.ts `paneReplacement`). */
    revision: number;
    draft: NewChatDraft;
    /** The chat made for it, while its settings are on their way. */
    made?: string;
  };
}

export interface ProgressStep {
  step: string;
  done: boolean;
  error?: string;
}

export interface AppState {
  conn: ConnectionStatus;
  everConnected: boolean;
  ready: boolean;
  server: ServerInfo | null;
  config: ClientConfig | null;
  sessions: Record<string, SessionState>;
  starting: Record<string, StartingChat>;
  sessionsLoaded: boolean;
  archived: SessionInfo[] | null;
  providers: ProviderInfo[];
  providersLoaded: boolean;
  jobs: Job[];
  bots: Bot[];
  botsLoaded: boolean;
  /** Live `setup_progress` steps by task (e.g. "cloudflare"). */
  progress: Record<string, ProgressStep[]>;
  /** Whiteboards by id (every chat's). */
  boards: Record<string, Whiteboard>;
  /** The notes library, by id (newest first when listed). */
  notes: Record<string, NoteInfo>;
  notesLoaded: boolean;
  /** Questions answered from this device, by their id: they stand until the chat's own line for them has come. */
  answered: Record<string, { board: Whiteboard; answer: AskAnswer; seq: number }>;
}

export const [state, setState] = createStore<AppState>({
  conn: { state: "disconnected", serverId: null, endpoint: null, error: null },
  everConnected: false,
  ready: false,
  server: null,
  config: null,
  sessions: {},
  starting: {},
  sessionsLoaded: false,
  archived: null,
  providers: [],
  providersLoaded: false,
  jobs: [],
  bots: [],
  botsLoaded: false,
  progress: {},
  boards: {},
  notes: {},
  notesLoaded: false,
  answered: {},
});

// ── hooks the workspace registers (avoids an import cycle) ───────────────

let openSessionIds: () => string[] = () => [];
/** Those the app begins with. */
let firstSessionIds: () => string[] = () => [];
export function setOpenSessionsProvider(open: () => string[], first: () => string[]) {
  openSessionIds = open;
  firstSessionIds = first;
}
const removedListeners = new Set<(id: string, lost?: boolean) => void>();
const mosaicListeners = new Set<(layout: MosaicLayout) => void>();
/** Another device changed the shared mosaic layout. */
export function onMosaicsChanged(cb: (layout: MosaicLayout) => void) {
  mosaicListeners.add(cb);
  return () => mosaicListeners.delete(cb);
}
const noteListeners = new Set<(e: { type: "note_updated"; note: NoteInfo } | { type: "note_removed"; id: string }) => void>();
/** A note changed or went away (note tiles follow). */
export function onNoteEvent(cb: (e: { type: "note_updated"; note: NoteInfo } | { type: "note_removed"; id: string }) => void) {
  noteListeners.add(cb);
  return () => noteListeners.delete(cb);
}
const boardRemovedListeners = new Set<(id: string) => void>();
/** A whiteboard was deleted (its tiles close). */
export function onBoardRemoved(cb: (id: string) => void) {
  boardRemovedListeners.add(cb);
  return () => boardRemovedListeners.delete(cb);
}
const bootListeners = new Set<(again: boolean) => void>();
/** Called after every successful (re)connect, once the lists are loaded; `again`: on the same connection, after lost events. */
export function onBootstrapped(cb: (again: boolean) => void) {
  bootListeners.add(cb);
  return () => bootListeners.delete(cb);
}
/** Forget the live progress of a task before starting it again. */
export const resetProgress = (task: string) => setState("progress", task, []);
export function onSessionRemoved(cb: (id: string, lost?: boolean) => void) {
  removedListeners.add(cb);
  return () => removedListeners.delete(cb);
}

// ── RPC ──────────────────────────────────────────────────────────────────

export function call<T>(req: Request, beforeSend?: () => void): Promise<T> {
  return backend.call<T>(req, undefined, beforeSend);
}

type SessionPatch = {
  title?: string;
  model?: ModelRef;
  thinking?: ThinkingLevel;
  permission?: PermissionMode;
  pinned?: boolean;
  archived?: boolean;
  cwd?: string;
  members?: string[];
  fast?: boolean;
  subagents?: boolean;
};

// Voice is connection-scoped: cancel work without cutting off the chat socket.
function voiceCall<T>(req: Extract<Request, { method: "transcribe" | "speak" }>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(new DOMException("Voice canceled", "AbortError"));
  const operation = crypto.randomUUID(), generation = connectionGeneration();
  const work = backend.call<T>({ ...req, params: { ...req.params, operation } } as Request, signal);
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      if (generation === connectionGeneration()) void backend.call({ method: "cancel_voice", params: { operation } }, new AbortController().signal).catch(() => {});
      reject(new DOMException("Voice canceled", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}
// Tuple union keeps the exact method/params pairing checked by Request, while
// sharing the emitted object-building code across the eager API surface.
type RequestArgs<R = Request> = R extends { method: infer M; params: infer P }
  ? [method: M, params: P] : R extends { method: infer M } ? [method: M] : never;
const rpc = <T>(...args: RequestArgs) => call<T>({ method: args[0], params: args[1] } as Request);
const bare = <T>(method: Extract<RequestArgs, [method: string]>[0]) => () => call<T>({ method } as Request);

export const api = {
  hello: () => rpc<ServerInfo>("hello", { client: "tessera-ui", version: __APP_VERSION__ }),
  listSessionPage: (archived = false, before: SessionListCursor | null = null, include_ids: string[] = []) =>
    rpc<SessionListPage>("list_session_page", { archived, before, include_ids, limit: 100 }),
  listSessions: (archived = false) => rpc<SessionInfo[]>("list_sessions", { archived }),
  createSession: (o: { cwd?: string | null; model?: ModelRef | null; title?: string | null; botId?: string | null; private?: boolean } = {}) =>
    rpc<SessionInfo>("create_session", { cwd: o.cwd ?? null, model: o.model ?? null, title: o.title ?? null, bot_id: o.botId ?? null, private: !!o.private }),
  getSession: (session_id: string, since_seq?: number, page?: { before_seq?: number }) =>
    call<SessionSnapshot>(page ? {
      method: "get_session_page",
      params: { session_id, before_seq: page.before_seq, limit: 120 },
    } : {
      method: "get_session",
      params: since_seq === undefined ? { session_id } : { session_id, since_seq },
    }).catch((error) => {
      // Old servers do not know this opt-in request. Keep their full-history path.
      if (page && (error as { code?: string }).code === "bad_request"
        && /unknown (variant|method)|not implemented/i.test(String((error as { message?: string }).message)))
        return rpc<SessionSnapshot>("get_session", { session_id });
      throw error;
    }),
  updateSession: (session_id: string, p: SessionPatch) =>
    rpc<SessionInfo>("update_session", {
        session_id,
        title: p.title ?? null,
        model: p.model ?? null,
        thinking: p.thinking ?? null,
        permission: p.permission ?? null,
        pinned: p.pinned ?? null,
        archived: p.archived ?? null,
        cwd: p.cwd ?? null,
        members: p.members ?? null,
        fast: p.fast ?? null,
        subagents: p.subagents ?? null,
    }),
  setSessionDaybreak: (session_id: string, enabled: boolean) => rpc<SessionInfo>("set_session_daybreak", { session_id, enabled }),
  deleteSession: (session_id: string) => rpc<null>("delete_session", { session_id }),
  /** An empty goal clears it. `client_id`: as a message of the person's, which a chat at rest begins to work on. */
  setGoal: (session_id: string, goal: string, client_id?: string) => rpc<SessionInfo>("set_goal", { session_id, goal, start: !!client_id, client_id }),
  /** Take back something that was allowed for the rest of a chat. */
  takeBack: (session_id: string, id: string) => rpc<SessionInfo>("take_back", { session_id, id }),
  /** Use the id when available, with the index for older servers. */
  dequeue: (session_id: string, index: number, id?: string) => rpc<null>("dequeue", { session_id, index, id }),
  steerQueued: (session_id: string, index: number, id?: string) => rpc<null>("steer_queued", { session_id, index, id }),
  interruptQueued: (session_id: string, index: number, id: string, beforeSend: () => void) =>
    call<null>({ method: "interrupt_queued", params: { session_id, index, id } }, beforeSend),
  listBoards: (session_id?: string) => rpc<Whiteboard[]>("list_boards", session_id ? { session_id } : {}),
  getBoard: (id: string) => rpc<Whiteboard>("get_board", { id }),
  /**
   * Show something beside a chat yourself (a web page, an image, notes): a board the agent can look at.
   * `placed`: this device already shows it in a tile of its own, so the server adds none.
   */
  createBoard: (session_id: string, title: string, content: BoardContent, placed = false) =>
    rpc<Whiteboard>("create_board", { session_id, title, content, placed }),
  /** Removes the board and its tiles everywhere. */
  deleteBoard: (id: string) => rpc<null>("delete_board", { id }),
  answerBoard: (id: string, ask_id: string, answer: AskAnswer) => rpc<null>("answer_board", { id, ask_id, answer }),
  /** Where the server serves an HTML board as a page (browser UI on the server's machine). */
  boardLink: (id: string) => rpc<{ path: string }>("board_link", { id }),
  forkSession: (session_id: string, at_seq?: number) =>
    rpc<SessionInfo>("fork_session", at_seq === undefined ? { session_id } : { session_id, at_seq }),
  /** Undo what happened after entry `to_seq` (the last one kept): the files, the conversation or both. */
  rewind: (session_id: string, to_seq: number, o: { files: boolean; conversation: boolean; dryRun?: boolean }) =>
    rpc<RewindResult>("rewind", { session_id, to_seq, files: o.files, conversation: o.conversation, dry_run: !!o.dryRun }),
  send: (session_id: string, content: ContentPart[], delivery: Delivery = "steer", attachments: Attachment[] = [], voice?: boolean, client_id?: string, beforeSend?: () => void) =>
    call<null>({ method: "send", params: { session_id, content, delivery, attachments, voice, client_id } }, beforeSend),
  abort: (session_id: string, method: "abort" | "abort_turn" | "abort_all" = "abort") => rpc<null>(method, { session_id }),
  /** The one command its call started, in the turn or in the background. False: it has ended already. */
  stopCommand: (session_id: string, call_id: string) => rpc<boolean>("stop_command", { session_id, call_id }),
  tryAgain: (session_id: string) => rpc<SessionInfo>("try_again", { session_id }),
  compact: (session_id: string, instructions?: string) =>
    rpc<null>("compact", { session_id, instructions: instructions?.trim() || null }),
  respondApproval: (session_id: string, request_id: string, decision: ApprovalDecision) =>
    rpc<null>("respond_approval", { session_id, request_id, decision }),
  search: (query: string, limit = 30) => rpc<SearchHit[]>("search", { query, limit }),
  listProviders: (refresh = false) => rpc<ProviderInfo[]>("list_providers", { refresh }),
  saveProvider: (spec: ProviderSpec) => rpc<ProviderInfo>("save_provider", { spec }),
  removeProvider: (id: string) => rpc<null>("remove_provider", { id }),
  completeOauth: (provider: string, input: string) =>
    rpc<ProviderInfo>("complete_oauth", { provider, input }),
  logout: (provider: string) => rpc<null>("logout", { provider }),
  setDefaultModel: (model: ModelRef) => rpc<null>("set_default_model", { model }),
  /** Small model mode for one model ("auto" goes back to Tessera's choice); providers_changed follows. */
  setModelSmall: (provider: string, model: string, mode: SmallMode) =>
    rpc<null>("set_model_small", { provider, model, mode }),
  /** The helper limits of chats that didn't choose their own, and the server's capacity. */
  getHelpers: bare<HelperSettings>("get_helpers"),
  /** Those defaults (`[agent] max_subagents`, `subagent_steps`, `subagent_minutes`); used at once. */
  setHelpers: (at_once: number, steps?: number, minutes?: number, enabled?: boolean) =>
    rpc<HelperSettings>("set_helpers", { at_once, steps, minutes, enabled }),
  /** One chat's own helper limits (left out: the server's default; 0: no limit). */
  setChatHelpers: (session_id: string, limits: HelperLimits) =>
    rpc<SessionInfo>("set_chat_helpers", { session_id, limits }),
  /** Tessera's model roles (default, utility, memory…) and the user's own. */
  getModelRoles: bare<ModelRoles>("get_model_roles"),
  listBots: bare<Bot[]>("list_bots"),
  saveBot: (bot: Bot) => rpc<Bot>("save_bot", { bot }),
  deleteBot: (id: string) => rpc<null>("delete_bot", { id }),
  createChannel: (title: string, members: string[], cwd?: string | null) =>
    rpc<SessionInfo>("create_channel", { title, members, cwd: cwd ?? null }),
  listJobs: bare<Job[]>("list_jobs"),
  saveJob: (job: Job) => rpc<Job>("save_job", { job }),
  deleteJob: (id: string) => rpc<null>("delete_job", { id }),
  runJob: (id: string) => rpc<SessionInfo | null>("run_job", { id }),
  cleanJobChats: (id: string, apply: boolean) => rpc<number>("clean_job_chats", { id, apply }),
  getMemory: bare<MemoryState>("get_memory"),
  setMemory: (target: MemoryTarget, content: string) =>
    rpc<MemoryState>("set_memory", { target, content }),
  moveProfileEntry: (entry: string, personal: boolean) =>
    rpc<MemoryState>("move_profile_entry", { entry, personal }),
  listSkills: (cwd?: string | null) => rpc<SkillInfo[]>("list_skills", { cwd: cwd ?? null }),
  readSkill: (name: string, cwd?: string | null) => rpc<string>("read_skill", { name, cwd: cwd ?? null }),
  deleteSkill: (name: string, cwd?: string | null) => rpc<null>("delete_skill", { name, cwd: cwd ?? null }),
  listDevices: bare<DeviceInfo[]>("list_devices"),
  revokeDevice: (id: string) => rpc<null>("revoke_device", { id }),
  createPairing: bare<PairingCode>("create_pairing"),
  listDir: (path: string) => rpc<DirEntry[]>("list_dir", { path }),
  /** "New folder": one folder, `name`, inside the existing folder `parent` (the server's own rules for names). */
  createDir: (parent: string, name: string) => rpc<DirEntry>("create_dir", { parent, name }),
  listSecrets: bare<SecretInfo[]>("list_secrets"),
  setSecret: (name: string, value: string) => rpc<null>("set_secret", { name, value }),
  deleteSecret: (name: string) => rpc<null>("delete_secret", { name }),
  /** The user's answer about a secret kept for one chat (`SecretInfo.chat`): save it, keep it there, or forget it. */
  decideChatSecret: (session_id: string, name: string, choice: ChatSecretChoice) =>
    rpc<null>("decide_chat_secret", { session_id, name, choice }),
  /** Values are write-only; an empty field value keeps what is stored. `bots` (null: any chat), `on_server`,
   * `on_machines` left out keep what is set; `new_name` renames it; `machines_default` makes its machines follow
   * the setting for all passwords (or its own `on_machines`). */
  saveSecret: (p: {
    name: string;
    kind: SecretKind;
    description: string;
    fields: Record<string, string>;
    remove_fields?: string[];
    ask: boolean;
    hosts: string[];
    bots?: string[] | null;
    on_server?: boolean;
    on_machines?: string[];
    new_name?: string;
    machines_default?: boolean;
  }) => rpc<SecretInfo>("save_secret", { ...p, remove_fields: p.remove_fields ?? [] }),
  setupStatus: bare<SetupStatus>("setup_status"),
  completeSetup: bare<null>("complete_setup"),
  /** The user's own Claude Code on the server: installed? signed in? (`refresh`: ask it again). */
  /** One Claude account's Claude Code (default: the usual one). */
  claudeCodeStatus: (refresh = false, provider?: string) => rpc<ClaudeCodeInfo>("claude_code_status", { refresh, ...(provider && provider !== "claude-code" ? { provider } : {}) }),
  /** Another ChatGPT or Claude subscription, named by the user (the server picks its id). */
  addAccount: (kind: ProviderKind, name: string) => rpc<ProviderInfo>("add_account", { kind, name }),
  renameProvider: (id: string, name: string) => rpc<ProviderInfo>("rename_provider", { id, name }),
  getAccounts: bare<AccountSettings>("get_accounts"),
  setAccounts: (continue_on_next: boolean) => rpc<AccountSettings>("set_accounts", { continue_on_next }),
  /** A built-in user guide (`security`, `remote-access`, `claude-code`) as markdown. */
  getGuide: (name: string) => rpc<Guide>("get_guide", { name }),
  cloudflareZones: (token: string) => rpc<CloudflareZone[]>("cloudflare_zones", { token }),
  cloudflareSetup: (token: string, zone_id: string, hostname: string) =>
    rpc<RemoteStatus>("cloudflare_setup", { token, zone_id, hostname }),
  cloudflareRemove: (token: string) => rpc<RemoteStatus>("cloudflare_remove", { token }),
  /** Another year for the devices' Cloudflare key: with an API token, or (none) "I renewed it in Cloudflare". */
  cloudflareRenew: (token?: string) => rpc<RemoteStatus>("cloudflare_renew", token ? { token } : {}),
  remoteStatus: bare<RemoteStatus>("remote_status"),
  /** "Open Tessera in a web browser" on or off; `token`: Cloudflare's, when it must let browsers through first. */
  setWebAccess: (on: boolean, token?: string) => rpc<RemoteStatus>("set_web_access", { on, ...(token ? { token } : {}) }),
  getMosaics: bare<MosaicLayout>("get_mosaics"),
  saveMosaics: (layout: MosaicLayout) => rpc<MosaicLayout>("save_mosaics", { layout }),
  getVoice: bare<VoiceConfig>("get_voice"),
  saveVoice: (config: VoiceConfig, api_key: string | null) => rpc<VoiceConfig>("save_voice", { config, api_key }),
  transcribe: (audio: string, mime: string, engine?: string, partial?: boolean, signal?: AbortSignal, language?: string, session?: string) => voiceCall<Transcript>({ method: "transcribe", params: { audio, mime, ...(engine ? { engine } : {}), ...(partial ? { partial } : {}), ...(language ? { language } : {}), ...(session ? { session } : {}) } }, signal),
  speak: (text: string, engine?: string, signal?: AbortSignal) => voiceCall<SpeechAudio>({ method: "speak", params: { text, ...(engine ? { engine } : {}) } }, signal),
  installVoice: bare<VoiceConfig>("install_voice"),
  deleteVoiceRecordings: bare<VoiceConfig>("delete_voice_recordings"),
  getWebSearch: bare<WebSearchInfo>("get_web_search"),
  /** `headers` omitted keeps the stored ones; `{}` clears them (values are write-only). */
  saveWebSearch: (search: string, searxng_url?: string, headers?: Record<string, string>) =>
    rpc<WebSearchInfo>("save_web_search", { search, ...(searxng_url ? { searxng_url } : {}), ...(headers === undefined ? {} : { headers }) }),
  /** Brave or Tavily API key for web search (write-only; "" removes it). */
  setSearchKey: (provider: "brave" | "tavily", key: string) => rpc<WebSearchInfo>("set_search_key", { provider, key }),
  getRemoteAccess: bare<RemoteAccessInfo>("get_remote_access"),
  /** Headers change one by one (`add` sets or replaces, `remove` drops), so Cloudflare Access ones survive. */
  setRemoteAccess: (urls: string[], change: { add?: Record<string, string>; remove?: string[] } = {}) =>
    rpc<RemoteAccessInfo>("set_remote_access", { urls, ...(change.add && Object.keys(change.add).length ? { add_headers: change.add } : {}), remove_headers: change.remove ?? [] }),
  /** `127.0.0.1:<port>` (this computer only) or `0.0.0.0:<port>` (the home network); applies after a restart. */
  setServerBind: (bind: string) => rpc<SetupStatus>("set_server_bind", { bind }),

  // ── notes (the library; see lib/notes.ts) ──
  listNotes: bare<NoteInfo[]>("list_notes"),
  getNote: (id: string) => rpc<Note>("get_note", { id }),
  /** `id` null creates one; a stale `base_version` is refused (`conflict`). */
  saveNote: (p: { id: string | null; title: string; content: string; base_version: number | null; session_id?: string | null; client_id?: string }, beforeSend?: () => void) =>
    call<Note>({ method: "save_note", params: {
        title: p.title,
        content: p.content,
        ...(p.id ? { id: p.id } : { client_id: p.client_id }),
        ...(p.base_version != null ? { base_version: p.base_version } : {}),
        ...(p.session_id ? { session_id: p.session_id } : {}),
    } }, beforeSend),
  /** Words that gave way to somebody else's join the note's versions. */
  keepNoteText: (id: string, title: string, content: string) => rpc<Note>("keep_note_text", { id, title, content }),
  deleteNote: (id: string) => rpc<null>("delete_note", { id }),
  /** Which bots may read a note: every bot, or only bots it is given to (the default). */
  setNoteBots: (id: string, all_bots: boolean) => rpc<Note>("set_note_bots", { id, all_bots }),
  setNoteAgents: (id: string, keep_from_agents: boolean) => rpc<Note>("set_note_agents", { id, keep_from_agents }),
  /** The versions kept from before the current one, newest first (without their text). */
  noteHistory: (id: string) => rpc<NoteVersion[]>("note_history", { id }),
  getNoteVersion: (id: string, version: number) => rpc<NoteVersion>("get_note_version", { id, version }),
  /** A page on the server showing `html` like an HTML whiteboard (browser UI; the app serves its own). */
  previewPage: (html: string) => rpc<{ path: string }>("preview_page", { html }),
};

// ── helpers ──────────────────────────────────────────────────────────────

export function newSessionState(info: SessionInfo): SessionState {
  return {
    info,
    entries: [],
    entriesVersion: 0,
    historyRevision: 0,
    results: {},
    loaded: false,
    loading: false,
    hasOlderHistory: false,
    loadingOlderHistory: false,
    streaming: null,
    running: {},
    background: {},
    approvals: [],
    queued: [],
    pending: [],
    thinkMs: {},
    toolMs: {},
    turnStart: isBusy(info) ? heardNow() : null,
    statusSince: heardNow(),
    rewind: null,
  };
}

/** Older servers omit `members` (and newer fields); the UI relies on them being set. */
const normInfo = (i: SessionInfo): SessionInfo => Array.isArray(i.members) && typeof i.private === "boolean" && typeof i.steps === "number" && typeof i.fast === "boolean" && typeof i.revision === "number"
    ? i
    : { ...i, members: Array.isArray(i.members) ? i.members : [], private: !!i.private, steps: i.steps ?? 0, fast: !!i.fast, revision: i.revision ?? 0 };

/** Every private chat seen this run (memory only), so nothing about them is ever persisted, even after they vanish from the store. */
export const privateIds = new Set<string>();

// Cached transcripts survive reconnects; revision watermarks do not.
const sessionConnections = new Map<string, number>();
export function upsertSession(raw: SessionInfo, newBaseline = false): boolean {
  const info = normInfo(raw);
  if (info.private) privateIds.add(info.id);
  const s = state.sessions[info.id];
  const connection = connectionGeneration();
  if (!newBaseline && sessionConnections.get(info.id) === connection && (info.revision ?? 0) < (s?.info.revision ?? 0)) return false;
  sessionConnections.set(info.id, connection);
  if (!s) {
    setState("sessions", info.id, newSessionState(info));
    return true;
  }
  const wasRunning = isBusy(s.info);
  // One that ended has its output with its step by now.
  for (const { call_id } of s.info.commands ?? []) {
    if (s.background[call_id] && !info.commands?.some((c) => c.call_id === call_id)) setState("sessions", info.id, "background", call_id, undefined!);
  }
  if (s.info.status !== info.status) setState("sessions", info.id, "statusSince", heardNow());
  setState("sessions", info.id, "info", reconcile(info));
  if (!wasRunning && isBusy(info)) setState("sessions", info.id, "turnStart", heardNow());
  else if (wasRunning && !isBusy(info)) setState("sessions", info.id, "turnStart", null);
  // When a turn is over, no stream or tool can still be live.
  if (info.status === "idle" || info.status === "error" || info.status === "interrupted") {
    if (s.streaming || Object.keys(s.running).length) {
      setState("sessions", info.id, produce((d) => {
        d.streaming = null;
        d.running = {};
      }));
    }
  }
  return true;
}

/** The result of a command that goes on without its call. (An older server never says how it ends.) */
export const goesOn = (e: ToolResultEntry | undefined) => {
  const d = e?.details as { background?: unknown; bot?: unknown } | undefined;
  // (What a bot has in hand is no command.)
  return d?.background === true && !d.bot && !!state.server?.commands;
};

/** Insert entries (sorted by seq, deduped) into a session draft. */
/** `heard`: it is told as it happens, not after a gap. */
function mergeEntries(d: SessionState, entries: Entry[], heard?: boolean) {
  if (!d.entries.length && !d.pending.length && !Object.keys(d.running).length && entries.every((e, i) => !i || e.seq > entries[i - 1].seq)) {
    // A normal initial snapshot is already sorted/unique. Install its plain data once rather
    // than traversing thousands of entries through the mutable draft's proxies and setters.
    d.entries = entries;
    d.results = Object.fromEntries(entries.filter((e): e is Extract<Entry, { kind: "tool_result" }> => e.kind === "tool_result").map((e) => [e.call_id, e]));
    const last = entries.at(-1)?.seq ?? 0;
    if (d.info.last_seq < last) d.info.last_seq = last;
    return;
  }
  for (const e of entries) {
    const last = d.entries.length ? d.entries[d.entries.length - 1].seq : -1;
    if (e.seq > last) d.entries.push(e);
    else {
      // Rare: out-of-order or duplicate.
      let lo = 0;
      let hi = d.entries.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (d.entries[mid].seq < e.seq) lo = mid + 1;
        else hi = mid;
      }
      if (d.entries[lo]?.seq === e.seq) continue;
      d.entries.splice(lo, 0, e);
      d.entriesVersion++;
    }
    if (e.kind === "tool_result") {
      d.results[e.call_id] = e;
      const live = d.running[e.call_id];
      if (live && heard) d.toolMs[e.call_id] = Math.max(0, heardNow() - live.startedAt);
      if (goesOn(e)) d.background[e.call_id] = live ?? { call_id: e.call_id, name: e.tool, output: "", startedAt: e.ts };
      delete d.running[e.call_id];
    }
    if (e.kind === "user" && !e.author) {
      if (d.pending.length) {
        // Prefer the ID. A legacy echo can only match by text, and was not said before the message was written.
        const text = plainText(e.content);
        const i = d.pending.findIndex((p) => e.client_id ? p.id === e.client_id : e.ts > p.at - 60_000 && plainText(p.content) === text);
        if (i >= 0) keepMine(e, d.pending.splice(i, 1)[0]);
      }
      // Its place in the chat takes over from its place in the queue, in the same change.
      const i = e.client_id ? d.queued.findIndex((q) => q.client_id === e.client_id) : -1;
      if (i >= 0) d.queued.splice(i, 1);
    }
  }
  if (d.entries.length && d.info.last_seq < d.entries[d.entries.length - 1].seq) {
    d.info.last_seq = d.entries[d.entries.length - 1].seq;
  }
}

/** The pictures of `had` are here: they stay when the server only tells of them (`negotiate_pictures`). */
function keepMine(e: object, had: object) {
  const [now, before] = [e, had] as { content?: { data?: string | PictureRef }[] }[];
  now.content?.forEach((p, i) => {
    const mine = before.content?.[i]?.data as string;
    if (mine?.length / 4 === Math.ceil((p.data as PictureRef)?.size / 3)) p.data = mine;
  });
}

/** The queue as the server has it. What was taken out of it is not on its way any more either. */
function takeQueue(d: SessionState, q: readonly (QueuedMessage | string)[] | undefined) {
  // Older servers sent plain strings (always follow-ups).
  const next = (q ?? []).map((m) => (typeof m === "string" ? { text: m, steer: false } : m));
  const has = (list: QueuedMessage[], id: string) => list.some((m) => m.client_id === id);
  if (d.pending.length) d.pending = d.pending.filter((p) => has(next, p.id) || !has(d.queued, p.id));
  d.queued = next;
}

/** Something written here has not reached the server. */
export const unsent = (s: SessionState | undefined) => !!s?.pending.some((p) => !p.sent);

/** Said to the working agent and not read yet: it is in the chat already. The rest of the queue are cards. */
export const inChat = (info: SessionInfo, q: QueuedMessage) => (q.steer || !!q.interrupt) && isBusy(info) && !isRoom(info);

export function plainText(parts: ContentPart[]): string {
  return parts
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

/** How much of each part being written stands here: what comes behind that came after the question for the server's copy. */
const written = (id: string) => (flushDeltas(), state.sessions[id]?.streaming?.content.map((p) => ("text" in p ? p.text.length : 0)) ?? []);

/**
 * The server's copy of a part being written, in the part on the page. Words that came here since it was made stay. What
 * stood here before the question (`known`) can have gaps, or be missing: the rest goes on behind the copy, once.
 */
function takePart(mine: AssistantPart | undefined, theirs: AssistantPart, known = 0): AssistantPart {
  if (mine?.type !== theirs.type) return theirs;
  const key = theirs.type === "tool_call" ? "arguments" : "text";
  let [had = "", now] = [mine, theirs].map((p) => (p as unknown as Record<string, string>)[key]);
  if (known > now.length || !had.startsWith(now)) {
    had = key === "text" ? had.slice(known) : "";
    let both = Math.min(had.length, now.length);
    while (!now.endsWith(had.slice(0, both))) both--;
    had = now + had.slice(both);
  }
  return Object.assign(mine, theirs, { [key]: had });
}

function applySnapshot(raw: SessionSnapshot, incremental: boolean, sinceEvent: number, known: number[]) {
  if (removedSince(raw.info.id, sinceEvent)) return;
  // A snapshot may include hundreds of helpers. Publish one reactive change,
  // not one global catalog scan per child (rewind, helper cards, sidebar).
  batch(() => {
    // Deltas received before the snapshot are already part of it.
    flushDeltas();
    const current = state.sessions[raw.info.id]?.info;
    const connection = connectionGeneration();
    /** Connected all along since the last one: no event was missed. */
    const listened = sessionConnections.get(raw.info.id) === connection;
    const stale = current && listened && (raw.info.revision ?? 0) < (current.revision ?? 0);
    const snap = { ...raw, info: stale ? current : normInfo(raw.info) };
    sessionConnections.set(raw.info.id, connection);
    const id = snap.info.id;
    if (snap.info.private) privateIds.add(id);
    if (!state.sessions[id]) setState("sessions", id, newSessionState(snap.info));
    setState(
      "sessions",
      id,
      produce((d) => {
        if (d.info.status !== snap.info.status) d.statusSince = Date.now();
        d.info = snap.info;
        if (d.historyRevision !== (snap.history_revision ?? 0)) d.rewind = null; // (It is done: these are the messages after it.)
        d.historyRevision = snap.history_revision ?? 0;
        const through = d.entries.at(-1)?.seq ?? 0;
        if (!incremental) {
          historyPages.set(id, { before: snap.history_before ?? null });
          d.hasOlderHistory = snap.history_before != null;
          // Unchanged entries retain their object identity, so a live rewind
          // never re-renders the kept prefix. Changed/reused seqs get fresh data.
          const previous = new Map(unwrap(d.entries).map((e) => [e.seq, e]));
          const entries = snap.entries.map((e) => {
            const old = previous.get(e.seq);
            if (old?.ts === e.ts) keepMine(e, old);
            return old && JSON.stringify(unwrap(old)) === JSON.stringify(e) ? old : e;
          });
          d.entries = [];
          d.results = {};
          d.entriesVersion++;
          mergeEntries(d, entries);
        } else mergeEntries(d, snap.entries);
        d.loaded = true;
        d.loading = false;
        // Newer events already corrected live state. An older snapshot may add
        // missing entries, but must not resurrect a finished stream or tool.
        if (stale) return;
        const st = snap.streaming;
        const was = d.streaming && !d.streaming.ended ? d.streaming : null;
        const content = (st?.content ?? []).map((p) =>
          p.type === "tool_call" && typeof p.arguments !== "string"
            ? { ...p, arguments: JSON.stringify(p.arguments ?? {}) }
            : p);
        const now = st && {
          model: st.model,
          author: st.author ?? d.info.bot_id,
          inputBytes: st.input_bytes,
          thinkingSummary: st.thinking_summary,
        };
        // As long as the message being written has not been saved it is the one on the page. Its parts take the
        // news where they are: others in their place would be another answer, its rows drawn anew and their
        // place in the view lost.
        if (was && now && !snap.entries.some((e) => e.kind === "assistant" && e.seq > through)) {
          if (known.length > content.length) was.content.splice(content.length);
          content.forEach((p, i) => { was.content[i] = takePart(was.content[i], p, known[i]); });
          Object.assign(was, now);
        } else d.streaming = now && content.length ? { content, ...now, startedAt: Date.now(), ended: false } : null;
        const { step_since, step_over } = d.info.now ?? {};
        const live = (tools: RunningTool[] | undefined, had: Record<string, LiveTool>, since?: number) =>
          Object.fromEntries((tools ?? []).map((t) => [t.call_id, { ...t, startedAt: had[t.call_id]?.startedAt ?? since ?? Date.now() }]));
        d.running = live(st?.running_tools, d.running, step_over ? undefined : step_since);
        d.background = live(snap.background, d.background);
        d.approvals = snap.approvals;
        takeQueue(d, snap.queued);
        if (isBusy(d.info)) d.turnStart ??= Date.now();
        else d.turnStart = null;
      }),
    );
    // Its subagents as the server has them now: every device counts the same ones (subagents aren't in
    // the session list, and one this device last saw running may have been stopped since).
    if (raw.children) {
      for (const c of raw.children) if (!changedSince(c.id, sinceEvent)) upsertSession(c);
      const known = new Set(raw.children.map((c) => c.id));
      for (const s of Object.values(state.sessions)) {
        if (s.info.parent_id === id && s.info.kind === "subagent" && !s.info.internal && !known.has(s.info.id) && !changedSince(s.info.id, sinceEvent)) removeSessionLocal(s.info.id);
      }
    }
  });
}

const inflight = new Map<string, { promise: Promise<void>; generation: number; connection: number; gaps: number }>();
export const historyPaging = {
  pages: new Map<string, { before: number | null }>(),
  inflight: new Map<string, Promise<void>>(),
  generation: () => bootGen,
  shown: (id: string) => openSessionIds().includes(id),
  /** A chat with a long history here that no tile shows (any more) goes back to its newest page. */
  rest(id: string) {
    if ((state.sessions[id]?.entries.length ?? 0) > 300 && !historyPaging.shown(id)) void import("./history").then((m) => m.restHistory(id), () => {});
  },
  /** The same a minute after a tile left it, not between two looks at it. The timer stands here, not in the tile: it would hold the whole closed view for that minute. */
  restLater(id: string) {
    setTimeout(() => historyPaging.rest(id), 60_000);
  },
};
const { pages: historyPages, inflight: olderInflight } = historyPaging;

/** Older history is reader-initiated, never part of the first-paint bundle. */
export function loadOlderHistory(id: string): Promise<void> {
  const existing = olderInflight.get(id);
  if (existing) return existing;
  const page = historyPages.get(id);
  if (!state.sessions[id]?.loaded || page?.before == null) return Promise.resolve();
  const generation = bootGen, connection = connectionGeneration();
  setState("sessions", id, "loadingOlderHistory", true);
  const promise = import("./history").then((m) => {
    if (generation === bootGen && connection === connectionGeneration() && historyPages.get(id) === page) return m.prependHistory(id);
  }).finally(() => {
    if (olderInflight.get(id) !== promise) return;
    olderInflight.delete(id);
    // This flight still owns the spinner even if the socket changed first.
    if (generation === bootGen && state.sessions[id])
      setState("sessions", id, "loadingOlderHistory", false);
  });
  olderInflight.set(id, promise);
  return promise;
}
/** Full histories explicitly requested by a view, even if its first snapshot failed. */
const requestedHistory = new Set<string>();
/** Sessions to load once more when the load in flight is done (no stale status line). */
const loadAgain = new Set<string>();
/** Explicit catch-up requests are never spent by the bounded snapshot/event race retries. */
const catchUpAgain = new Set<string>();
/** Only snapshots prove a range complete. A newer live event can arrive after a dropped entry. */
const historyThrough = new Map<string, number>();
/** Events seen per session, to tell whether some arrived while a snapshot was on its way. */
const sessionEvents = new Map<string, number>();
export let sessionEventClock = 0;
const changedSince = (id: string, mark: number) => (sessionEvents.get(id) ?? 0) > mark;
/** Deleted chats. (One that was heard of and isn't here need not be: at a start its page can come before the list.) */
const removals = new Map<string, number>();
export const removedSince = (id: string, mark: number) => (removals.get(id) ?? 0) > mark;

const boardLoads = new Map<string, { connection: number; promise: Promise<void> }>();
/** Large board events carry only a reference. Visible views ask for the body once. */
export function ensureBoardContent(id: string): Promise<void> {
  const board = state.boards[id];
  if (!board?.content_ref) return Promise.resolve();
  const server = serverEpoch, connection = connectionGeneration();
  const existing = boardLoads.get(id);
  if (existing?.connection === connection) return existing.promise;
  const version = board.version;
  const current = () => server === serverEpoch && connection === connectionGeneration();
  const promise = api.getBoard(id).then((full) => {
    if (current() && state.boards[id] && state.boards[id].version <= full.version)
      upsertBoard(full);
  }).finally(() => {
    if (boardLoads.get(id)?.promise !== promise) return;
    boardLoads.delete(id);
    // It changed during the fetch. One follow-up, not a timer or a polling loop.
    if (current() && state.boards[id]?.content_ref && state.boards[id].version !== version)
      void ensureBoardContent(id).catch(() => {});
  });
  boardLoads.set(id, { connection, promise });
  return promise;
}

function upsertBoard(board: Whiteboard) {
  const previous = state.boards[board.id];
  if (previous && previous.version > board.version) return;
  // A duplicate reference must not evict an already fetched body.
  const value = board.content_ref && previous?.version === board.version && !previous.content_ref
    ? { ...board, content: previous.content, content_ref: false } : board;
  setState("boards", board.id, reconcile(value));
}

/** Read here before events were missed (the line broke, or this device fell behind): what they told isn't here until the
 *  chat is asked for again. The start does that for those in tiles, whoever opens one of the others for that one. */
const behind = new Set<string>();
/** How often that happened: an answer that was asked for before it doesn't settle it. */
let gaps = 0;
function allBehind() {
  gaps++;
  for (const id of inflight.keys()) behind.add(id);
  for (const s of Object.values(state.sessions)) if (s.loaded) behind.add(s.info.id);
}
export function ensureLoaded(id: string): Promise<void> {
  const loaded = !!state.sessions[id]?.loaded, coming = inflight.get(id);
  if (loaded && !behind.has(id)) return Promise.resolve();
  if (coming?.gaps === gaps && coming.generation === bootGen && coming.connection === connectionGeneration()) return coming.promise;
  return loadSession(id, loaded || !!coming);
}

export function loadSession(id: string, incremental: boolean, round = 0): Promise<void> {
  requestedHistory.add(id);
  const existing = inflight.get(id);
  if (existing && existing.generation === bootGen && existing.connection === connectionGeneration()) {
    // Asked again (a resync) while a load is on its way: its answer may
    // predate what we missed, so load once more after it.
    if (incremental) catchUpAgain.add(id);
    return existing.promise;
  }
  const s = state.sessions[id];
  if (s) setState("sessions", id, "loading", true);
  const since = incremental && s?.loaded
    ? Math.min(historyThrough.get(id) ?? 0, s.entries.length ? s.entries[s.entries.length - 1].seq : 0)
    : undefined;
  const seen = sessionEventClock, known = written(id);
  const generation = bootGen, asked = gaps;
  const connection = connectionGeneration();
  const current = () => generation === bootGen && connection === connectionGeneration();
  const caughtUp = () => { if (asked === gaps) behind.delete(id); };
  const p = api
    .getSession(id, since, since === undefined ? {} : undefined)
    .then((snap) => {
      if (!current()) return;
      if (since !== undefined && (state.sessions[id]?.historyRevision ?? 0) !== (snap.history_revision ?? 0)) {
        // Reused seqs are not a continuation. Replace from a full snapshot,
        // but keep the live view mounted while it arrives (including its draft).
        const before = sessionEventClock, had = written(id);
        return api.getSession(id, undefined, {}).then((full) => {
          if (!current() || removedSince(id, before)) return;
          caughtUp();
          applySnapshot(full, false, before, had);
          historyThrough.set(id, full.entries.length ? full.entries[full.entries.length - 1].seq : 0);
          if (changedSince(id, seen)) loadAgain.add(id);
        });
      }
      if (removedSince(id, seen)) return;
      caughtUp();
      applySnapshot(snap, since !== undefined, seen, known);
      historyThrough.set(id, snap.entries.length ? snap.entries[snap.entries.length - 1].seq : (since ?? 0));
      // Shorter than what we had: it was rewound while we weren't listening, so
      // what we hold after that point may differ. Reload it all (once this load is done).
      if (since !== undefined && snap.info.last_seq < since) setTimeout(() => { if (current()) void loadSession(id, false).catch(() => {}); });
      // Events for this chat came while the snapshot was on its way. The
      // server may send them before or after it, so the snapshot can be older
      // than what they said (a turn that ended would look busy forever): ask
      // again so the last word is the server's current state.
      else if (changedSince(id, seen)) loadAgain.add(id);
    })
    .catch((e) => {
      if (!current()) return;
      if (state.sessions[id]) setState("sessions", id, "loading", false);
      throw e;
    })
    .finally(() => {
      if (inflight.get(id)?.promise !== p) return;
      inflight.delete(id);
      const again = loadAgain.delete(id);
      const explicit = catchUpAgain.delete(id);
      const nextRound = explicit || generation !== bootGen ? 0 : round + 1;
      // A reconnect can queue a retry before the first, still-pending snapshot rejects.
      // It must not require loaded=true, or that mounted view can stay empty forever.
      if ((explicit || (again && nextRound <= 2)) && requestedHistory.has(id))
        setTimeout(() => {
          // Removal/server switch can cancel this queued retry before the timer runs.
          if (requestedHistory.has(id) && connection === connectionGeneration()) void loadSession(id, true, nextRound).catch(() => {});
        }, 300);
    });
  inflight.set(id, { promise: p, generation, connection, gaps });
  return p;
}

/** Bumped whenever the providers were fetched again (model roles live beside them). */
const [providersTick, setProvidersTick] = createSignal(0);
export { providersTick };
export const [voiceRouteTick, setVoiceRouteTick] = createSignal(0);

export async function refreshProviders(refresh = false) {
  const generation = bootGen, connection = connectionGeneration();
  try {
    const providers = await api.listProviders(refresh);
    if (generation !== bootGen || connection !== connectionGeneration()) return false;
    setState("providers", reconcile(providers, { key: "id" }));
    setState("providersLoaded", true);
    setProvidersTick((n) => n + 1);
    return true;
  } catch (e) {
    console.warn("list_providers failed", e);
    return false;
  }
}

/** Another device may have chosen the model new chats start with. */
async function refreshDefaultModel() {
  const generation = bootGen, connection = connectionGeneration();
  const now = await api.setupStatus().catch(() => null);
  if (now && state.server && generation === bootGen && connection === connectionGeneration()) setState("server", "default_model", now.default_model ?? null);
}

/** All model pickers share one refresh, also when several tiles open together. */
export const [modelsRefreshing, setModelsRefreshing] = createSignal(false);
const modelsChecks = new Map<string, { at: number; pending?: Promise<boolean> }>();
export function reloadModels(force = false): Promise<boolean> {
  const server = state.conn.serverId;
  if (!server) return Promise.resolve(false);
  const check = modelsChecks.get(server) ?? { at: 0 };
  modelsChecks.set(server, check);
  if (check.pending) return check.pending;
  if (!force && Date.now() - check.at < 15 * 60_000) return Promise.resolve(true);
  check.at = Date.now();
  setModelsRefreshing(true);
  check.pending = refreshProviders(true).finally(() => {
    check.pending = undefined;
    if (state.conn.serverId === server) setModelsRefreshing(false);
  });
  return check.pending;
}

export async function refreshArchived() {
  const generation = bootGen, connection = connectionGeneration();
  const list: SessionInfo[] = [];
  if (state.server?.session_list_pages) {
    let before: SessionListCursor | null = null;
    do {
      const page: SessionListPage = await api.listSessionPage(true, before);
      if (generation !== bootGen || connection !== connectionGeneration()) return;
      list.push(...page.sessions);
      before = page.next_cursor;
      if (before) await afterPaint();
    } while (before);
  } else list.push(...await api.listSessions(true));
  if (generation !== bootGen || connection !== connectionGeneration()) return;
  setState("archived", list.map(normInfo));
}

// ── bootstrap / resync ───────────────────────────────────────────────────

let bootGen = 0;
let bootstrapConnection: number | undefined;

// A task boundary after paint, not a microtask (which can still block input).
// (A hidden page is never painted: it would wait with old lists until somebody looks.)
const afterPaint = () => new Promise<void>((resolve) => (document.hidden ? setTimeout(resolve, 0) : requestAnimationFrame(() => setTimeout(resolve, 0))));

function upsertSummary(info: SessionInfo, baseline: boolean) {
  const existing = state.sessions[info.id];
  // A list is not a snapshot: don't erase a loaded chat's task ledger or
  // replace metadata received in a newer event while this page was in flight.
  if (existing && !baseline && (existing.info.updated_at > info.updated_at || (existing.info.revision ?? 0) > (info.revision ?? 0))) return;
  upsertSession(existing?.loaded ? { ...info, task: existing.info.task } : info, baseline);
}

/** When the last of everything came (null: it is on its way), whether events were lost meanwhile, and the next time then. */
let cameAt: number | null = 0, owed = false, next: ReturnType<typeof setTimeout> | undefined;
const ENOUGH = 30_000;

/** Called on every (re)connect. `again`: the connection stands, but events were lost on it (`fellBehind`). */
export function bootstrap(again = false): Promise<void> {
  if (!again) {
    bootGen++;
    for (const id of olderInflight.keys()) {
      if (state.sessions[id]) setState("sessions", id, "loadingOlderHistory", false);
    }
    olderInflight.clear();
  }
  const gen = bootGen, connection = connectionGeneration();
  const current = () => gen === bootGen && connection === connectionGeneration();
  clearTimeout(next);
  cameAt = null;
  owed = false;
  return everything(again, connection, current).finally(() => {
    if (!current()) return;
    cameAt = Date.now();
    if (owed) askAgain(ENOUGH);
  });
}
function askAgain(ms: number) {
  const connection = connectionGeneration();
  clearTimeout(next);
  next = setTimeout(() => { if (connection === connectionGeneration()) void bootstrap(true).catch(() => {}); }, ms);
}

/** The server dropped events for us, whatever they told: everything is asked for again. On a slow line that may be what
 *  lets us fall behind the next time, so half a minute lies between. What the panes show doesn't wait for that. */
function fellBehind() {
  // A lost event could have switched voice off. Stop first, then refresh.
  const tick = setVoiceRouteTick(n => n + 1), connection = connectionGeneration();
  // (By the clock: a timer stands still in a phone that sleeps. One that was set back says nothing.)
  const since = cameAt === null ? 0 : Date.now() - cameAt;
  if (since < 0 || since >= ENOUGH) return void bootstrap(true).catch(() => {});
  if (cameAt === null) owed = true;
  else askAgain(ENOUGH - since);
  void api.hello().then((info) => {
    if (tick === voiceRouteTick() && connection === connectionGeneration() && state.server) {
      setState("server", { voice_engine: info.voice_engine, voice: info.voice, voice_talk: info.voice_talk });
    }
  }).catch(() => {});
  allBehind();
  void resyncOpen();
  void resyncBoards();
  machinesChanged();
}

/** Critical metadata first, other lists after paint. Each goes in as it comes: what is told after it is the newer. */
async function everything(again: boolean, connection: number, current: () => boolean) {
  const start = sessionEventClock;
  // What was told before the start of a new line may still be the old one's.
  if (bootstrapConnection !== connection) sessionConnections.clear();
  allBehind();
  const lost = gaps;
  // All of it in one breath: on a phone's network a question that waits for the answer to the one before costs a tenth of
  // a second, or three. A server from before one of them says that it doesn't know it.
  const held = new Set(openSessionIds().filter(followed)), asked = new Set([...held, ...firstSessionIds()]);
  if (!again) {
    // Of the chats that aren't held here the server keeps the words to itself. Those asked for in this breath are named too:
    // in the apps each question goes its own way, and theirs may be there first.
    const here = Object.values(state.sessions).filter((s) => s.loaded).map((s) => s.info.id);
    void rpc("follow_chats", { session_ids: [...new Set([...here, ...asked])] }).catch(() => {});
    void rpc("negotiate_events").catch(() => {});
    void rpc("negotiate_pictures").catch(() => {});
  }
  const tick = voiceRouteTick(), hello = api.hello();
  const page = api.listSessionPage(false, null, openSessionIds());
  page.catch(() => {});
  const listed = api.listBots().then((bots) => { if (current()) setState("bots", reconcile(bots, { key: "id" })); }, () => {});
  const loads = resync(held);
  for (const id of asked) if (!held.has(id)) void ensureLoaded(id).catch(() => {}); // (Its tile says what is wrong with it.)
  const info = await hello;
  if (!current()) return;
  // (Voice that was switched off or moved meanwhile stays so.)
  const { voice_engine, voice, voice_talk } = state.server ?? info;
  setState("server", tick === voiceRouteTick() ? info : { ...info, voice_engine, voice, voice_talk });
  const [first] = await Promise.all([
    info.session_list_pages ? page : api.listSessions(false).then((sessions): SessionListPage => ({ sessions, next_cursor: null })),
    listed,
  ]);
  const sessions = first.sessions;
  if (!current()) return;
  const newBaseline = bootstrapConnection !== connection;
  bootstrapConnection = connection;
  const open = new Set(openSessionIds());
  batch(() => {
    const seen = new Set<string>();
    for (const s of sessions) {
      seen.add(s.id);
      if (removedSince(s.id, start)) continue;
      // (What was told of a chat since the start may be newer than the list.)
      const baseline = newBaseline && sessionConnections.get(s.id) !== connection;
      if (info.session_list_pages) upsertSummary(s, baseline);
      else upsertSession(s, baseline);
    }
    // A first page is not a complete catalog. Remove absent rows only when
    // all pages have arrived (open tiles/helpers are independently synced).
    if (!info.session_list_pages) for (const id of Object.keys(state.sessions)) {
      if (!seen.has(id) && !open.has(id) && !unsent(state.sessions[id])) setState("sessions", produce((d) => void delete d[id]));
    }
    setState("botsLoaded", true);
    setState("sessionsLoaded", true);
    setState("ready", true);
    setState("everConnected", true);
  });
  for (const cb of bootListeners) cb(again);
  machinesChanged(); // (whatever came or went while this app was away)
  const others = resyncOpen(asked);
  const catalog = (async () => {
    await afterPaint();
    if (!current()) return;
    void refreshProviders(); // cached only; explicit refresh remains live
    void resyncBoards();
    void api.listJobs().then((jobs) => { if (current()) setState("jobs", reconcile(jobs, { key: "id" })); }, () => {});
    void api.listNotes().then((notes) => {
      if (current()) batch(() => {
        setState("notes", reconcile(Object.fromEntries(notes.map((n) => [n.id, n]))));
        setState("notesLoaded", true);
      });
    }, () => {});
    if (!info.session_list_pages) return;
    const seen = new Set(sessions.map((s) => s.id));
    let before = first.next_cursor;
    while (before && current()) {
      // Finish the lightweight catalog for search/bot profiles/old chats,
      // yielding between pages. Never insert thousands of old job sessions.
      const page = await api.listSessionPage(false, before);
      if (!current()) return;
      batch(() => {
        for (const s of page.sessions) { seen.add(s.id); if (!removedSince(s.id, start)) upsertSummary(s, false); }
      });
      before = page.next_cursor;
      await afterPaint();
    }
    if (!current()) return;
    if (state.archived) void refreshArchived().catch(() => {});
    // (Events were lost meanwhile: a chat that moved up between two pages is in none of them. It all comes once more.)
    if (lost !== gaps) return;
    const open = new Set(openSessionIds());
    batch(() => {
      for (const s of Object.values(state.sessions)) {
        if (s.info.kind !== "subagent" && !seen.has(s.info.id) && !open.has(s.info.id) && !s.info.private && !unsent(s) && !changedSince(s.info.id, start))
          setState("sessions", produce((d) => void delete d[s.info.id]));
      }
    });
  })().catch((e) => console.warn("session catalog failed", e));
  await Promise.all([loads, others, catalog]);
}

let boardsSync: Promise<void> | undefined;
let boardsAgain = false;
async function resyncBoards(): Promise<void> {
  if (boardsSync) { boardsAgain = true; return boardsSync; }
  const generation = bootGen, connection = connectionGeneration();
  const before = new Map(Object.values(state.boards).map((b) => [b.id, b.version]));
  const current = () => generation === bootGen && connection === connectionGeneration();
  const promise = api.listBoards().then((boards) => {
    if (!current()) return;
    const seen = new Set(boards.map((b) => b.id));
    batch(() => {
      for (const board of boards) upsertBoard(board);
      for (const [id, version] of before)
        if (!seen.has(id) && state.boards[id]?.version === version) setState("boards", id, undefined!);
    });
  }).catch(() => {}).finally(() => {
    if (boardsSync !== promise) return;
    boardsSync = undefined;
    const again = boardsAgain;
    boardsAgain = false;
    if (again && current()) void resyncBoards();
  });
  boardsSync = promise;
  return promise;
}

/** Unseen restored tiles have no history to resync. Previously requested first snapshots
    must retry too: a disconnect may have rejected them before loaded became true. */
const followed = (id: string) => state.sessions[id]?.loaded || requestedHistory.has(id);

/** `but`: those the start has asked for. */
export async function resyncOpen(but?: Set<string>) {
  const ids = new Set(openSessionIds().filter(followed));
  // A closed tile can still contribute a live helper strip or bot count.
  for (const { info } of Object.values(state.sessions)) if (isBusy(info)) {
    if (info.working_for) ids.add(info.id);
    if (!info.internal && info.parent_id && state.sessions[info.parent_id]?.loaded) ids.add(info.parent_id);
  }
  for (const id of but ?? []) ids.delete(id);
  await resync(ids);
}

async function resync(ids: Set<string>) {
  await Promise.all(
    [...ids].map((id) =>
      loadSession(id, true).catch((e) => {
        if ((e as { code?: string }).code === "not_found") removeSessionLocal(id, true);
      }),
    ),
  );
}

export const CHAT_DELETED = "This chat was deleted";
/** `lost`: the server doesn't have it, and nobody said that it was deleted. */
export function removeSessionLocal(id: string, lost?: boolean) {
  // What was written here and never arrived stays, in its chat, until the person takes it away.
  if (unsent(state.sessions[id])) return setState("sessions", id, produce((d) => {
    d.loaded = d.deleted = true;
    for (const p of d.pending) if (!p.sent) p.refused = CHAT_DELETED;
  }));
  removals.set(id, ++sessionEventClock);
  requestedHistory.delete(id);
  historyThrough.delete(id);
  behind.delete(id);
  catchUpAgain.delete(id);
  loadAgain.delete(id);
  historyPages.delete(id);
  olderInflight.delete(id);
  sessionConnections.delete(id);
  setState("sessions", produce((d) => void delete d[id]));
  for (const cb of removedListeners) cb(id, lost);
}

let serverEpoch = 0;
export const serverGeneration = () => serverEpoch;
/** Where a new chat works. (Older servers: their `home` is that folder.) */
export const startFolder = () => state.server?.start_folder ?? state.server?.home;
const serverResets = new Set<() => void>();
export const onServerReset = (cb: () => void) => serverResets.add(cb);
export function resetServerState() {
  serverEpoch++;
  for (const reset of serverResets) reset();
  bootGen++;
  bootstrapConnection = undefined;
  sessionConnections.clear();
  requestedHistory.clear();
  inflight.clear();
  historyPages.clear();
  olderInflight.clear();
  loadAgain.clear();
  catchUpAgain.clear();
  historyThrough.clear();
  behind.clear();
  boardLoads.clear();
  boardsSync = undefined;
  boardsAgain = false;
  sessionEvents.clear();
  removals.clear();
  batch(() => {
    setState("server", null);
    setState("sessions", reconcile({}));
    setState("starting", reconcile({}));
    setState("sessionsLoaded", false);
    setState("ready", false);
    setState("archived", null);
    setState("providers", []);
    setState("providersLoaded", false);
    setState("jobs", []);
    setState("bots", []);
    setState("botsLoaded", false);
    setState("progress", {});
    setState("boards", reconcile({}));
    setState("notes", reconcile({}));
    setState("notesLoaded", false);
    setState("answered", reconcile({}));
  });
}

// ── events ───────────────────────────────────────────────────────────────

type DeltaEvent = Extract<Event, { type: "stream_delta" } | { type: "tool_output" }> & { heard?: number };

// Stream deltas (and a running tool's output) arrive dozens of times a second
// per tile, and every one used to re-run everything that reads the stream.
// They are buffered and applied once per frame instead (adjacent deltas of the
// same part, or output of the same call, merged), and any other event flushes
// the buffer first so ordering is preserved. Each keeps the moment it was
// heard at: a thought begins and ends with one.
const deltaBuf: DeltaEvent[] = [];
let deltaRaf = 0;
let deltaTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleDeltas() {
  if (deltaRaf) return;
  deltaRaf = requestAnimationFrame(() => inPicture(flushDeltas));
  // rAF does not run in hidden tabs: never let deltas pile up there.
  deltaTimer = setTimeout(flushDeltas, 120);
}

function coalesce(evs: DeltaEvent[]): DeltaEvent[] {
  const out: DeltaEvent[] = [];
  for (const e of evs) {
    const prev = out[out.length - 1];
    if (e.type === "tool_output" || prev?.type === "tool_output") {
      if (prev?.type === "tool_output" && e.type === "tool_output" && prev.session_id === e.session_id && prev.call_id === e.call_id) out[out.length - 1] = { ...prev, chunk: prev.chunk + e.chunk };
      else out.push(e);
      continue;
    }
    const a = prev?.delta;
    const b = e.delta;
    if (prev && prev.session_id === e.session_id && a.part === b.part && a.index === b.index) {
      if (a.part === "tool_call" && b.part === "tool_call") {
        out[out.length - 1] = { ...prev, delta: { ...a, id: b.id || a.id, name: b.name || a.name, arguments: a.arguments + b.arguments, input_bytes: b.input_bytes ?? a.input_bytes } };
        continue;
      }
      if ((a.part === "text" || a.part === "thinking") && a.part === b.part) {
        out[out.length - 1] = { ...prev, delta: { ...a, text: a.text + (b as { text: string }).text, ...("summary" in b ? { summary: b.summary } : {}) } };
        continue;
      }
    }
    out.push(e);
  }
  return out;
}

export function flushDeltas() {
  if (deltaRaf) cancelAnimationFrame(deltaRaf);
  clearTimeout(deltaTimer);
  deltaRaf = 0;
  deltaTimer = undefined;
  if (!deltaBuf.length) return;
  const evs = coalesce(deltaBuf.splice(0));
  batch(() => {
    for (const e of evs) heardThen(e.heard!, () => applyEventInner(e));
  });
}

export function applyEvent(e: Event) {
  // The remote browser's events (frames above all) are lib/browser.ts's alone.
  if ((e.type as string).startsWith("browser_")) return;
  // A machine came, went, was paused or changed what it allows (lib/machines.ts).
  if (e.type === "machines_changed") return machinesChanged(e.activity);
  const sid = "session_id" in e ? e.session_id : e.type === "session_updated" ? e.session.id : undefined;
  if (sid) sessionEvents.set(sid, ++sessionEventClock);
  if (e.type === "stream_delta" || e.type === "tool_output") {
    (e as DeltaEvent).heard = heardNow();
    deltaBuf.push(e);
    scheduleDeltas();
    return;
  }
  if (deltaBuf.length) flushDeltas();
  batch(() => applyEventInner(e));
}

/** One more item in a chat nobody opened here. */
function noteEntry({ info, running }: SessionState, seq: number, call?: string) {
  if (seq > info.last_seq) setState("sessions", info.id, "info", "last_seq", seq);
  if (call && running[call]) setState("sessions", info.id, "running", produce((r) => void delete r[call]));
}

function applyEventInner(e: Event) {
  switch (e.type) {
    case "note_updated":
      setState("notes", e.note.id, reconcile(e.note));
      for (const cb of noteListeners) cb({ type: "note_updated", note: e.note });
      return;
    case "note_removed":
      setState("notes", produce((d) => void delete d[e.id]));
      for (const cb of noteListeners) cb({ type: "note_removed", id: e.id });
      return;
    case "board_snapshot_request":
      return; // answered by lib/look.ts
    case "session_updated": {
      const info = normInfo(e.session);
      if (!upsertSession(info)) return;
      if (state.archived) {
        const inArchive = state.archived.some((s) => s.id === info.id);
        if (info.archived && !inArchive) setState("archived", (l) => [info, ...(l ?? [])]);
        else if (!info.archived && inArchive) setState("archived", (l) => (l ?? []).filter((s) => s.id !== info.id));
        else if (inArchive) setState("archived", (s) => s.id === info.id, info);
      }
      return;
    }
    case "session_removed":
      if (state.archived) setState("archived", (l) => (l ?? []).filter((s) => s.id !== e.session_id));
      removeSessionLocal(e.session_id);
      return;
    case "session_rewound": {
      historyPages.delete(e.session_id);
      const s = state.sessions[e.session_id];
      if (s) setState("sessions", e.session_id, "hasOlderHistory", false);
      if (!s) return;
      // This device's own rewind: the caller applies it once the result is in.
      if (localRewinds.has(e.session_id)) return;
      // (Fading already: a message changed here is on its way, and it comes right behind this.)
      if (!s.loaded || s.rewind || reducedMotion()) return applyRewind(e.session_id, e.to_seq);
      setState("sessions", e.session_id, "rewind", { from: e.to_seq, local: false });
      setTimeout(() => applyRewind(e.session_id, e.to_seq), rewindFadeMs());
      return;
    }
    case "entry_added": {
      const s = state.sessions[e.session_id];
      if (!s) return;
      if (!s.loaded) return noteEntry(s, e.entry.seq, e.entry.kind === "tool_result" ? e.entry.call_id : undefined);
      setState(
        "sessions",
        e.session_id,
        produce((d) => {
          if (e.entry.kind === "assistant" && d.streaming) {
            if (d.streaming.thinkStart) {
              d.thinkMs[e.entry.seq] = (d.streaming.thinkEnd ?? heardNow()) - d.streaming.thinkStart;
            }
            if (d.streaming.ended) d.streaming = null;
          }
          mergeEntries(d, [e.entry], true);
        }),
      );
      historyPaging.rest(e.session_id);
      return;
    }
    case "entry_noted": {
      const s = state.sessions[e.session_id];
      // Held here and the server doesn't know: once it is asked for, what was missed comes, and from then on everything.
      if (s?.loaded) void loadSession(e.session_id, true).catch(() => {});
      else if (s) noteEntry(s, e.seq, e.call_id);
      return;
    }
    case "entries_changed": {
      // An in-flight older page may still contain the rewritten copy.
      const page = historyPages.get(e.session_id);
      if (page) historyPages.set(e.session_id, { ...page });
      // Stored items were rewritten in place (a secret was moved out of the chat): show the new copies.
      if (!state.sessions[e.session_id]?.loaded) return;
      setState(
        "sessions",
        e.session_id,
        produce((d) => {
          for (const n of e.entries) {
            const i = d.entries.findIndex((x) => x.seq === n.seq);
            if (i < 0) continue;
            keepMine(n, d.entries[i]);
            d.entries[i] = n;
            if (n.kind !== "tool_result") continue;
            d.results[n.call_id] = n;
            if (!goesOn(n)) delete d.background[n.call_id];
          }
          d.entriesVersion++;
        }),
      );
      return;
    }
    case "stream_started": {
      const s = state.sessions[e.session_id];
      if (!s) return;
      setState("sessions", e.session_id, "streaming", {
        content: [],
        model: e.model,
        author: e.author ?? s.info.bot_id,
        startedAt: heardNow(),
        ended: false,
      });
      return;
    }
    case "stream_delta": {
      const s = state.sessions[e.session_id];
      if (!s) return;
      const d = e.delta;
      if (!s.streaming || s.streaming.ended) {
        setState("sessions", e.session_id, "streaming", {
          content: [],
          model: s.streaming?.model ?? s.info.model,
          author: s.streaming?.author ?? s.info.bot_id,
          startedAt: heardNow(),
          ended: false,
        });
      }
      const st = state.sessions[e.session_id].streaming!;
      const now = heardNow();
      if (d.part === "thinking" && !st.thinkStart) setState("sessions", e.session_id, "streaming", "thinkStart", now);
      if (d.part !== "thinking" && st.thinkStart && !st.thinkEnd)
        setState("sessions", e.session_id, "streaming", "thinkEnd", now);
      if (d.part === "tool_call" && d.input_bytes !== undefined) {
        if (!st.inputBytes) setState("sessions", e.session_id, "streaming", "inputBytes", {});
        setState("sessions", e.session_id, "streaming", "inputBytes", d.index, d.input_bytes);
      }
      if (d.part === "thinking" && d.summary && !st.thinkingSummary)
        setState("sessions", e.session_id, "streaming", "thinkingSummary", true);
      const cur = st.content[d.index];
      if (d.part === "text" || d.part === "thinking") {
        if (cur && cur.type === d.part) {
          setState(
            "sessions",
            e.session_id,
            "streaming",
            "content",
            d.index,
            produce((p) => {
              (p as { text: string }).text += d.text;
            }),
          );
        } else {
          setState("sessions", e.session_id, "streaming", "content", d.index, { type: d.part, text: d.text });
        }
      } else {
        if (cur && cur.type === "tool_call") {
          setState(
            "sessions",
            e.session_id,
            "streaming",
            "content",
            d.index,
            produce((p) => {
              const tc = p as Extract<AssistantPart, { type: "tool_call" }>;
              tc.arguments = String(tc.arguments ?? "") + d.arguments;
              if (d.id) tc.id = d.id;
              if (d.name) tc.name = d.name;
            }),
          );
        } else {
          setState("sessions", e.session_id, "streaming", "content", d.index, {
            type: "tool_call",
            id: d.id,
            name: d.name,
            arguments: d.arguments,
          });
        }
      }
      return;
    }
    case "stream_ended": {
      const s = state.sessions[e.session_id];
      if (!s?.streaming) return;
      setState("sessions", e.session_id, "streaming", "ended", true);
      // Safety net: if no final entry follows shortly, drop the stream.
      setTimeout(() => {
        const cur = state.sessions[e.session_id]?.streaming;
        if (cur && cur.ended) setState("sessions", e.session_id, "streaming", null);
      }, 4000);
      return;
    }
    case "tool_started": {
      if (!state.sessions[e.session_id]) return;
      setState("sessions", e.session_id, "running", e.call_id, {
        call_id: e.call_id,
        name: e.name,
        output: "",
        startedAt: heardNow(),
      });
      return;
    }
    case "tool_output": {
      const s = state.sessions[e.session_id];
      if (!s) return;
      const goes = s.background[e.call_id] ? "background" : "running";
      if (!s[goes][e.call_id]) {
        // (No turn waits for it any more.)
        if (s.results[e.call_id] || s.info.commands?.some((c) => c.call_id === e.call_id)) return;
        setState("sessions", e.session_id, "running", e.call_id, {
          call_id: e.call_id,
          name: "tool",
          output: "",
          startedAt: heardNow(),
        });
      }
      // Nobody opened this chat: what its command wrote so far comes with it when somebody does.
      if (!s.loaded) return;
      setState("sessions", e.session_id, goes, e.call_id, "output", (o) => {
        // A piece that begins with `\r` writes the line that stands there anew: a progress bar.
        const next = e.chunk.split("\r").reduce((all, piece, i) => (i ? all.slice(0, all.lastIndexOf("\n") + 1) : all) + piece, o);
        return next.length > 256_000 ? next.slice(-200_000) : next;
      });
      return;
    }
    case "approval_requested": {
      const s = state.sessions[e.session_id];
      if (!s) return;
      // The server refreshes an old card's age and one-time-only choice.
      const index = s.approvals.findIndex((a) => a.id === e.request.id);
      if (index >= 0) setState("sessions", e.session_id, "approvals", index, e.request);
      else setState("sessions", e.session_id, "approvals", (l) => [...l, e.request]);
      return;
    }
    case "approval_resolved":
      if (!state.sessions[e.session_id]) return;
      setState("sessions", e.session_id, "approvals", (l) => l.filter((a) => a.id !== e.request_id));
      return;
    case "queue_changed":
      if (!state.sessions[e.session_id]) return;
      setState("sessions", e.session_id, produce((d) => takeQueue(d, e.queued)));
      return;
    case "job_updated": {
      const i = state.jobs.findIndex((j) => j.id === e.job.id);
      if (i >= 0) setState("jobs", i, reconcile(e.job));
      else setState("jobs", (l) => [...l, e.job]);
      return;
    }
    case "job_removed":
      setState("jobs", (l) => l.filter((j) => j.id !== e.id));
      return;
    case "bot_updated": {
      const i = state.bots.findIndex((b) => b.id === e.bot.id);
      if (i >= 0) setState("bots", i, reconcile(e.bot));
      else setState("bots", (l) => [...l, e.bot]);
      return;
    }
    case "bot_removed":
      setState("bots", (l) => l.filter((b) => b.id !== e.id));
      return;
    case "mosaics_changed":
      for (const cb of mosaicListeners) cb(e.layout);
      return;
    case "board_updated":
      upsertBoard(e.board);
      return;
    case "board_removed":
      setState("boards", produce((d) => void delete d[e.id]));
      for (const cb of boardRemovedListeners) cb(e.id);
      return;
    case "setup_progress": {
      const list = state.progress[e.task] ?? [];
      const i = list.findIndex((x) => x.step === e.step);
      const item = { step: e.step, done: e.done, error: e.error };
      setState("progress", e.task, i >= 0 ? list.map((x, j) => (j === i ? item : x)) : [...list, item]);
      return;
    }
    case "providers_changed":
      void refreshProviders();
      void refreshDefaultModel();
      return;
    case "voice_changed":
      batch(() => {
        if (state.server) setState("server", { voice_engine: e.engine, voice: e.voice, voice_talk: e.talk });
        if (e.route_changed || e.engine === "off") setVoiceRouteTick(n => n + 1);
      });
      return;
    case "resync":
      return fellBehind();
    case "notice": {
      // Chat progress, reconnects and automatic retry notices already live
      // in the transcript. Toast only errors and server-wide notices.
      if (e.session_id && e.level !== "error") return;
      const title = e.session_id ? state.sessions[e.session_id]?.info.title || undefined : undefined;
      toast({ key: `notice:${e.session_id ?? "server"}`, level: e.level === "warning" ? "warning" : e.level === "error" ? "error" : "info", title, message: e.message });
      return;
    }
  }
}

// ── rewind ───────────────────────────────────────────────────────────────

/** How long the rewound rows take to fade out before they go. */
export const rewindFadeMs = () => motionMs("--t");
/** Sessions this device is rewinding: their `session_rewound` is applied by the caller, with the result. */
const localRewinds = new Set<string>();

/** This device is rewinding a session's history to `from`: fade out what comes after. */
export function beginLocalRewind(id: string, from: number) {
  localRewinds.add(id);
  if (state.sessions[id]) setState("sessions", id, "rewind", { from, local: true });
}

/** The rewind did not happen: everything stays. */
export function cancelLocalRewind(id: string) {
  localRewinds.delete(id);
  if (state.sessions[id]?.rewind) setState("sessions", id, "rewind", null);
}

/**
 * History after entry `toSeq` is gone: drop it here, then catch up with the
 * server (a harness note may already follow the cut). New entries reuse the
 * freed seqs; transcript items are keyed by seq *and* timestamp, so nothing
 * of the old ones can linger.
 */
export function applyRewind(id: string, toSeq: number) {
  localRewinds.delete(id);
  historyPages.delete(id);
  const s = state.sessions[id];
  if (!s) return;
  setState(
    "sessions",
    id,
    produce((d) => {
      const cut = d.entries.findIndex((e) => e.seq > toSeq);
      d.hasOlderHistory = false;
      if (cut >= 0) {
        for (const e of d.entries.slice(cut)) {
          if (e.kind === "tool_result") delete d.results[e.call_id];
          if (e.kind === "assistant") {
            delete d.thinkMs[e.seq];
            for (const p of e.content) if (p.type === "tool_call") delete d.toolMs[p.id];
          }
        }
        d.entries.splice(cut);
      }
      if (d.info.last_seq > toSeq) d.info.last_seq = toSeq;
      d.rewind = null;
    }),
  );
  // A rewind may cut before the installed page. Re-establish its older cursor,
  // rather than marking the retained (possibly empty) tail as complete.
  if (s.loaded) void refetchRewound(id);
}

async function refetchRewound(id: string) {
  // A load that started before the rewind would bring the old entries back:
  // after one, reload everything instead of just what follows the cut.
  const stale = inflight.get(id);
  if (stale) await stale.promise.catch(() => {});
  if (state.sessions[id]) await loadSession(id, false).catch(() => {});
}

// ── derived helpers ──────────────────────────────────────────────────────

export function allModels(): ModelInfo[] {
  return state.providers.flatMap((p) => p.models);
}

export function findModel(ref: ModelRef | null | undefined): ModelInfo | undefined {
  if (!ref) return undefined;
  const p = state.providers.find((x) => x.id === ref.provider);
  return p?.models.find((m) => m.id === ref.model);
}

/** A preset or a saved default whose account signed out is not ready. */
export function modelReady(ref: ModelRef | null | undefined): boolean {
  return !!ref && state.providers.some((p) => p.id === ref.provider && p.authenticated && p.models.some((m) => m.id === ref.model));
}

export function defaultModel(): ModelRef | null {
  if (modelReady(state.server?.default_model)) return state.server!.default_model!;
  // One that was only found on the network waits until somebody picks it.
  const p = state.providers.find((x) => x.authenticated && x.models.length && !x.found);
  return p ? { provider: p.id, model: p.models[0].id } : null;
}
/** Nothing can answer yet: connecting an AI comes first. */
export const noAi = () => state.providersLoaded && !defaultModel();

/** What the models were called here last: on a slow line the chats are there seconds before the list of the models. */
let names: Record<string, string> | undefined;

/** Before that list a model has the name it had last time, or none: no name that changes. */
export function modelLabel(ref: ModelRef | null | undefined): string {
  const loaded = state.providersLoaded;
  if (!loaded) ref ??= state.server?.default_model;
  if (!ref) return loaded ? "Default model" : "";
  const key = `${ref.provider}/${ref.model}`;
  names ??= lsGet<Record<string, string>>("tessera.models", {});
  if (!loaded) return names[key] ?? "";
  // Claude Code lists its newest models as "opus" and no old ones: their own IDs read like the names it gives ("Opus 5.6").
  const name = findModel(ref)?.name ?? ref.model?.replace(/^claude-([a-z])([a-z]+)-(\d+)(?:-(\d\d?))?(-\d{8})?$/, (_, a, b, n, m) => a.toUpperCase() + b + " " + n + (m ? "." + m : ""));
  // Several ChatGPT or Claude accounts: which one ("GPT-5.5 · Work").
  const tag = accountTag(ref.provider);
  const label = tag ? `${name} · ${tag}` : name;
  if (names[key] !== label) {
    names[key] = label;
    lsSet("tessera.models", names);
  }
  return label;
}

/** A subscription account's short name, when there are several of its kind ("Work"; the usual one "ChatGPT"). */
export function accountTag(provider: string): string | null {
  const p = state.providers.find((x) => x.id === provider);
  if (!p || (p.kind !== "openai_codex" && p.kind !== "claude_code")) return null;
  if (state.providers.filter((x) => x.kind === p.kind).length < 2) return null;
  return accountShort(p);
}

/** "ChatGPT (Work)" → "Work"; "ChatGPT (subscription)" → "ChatGPT"; anything else as it is. */
export function accountShort(p: { name: string; kind: ProviderKind }): string {
  const m = /^(ChatGPT|Claude) \((.+)\)$/.exec(p.name.trim());
  if (!m) return p.name;
  return /subscription/i.test(m[2]) ? m[1] : m[2];
}

export const botById = (id: string | null | undefined): Bot | undefined => (id ? state.bots.find((b) => b.id === id) : undefined);
export const botByHandle = (h: string): Bot | undefined => {
  const k = h.replace(/^@/, "").toLowerCase();
  return state.bots.find((b) => b.handle.toLowerCase() === k);
};

/** A private bot-to-bot conversation (read-only for the user). */
export const isBotDm = (s: SessionInfo | undefined) => !!s && s.kind === "channel" && !!s.bot_id;
/** A room where bots (and the user) talk. */
export const isRoom = (s: SessionInfo | undefined) => !!s && s.kind === "channel" && !s.bot_id;

const asking = createMemo(() => Object.values(state.boards).filter((b) => !!b.ask));
/** Boards of a chat that wait for the user's input (a signature, a choice…). */
export const pendingAsks = (sessionId: string | null | undefined): Whiteboard[] =>
  sessionId ? asking().filter((b) => b.session_id === sessionId || state.sessions[b.session_id]?.info.parent_id === sessionId) : [];

/** A chat waits for the person: for their yes, their answer, or a login. */
export const needsYou = (sessionId: string | null | undefined): boolean => {
  const s = sessionId ? state.sessions[sessionId] : undefined;
  return !!s && (!!s.info.now?.needs?.length || s.info.status === "awaiting_approval" || s.approvals.length > 0 || pendingAsks(sessionId).length > 0);
};

/** All that wait for the person, the longest first: a bot's chat, a scheduled task's run and one in the archive like any
 *  other. What a helper needs, the chat it works for says. */
export const allNeeds = createMemo(() => {
  const since = (i: SessionInfo) => i.now?.needs?.[0]?.since ?? i.updated_at;
  return Object.values(state.sessions).map((s) => s.info).concat((state.archived ?? []).filter((i) => !state.sessions[i.id]))
    .filter((i) => i.kind !== "subagent" && (!!i.now?.needs?.length || needsYou(i.id))).sort((a, b) => since(a) - since(b));
});

/** A chat's facts, also when it is in the archive. */
export const chatInfo = (id: string | null | undefined) => id ? state.sessions[id]?.info ?? state.archived?.find((s) => s.id === id) : undefined;

export const isBusy = (s: SessionInfo | undefined) =>
  !!s && (s.status === "running" || s.status === "awaiting_approval" || s.status === "compacting");
