// A chat whose sign-in ended: signed in again right there, by the kind of its account (components/chat/LiveNotes.tsx).
import { state } from "../../lib/store";
import ChatGptSignIn from "./ChatGpt";
import ClaudeSignIn from "./Claude";

export default function SignInAgain(props: { provider: string; onSigned: (yes: boolean) => void; onDone: () => void }) {
  const claude = state.providers.find((p) => p.id === props.provider)?.kind === "claude_code";
  return claude ? <ClaudeSignIn provider={props.provider} onDone={() => props.onDone()} /> : <ChatGptSignIn provider={props.provider} onSigned={props.onSigned} onDone={props.onDone} />;
}
