// A question an agent asks: a choice, yes or no, a line of text, a signature. Always the app's own UI, never
// inside a page's frame: in the chat, and under the page it is about while that is open in a tile.
import { For, Match, Show, Switch, createMemo, createSignal, createUniqueId, onCleanup, onMount, type JSX } from "solid-js";
import type { AskAnswer } from "../../proto/AskAnswer";
import type { Whiteboard } from "../../proto/Whiteboard";
import { answerAsk, choiceNotes } from "../../lib/boardControls";
import { answering, cardAnswered, cardShown, pressedTwice, tooSoon } from "../../lib/cardKeys";
import { pressable, tooEarly } from "../../lib/cardPress";
import { plainWords } from "../../lib/stepWords";
import { state } from "../../lib/store";
import { coarsePointer } from "../../lib/util";
import { NeedKey } from "../chat/NeedKey";
import { Icon, Spinner, type IconName } from "../icons";
import { SignaturePad, type SignatureHandle } from "./SignaturePad";
import "../../styles/ask.css";

/** `sent`: answered from here, and still standing until the chat has its own line for it. */
export function AskPanel(props: { board: Whiteboard; where: "tile" | "chat"; paneId?: string; sent?: AskAnswer; page?: JSX.Element }) {
  const ask = () => props.board.ask!;
  const input = () => ask().input;
  const [sending, setSending] = createSignal<AskAnswer>();
  const given = () => props.sent ?? sending();
  const [text, setText] = createSignal("");
  const [inked, setInked] = createSignal(false);
  /** Several may be picked: what is ticked so far. */
  const [ticked, setTicked] = createSignal<number[]>([]);
  const id = createUniqueId();
  let card!: HTMLDivElement;
  let sig: SignatureHandle | undefined;

  // The first line is the question, what else was written stands under it.
  const said = () => /^(.*)\n?([^]*)$/.exec(ask().prompt.trim())!;
  const helper = () => {
    const info = state.sessions[props.board.session_id]?.info;
    return props.where === "chat" && info?.kind === "subagent" ? info.title || info.role : null;
  };
  const choice = () => {
    const i = input();
    return i.type === "choice" ? i : null;
  };
  const notes = createMemo(() => choiceNotes(props.board));
  const textInput = () => {
    const i = input();
    return i.type === "text" ? i : null;
  };
  // A web page handed over (`browser` `needs_user`): it is done there, then said here.
  const handover = () => props.board.content.type === "url" || props.board.content.type === "local";

  onMount(() => {
    pressable(card);
    if (props.where === "chat") cardShown(props.paneId ?? "", card);
    // Under its page the question takes the keyboard on a computer. In the chat it never does.
    else if (!coarsePointer()) requestAnimationFrame(() => card.querySelector<HTMLElement>(".need-field")?.focus({ preventScroll: true }));
  });
  onCleanup(() => { if (given()) cardAnswered(); });

  const send = async (a: AskAnswer) => {
    if (given() || pressedTwice()) return;
    answering(props.paneId);
    setSending(a);
    if (!(await answerAsk(props.board, a))) setSending(undefined);
  };
  const chosen = (i: number) => {
    const g = given();
    return g ? (g.type === "choice" && g.index === i) || (g.type === "choices" && g.indexes.includes(i)) : ticked().includes(i);
  };
  const pick = (i: number) => {
    if (!choice()?.multi) return void send({ type: "choice", index: i });
    if (!given() && !pressedTwice()) setTicked((t) => (t.includes(i) ? t.filter((x) => x !== i) : [...t, i]));
  };
  const sendText = () => { if (text().trim()) void send({ type: "text", text: text().trim() }); };
  const sendTicked = () => { if (ticked().length) void send({ type: "choices", indexes: [...ticked()].sort((a, b) => a - b) }); };
  const sign = () => {
    const png = sig?.png();
    if (png) void send({ type: "signature", png });
  };

  /** While the card has the keyboard. What is typed into a field is never an answer by itself. */
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).matches("input, textarea")) return;
    const n = /^[1-9]$/.test(e.key) ? Number(e.key) - 1 : -1;
    const k = e.key.toLowerCase();
    const act = n >= 0 && n < (choice()?.options.length ?? 0) ? () => pick(n)
      : input().type === "confirm" && !handover() && (k === "y" || k === "n") ? () => send({ type: "confirm", yes: k === "y" })
      : null;
    if (!act) return;
    e.preventDefault();
    if (!e.repeat && !tooSoon(e, tooEarly(card))) void act();
  };

  const Answer = (b: { icon: IconName; words: string; key?: string; main?: boolean; off?: boolean; sent?: boolean; act: () => void }) => (
    <button type="button" class="btn" classList={{ "btn-primary": b.main }} disabled={!!given() || b.off} onClick={b.act}>
      <NeedKey icon={b.icon} key={b.key} busy={b.sent} />
      {b.words}
    </button>
  );
  const Skip = () => (
    <button type="button" class="btn btn-ghost ask-cancel" disabled={!!given()} onClick={() => void send({ type: "cancel" })} data-tip="It goes on without an answer">
      <Show when={given()?.type === "cancel"}><Spinner size={14} /></Show>
      Skip
    </button>
  );

  return (
    <div ref={card} class={`need-card ask ask-${props.where}`} data-ask={input().type} tabIndex={0} onKeyDown={onKey} role="group" aria-labelledby={id}>
      <p class="need-title ask-prompt" id={id}>
        <Icon name={input().type === "signature" ? "pen" : "help"} size={16} stroke={1.8} aria-label="Needs your answer:" />
        {plainWords(said()[1])}
      </p>
      <Show when={said()[2].trim()}><p class="ask-more">{said()[2].trim()}</p></Show>
      <Show when={helper()}><p class="need-why"><span class="need-where">from the helper “{helper()}”</span></p></Show>
      <Switch>
        <Match when={input().type === "signature"}>
          <SignaturePad onChange={setInked} handle={(h) => (sig = h)} label={`Sign: ${ask().prompt}`}>
            <Answer icon="check" words="Sign" main off={!inked()} sent={given()?.type === "signature"} act={sign} />
            <Skip />
          </SignaturePad>
        </Match>
        <Match when={textInput()}>
          <Show
            when={textInput()!.multiline}
            fallback={
              <input
                class="input need-field"
                value={text()}
                placeholder={textInput()!.placeholder || "Your answer"}
                aria-labelledby={id}
                onInput={(e) => setText(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.isComposing) {
                    e.preventDefault();
                    sendText();
                  }
                }}
              />
            }
          >
            <textarea
              class="input need-field"
              rows={3}
              value={text()}
              placeholder={textInput()!.placeholder || "Your answer"}
              aria-labelledby={id}
              onInput={(e) => setText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  sendText();
                }
              }}
            />
          </Show>
        </Match>
        <Match when={choice()}>
          <div class="ask-choices" role="group" aria-labelledby={id}>
            <For each={choice()!.options}>
              {(o, i) => (
                <button type="button" role={choice()!.multi ? "checkbox" : undefined} aria-checked={choice()!.multi ? chosen(i()) : undefined} class="ask-choice" classList={{ on: chosen(i()) }} disabled={!!given()} onClick={() => pick(i())}>
                  <Show when={choice()!.multi}><span class="ask-tick"><Icon name="check" size={12} stroke={2.4} /></span></Show>
                  <span class="ask-choice-label">
                    {o}
                    <Show when={notes()[i()]}>{(note) => <small>{plainWords(note())}</small>}</Show>
                  </span>
                  <Show when={given() && chosen(i())} fallback={<Show when={i() < 9}><kbd aria-hidden="true">{i() + 1}</kbd></Show>}><Spinner size={14} /></Show>
                </button>
              )}
            </For>
          </div>
        </Match>
      </Switch>
      <Show when={input().type !== "signature"}>
        <div class="need-actions ask-actions">
          <Switch>
            <Match when={textInput()}><Answer icon="arrowUp" words="Send" main off={!text().trim()} sent={given()?.type === "text"} act={sendText} /></Match>
            <Match when={choice()?.multi}><Answer icon="arrowUp" words="Send" main off={!ticked().length} sent={given()?.type === "choices"} act={sendTicked} /></Match>
            <Match when={input().type === "confirm"}>
              <For each={[true, false]}>
                {(yes) => (
                  <Answer
                    icon={yes ? "check" : "x"}
                    words={handover() ? (yes ? "Done" : "I can't") : yes ? "Yes" : "No"}
                    key={handover() ? undefined : yes ? "Y" : "N"}
                    main={yes}
                    sent={(() => { const g = given(); return g?.type === "confirm" && g.yes === yes; })()}
                    act={() => void send({ type: "confirm", yes })}
                  />
                )}
              </For>
            </Match>
          </Switch>
          <Show when={!handover()}><Skip /></Show>
          {props.page}
        </div>
      </Show>
    </div>
  );
}
