// Signing in to a ChatGPT account. The server keeps the attempt (engine/signin.rs); this device remembers only its
// name, so that a page that was loaded again, or an app its phone had ended, goes on with it.
import type { OAuthStart } from "../proto/OAuthStart";
import type { SignIn } from "../proto/SignIn";
import { native } from "./native";
import { call, state } from "./store";
import { isTauri, lsGet, lsSet } from "./util";

/** How it goes on: OpenAI's page leads back here, a code is typed in there, or the address it ends on is brought here. */
export type SignInWay = "browser" | "code" | "paste";
interface Kept {
  id: string;
  way: SignInWay;
  at: number;
}

const KEPT_MS = 15 * 60_000;
const key = (provider: string) => `tessera.signin.${state.conn.serverId ?? "here"}.${provider}`;
/** The sign-in of this device that may still be going on. */
export function keptSignIn(provider: string): Kept | null {
  const kept = lsGet<Kept | null>(key(provider), null);
  return kept?.id && Date.now() - kept.at < KEPT_MS ? kept : null;
}
export const keepSignIn = (provider: string, id: string, way: SignInWay) => lsSet(key(provider), { id, way, at: Date.now() } satisfies Kept);
export const forgetSignIn = (provider: string) => lsSet(key(provider), undefined);

/** This page runs in a browser of the computer Tessera runs on: the server itself can wait for the way back. */
export const onServersComputer = () => !isTauri && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

const oldServer = (e: unknown) => {
  const err = e as { code?: string; message?: string };
  return err.code === "bad_request" && /unknown variant|unknown method|invalid request/i.test(err.message ?? String(e));
};

type Start = { provider: string; way: "browser" | "code"; here?: boolean; id?: string };
/** Begin one, or add a code to it. A server from before this gives a code of the old kind: it has no name to ask by. */
export async function startSignIn(params: Start): Promise<SignIn> {
  try {
    return await call<SignIn>({ method: "start_sign_in", params });
  } catch (e) {
    if (!oldServer(e)) throw e;
    const s = await call<OAuthStart>({ method: "start_oauth", params: { provider: params.provider } });
    return { id: "", provider: params.provider, state: "waiting", code: s.user_code ?? undefined, code_url: s.url, left_ms: KEPT_MS };
  }
}
export const getSignIn = (id: string) => call<SignIn>({ method: "get_sign_in", params: { id } });
export const answerSignIn = (id: string, answer: string) => call<SignIn>({ method: "answer_sign_in", params: { id, answer } });
/** Not wanted any more, here and on the server. */
export function cancelSignIn(id: string) {
  void native("sign_in_stop", { id }).catch(() => null);
  if (id) void call<null>({ method: "cancel_sign_in", params: { id } }).catch(() => null);
}

// The app's own part (src-tauri/src/signin.rs): it waits at a port of this device and opens the person's browser.
export const openInApp = (provider: string) => native<{ signIn: SignIn; opened: boolean }>("sign_in_open", { serverId: state.conn.serverId, provider });
export const pageInApp = (id: string) => native<boolean>("sign_in_page", { id });
export const codePageInApp = (url: string) => native<boolean>("sign_in_code_page", { url });
export const waitsInApp = (id: string) => native<boolean>("sign_in_waits", { id });
export const stopInApp = (id: string) => void native("sign_in_stop", { id }).catch(() => null);

/** Only OpenAI's own pages are opened (or a stand-in on this computer, for tests: an app takes that only while it is tested, `may_open`). */
export const signInPage = (url?: string | null) => (url && /^(https:\/\/auth\.openai\.com|http:\/\/127\.0\.0\.1:\d+)\/(oauth\/authorize\?|codex\/device$)/.test(url) ? url : null);
