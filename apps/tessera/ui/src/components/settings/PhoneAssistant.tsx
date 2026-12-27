import { For } from "solid-js";
import { assistantChoice, setAssistantChoice } from "../../lib/phoneAssistant";
import { state } from "../../lib/store";
import { Row } from "./kit";

/** Per-phone routing. Speech engines and the normal chat settings stay shared. */
export function PhoneAssistant() {
  return <Row id="set-phone-assistant" col title="Phone assistant"
    help={<div class="media-assistant-facts">
      <p>Start a Tessera voice chat with Android's assistant shortcut. It uses the speech settings above.</p>
      <p>Unlock your phone first. The shortcut can't start listening while it's locked.</p>
      <p>To turn it off, change the Digital assistant app in Android Settings.</p>
    </div>}
    details={<p>To turn it on, go to Android Settings → Apps → Default apps → Digital assistant app and choose Tessera. On Samsung, look under Advanced features → Side button → Press and hold → Digital assistant. Your phone may also offer a swipe from a bottom corner. This phone's chat choice doesn't change which service receives audio.</p>}>
      <label class="field"><span class="field-label">Assistant chat</span>
        <select class="input" aria-label="Assistant chat" value={assistantChoice()} onChange={(e) => setAssistantChoice(e.currentTarget.value)}>
          <option value="recent">Fresh chat, continue for 5 minutes</option>
          <option value="continue">Always continue one Assistant chat</option>
          <For each={state.bots}>{(bot) => <option value={`bot:${bot.id}`}>Talk to {bot.name}</option>}</For>
        </select>
      </label>
  </Row>;
}
