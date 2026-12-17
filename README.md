# ChatGPT Agent Bridge (Chrome extension, Manifest V3)

Relays messages between two ordinary ChatGPT conversations open in two Chrome tabs:

```
Agent A (tab) → Agent B (tab) → Agent A → Agent B → …
```

No OpenAI API, no Playwright/Selenium, no screenshots/OCR, no mouse or clipboard automation.
Content scripts interact with the ChatGPT page DOM directly, using your existing logged-in session.

```
ChatGPT Tab A ⇄ Content Script A ⇄ Service Worker (authoritative state) ⇄ Content Script B ⇄ ChatGPT Tab B
```

---

## 1. Install (Load unpacked)

1. Save this folder somewhere permanent (for example `~/chatgpt-agent-bridge`). It must contain `manifest.json` at the top level.
2. Open **chrome://extensions** in Chrome (version 116 or newer).
3. Turn on **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the folder that contains `manifest.json`.
5. Optional: click the puzzle-piece icon in the toolbar and **pin** "ChatGPT Agent Bridge".

After editing any file, press the **reload ↻** icon on the extension's card in chrome://extensions,
then reload the ChatGPT tabs (or just press START; the extension re-injects itself if needed).

## 2. Set up the two agents

1. Open **https://chatgpt.com** in a tab and start a conversation for **Agent A**. Give it its
   instructions (role, goal, "when the discussion is finished, reply with `<FINISHED>`", …) and
   let it produce at least one reply. **That latest reply is the first message forwarded to B.**
2. Open a **second tab** with a separate conversation for **Agent B** and give it its instructions.
   B can be a brand-new chat with only your instructions, or an existing one.
3. Keep both tabs open. They can stay in the background, but don't close them, and don't navigate
   them to another conversation while the bridge is running.

Tip: tell each agent what the envelope means, for example: *"Messages wrapped in `<AGENT_MESSAGE>`
come from another AI agent. Reply to it directly. When the task is complete, end your reply with `<FINISHED>`."*

## 3. Start the bridge

1. Click the extension icon. The popup lists every open ChatGPT tab.
2. Choose **Agent A** and **Agent B** from the drop-downs (use *Refresh tabs* if a tab is missing).
3. Optional: press **Diagnose**. The debug log then shows, for each tab, whether the message box,
   Send/Stop buttons, messages and latest reply were found. Use this first if something doesn't work.
4. Set **Maximum turns** (**0 = unlimited**: runs until the stop phrase, STOP, a duplicate, a timeout or an error), **Delay after response completion (ms)** and **Stop phrase** (default `<FINISHED>`).
   *Advanced* has: start direction (A→B or B→A), stabilization delay, no-progress timeout, nudge settings,
   auto-Retry, auto-"Continue generating", and the instruction placed before every forwarded message.
5. Press **START**.

You can close the popup; the bridge keeps running in the service worker. Use **⧉** to open the
control panel in a full tab with a larger log. **PAUSE** keeps all state, **RESUME** continues from
exactly where it stopped, and **STOP** ends the run.

Each forwarded message looks like this:

```
This is a message from the other agent. Respond directly to the content inside AGENT_MESSAGE. Do not address the human operator unless necessary.

<AGENT_MESSAGE sender="Agent A" turn="7" id="ab-k3j9x0q2m7p1">
…the other agent's complete reply…
</AGENT_MESSAGE>
```

### Operator notes (steering the agents mid-conversation)

Type a note in the **Operator note** box, choose which agents get it, then pick a mode. In both
modes the agents keep answering **each other**; nobody is asked to reply to you.

* **Add to next turn** (default): the note is attached above the next message each chosen agent
  receives from the other agent, as an `<OPERATOR_MESSAGE>` block. Nothing is interrupted. If a
  message to that agent has not been typed in yet, the note is folded into it right away.
* **Apply now**: the agent that is currently writing is stopped (ChatGPT's Stop button). It gets the
  note and is asked to redo its reply to the other agent. That redone reply is then forwarded as
  usual, with the note attached for the other agent too. If nobody is writing at that moment, the
  note is simply attached to the next message.

Notes don't count as turns, and the redo request uses the same duplicate protection as every other message.

### Nudging a stalled agent

Sometimes ChatGPT finishes a "reply" with no text the bridge can forward: it stops generating and shows
nothing, or only a tool result or file. The bridge then waits for a reply that never comes.

- **Automatic nudge:** if the agent you are waiting on makes no progress for *Nudge a stalled agent after*
  (default 60 s; checked every 30 s), the bridge sends that agent the **nudge message**. The default asks it to write its
  reply to the other agent's last message again, as plain text. The reply to the nudge is forwarded to the other agent as usual.
  Up to *Nudges per turn* (default 2) are sent. After that, once the no-progress timeout passes, the bridge
  **pauses** (it no longer stops), so you can look at the tab.
- **NUDGE button:** sends the nudge message right away to the agent the bridge is waiting on. If the bridge
  is paused, NUDGE also resumes it.
- If the agent is still showing "generating" while stalled, it is stopped first.
- A late reply to the original message is ignored. Only the reply after the nudge is forwarded.
- Nudges don't count as turns. Queued operator notes ride along with the nudge.

`id` is a random per-message nonce. The extension uses it to recognise its own message in the
conversation, which is how it guarantees a message is never submitted twice (see below).

---

## 4. Project structure

```
manifest.json
src/
  background.js        service-worker entry: Chrome event listeners, input validation
  bridge.js            the relay state machine (reducer + serialized dispatcher + effects)
  storage.js           chrome.storage.local state, config defaults/sanitizing, debug log
  hashing.js           text normalisation, SHA-256 hashing, nonces (shared SW + content)
  chatgpt-adapter.js   ALL ChatGPT DOM knowledge: selectors, composer, send, generation state, text extraction
  content.js           per-tab operation runner (collect / send / await), MutationObserver watching
  popup/
    popup.html  popup.js  popup.css
```

No dependencies and no build step; it's plain JavaScript.

## 5. How it works

### State machine (service worker, `bridge.js`)

`state.status`: `idle | running | paused | stopped`. While running, `state.phase` is:

| phase     | meaning | content-script operation |
|-----------|---------|--------------------------|
| `collect` | read the starting agent's latest **completed** reply | `AB_COLLECT` |
| `send`    | deliver `state.pending` (enveloped message, nonce) to the target | `AB_SEND` |
| `await`   | wait for the target's reply to that specific message | `AB_AWAIT` (continues automatically after a send) |

When a reply arrives it is checked (stop phrase, max turns, duplicate), wrapped into a new
`pending` message for the other agent, `turn` is incremented, and the phase returns to `send`.

* **Every** event (popup command, content report, tab change, alarm) goes through `dispatch()`, which
  processes events strictly one at a time: *load state from `chrome.storage.local` → reduce → save → run effects*.
  Commands to tabs are sent only **after** the new state is persisted.
* There is exactly one outstanding content-script operation, `state.op`, with a random `opId`.
  Any report whose `opId` doesn't match the current op is ignored. Late, duplicated or
  pre-pause reports therefore can't advance the state machine.
* State persisted: tab IDs and conversation IDs for A and B, status, phase, current speaker, turn,
  pending message, the outstanding op, `lastMessageFromA/B`, `lastMessageHashFromA/B`, forwarded
  hashes, seen assistant message IDs, duplicate count, last error, timestamps and configuration.

### Sending (`content.js` + `chatgpt-adapter.js`)

1. Wait for the page to settle and for the target to **not** be generating.
2. If a user message containing the nonce already exists, report `already_present` and don't send again.
3. Insert the full text into the composer. The adapter tries `execCommand('insertText')`, then a
   DOM write that ProseMirror picks up, then a synthetic paste event. Each attempt is verified by
   comparing the composer text to the message (ignoring whitespace and markdown punctuation).
4. **Commit handshake:** the content script asks the service worker for permission (`CS_SEND_COMMIT`).
   The worker records `pending.submitAttempted = true` *before* answering. It refuses if the bridge
   was paused or stopped, or the op is stale.
5. Click the Send button, or press Enter if no Send button can be found. This is the same submission path ChatGPT uses.
6. Confirm by finding the nonce in a new user message. If it can't be confirmed, the bridge
   **pauses** rather than retrying blindly.

### Detecting completion

A `MutationObserver` (plus a 0.5 s safety poll and a 30 s service-worker "poke") re-evaluates the
watched reply. A reply is forwarded only when **all** of these hold:

* it is the assistant reply that follows **our** user message (the one with the nonce), or at START
  the reply after the latest user message;
* it has text;
* ChatGPT is not generating. That means no Stop control, no streaming markers, and the turn-state
  attribute (`data-talvt-turn-state`) is `complete`. Unknown turn states count as *still generating*;
* neither the text nor the generating state changed for **stabilization delay** ms;
* that is still true after the extra **delay after response completion**.

Fixed sleeps are never the primary signal; the delays only add margin after the DOM says "done".

### Duplicate and loop protection

* Every forwarded text's SHA-256 (of normalised text) is stored in `forwardedHashes`. The worker
  recomputes the hash itself and never trusts the content script's. A reply identical to anything
  already forwarded stops the bridge instead of being sent.
* Each message has a nonce. Before typing, the content script checks the conversation for it, so a
  retry, resume or reload can never submit the same message twice.
* After `submitAttempted` is recorded, a message whose delivery can't be confirmed is **not**
  re-sent automatically. The bridge pauses with `send_unconfirmed`. RESUME re-sends only if the
  nonce is still absent from the conversation.
* Assistant message IDs already processed are remembered. A watch that reports one again stops the bridge.
* Your injected user message can't be mistaken for a reply: replies are read only from
  assistant-role elements that follow the nonce-bearing user message.

### Stop conditions

| Condition | Result |
|-----------|--------|
| Either agent outputs the stop phrase | stopped |
| Maximum turns forwarded and the last reply received (never, if max turns is 0) | stopped |
| STOP pressed | stopped |
| Either tab closed | stopped |
| ChatGPT rate limit / logged out / conversation missing | stopped |
| Transient ChatGPT error (after auto-Retry attempts) | paused |
| Duplicate reply | stopped |
| No progress from the agent being waited on for *Nudge after* (default 60 s) | nudged (up to *Nudges per turn*) |
| Still no progress for *No-progress timeout* (default 180 s) after the nudges | paused; NUDGE or RESUME |
| One reply longer than 30 min, or the starting reply never completes | stopped |
| Message can't be delivered within 90 s | paused |
| Manual message typed into a bridged conversation | paused; RESUME forwards the latest reply |
| Tab navigated to another conversation | paused |
| Extension reloaded while running | paused; RESUME is safe |

### Reliability notes

* **Service-worker suspension:** all state lives in `chrome.storage.local`, and every listener is
  registered at top level. Long waits happen in the content script, which pushes results to the
  worker (`chrome.runtime.sendMessage` wakes it), retries until acknowledged, and sends progress
  heartbeats. A `chrome.alarms` watchdog (30 s) enforces timeouts, checks the tabs still exist,
  and re-arms an op the page lost.
* **Tab reload:** the fresh content script announces itself (`CS_READY`). The worker re-arms the
  current op with a new `opId`. A re-armed send re-checks the nonce first, and a re-armed wait finds
  the reply by the nonce, so nothing is duplicated.
* **Background tabs:** observation is DOM-driven, so it keeps working. Chrome throttles timers in
  hidden tabs, so the final stabilization check can lag by up to ~1 minute in a long-hidden tab;
  the 30 s alarm poke limits this. **Memory Saver** can discard idle tabs. Add `chatgpt.com` to
  *Settings → Performance → Always keep these sites active*. A discarded tab pauses the bridge.
* **Regenerate:** regenerating the reply the bridge is currently waiting for is fine; the newest
  version is used. Regenerating an older reply that was already forwarded has no effect.
* **Very long replies:** "Continue generating" is clicked automatically (optional). The
  no-progress timer resets while text grows or ChatGPT reports it is generating, including
  "thinking" phases.
* **Logging:** the log shows status events and an 80-character snippet of each reply. The extension
  never reads cookies, tokens or headers, and the logger also redacts anything token-like.

## 6. When ChatGPT changes its page

All DOM knowledge is in `src/chatgpt-adapter.js` → `SELECTORS` and `PATTERNS`:

* `composer`, `composerScope`, `sendButton`, `stopButton`: the message box and its buttons
  (ordered fallbacks; stable attributes first: `data-*`, `aria-label`, `role`, element type).
* `messageStrategies`: how user and assistant messages are marked. It currently supports
  `data-transcript-key="user-message…/assistant-message…"` (2026 UI), `data-message-author-role`,
  `data-turn`, and the `data-conversation-role` headings. If none match, it auto-discovers any `data-*`
  attribute whose value is `user`/`assistant`.
* `turnState`: the per-turn completion attribute (`data-talvt-turn-state`).
* `assistantContent`, `textSkip`: what text is extracted from a reply. It is converted back to
  markdown, including code fences with language, lists, tables and KaTeX source.
* `PATTERNS.errors`: error texts and whether they are retryable.

Press **Diagnose** in the popup to see which selector and strategy each tab currently matches.

## 7. Known limitations

* The Send button only appears in the live page after text is typed, and its exact label can
  change. If none of the `sendButton` selectors match, the extension presses Enter instead. The log
  says which method was used.
* ChatGPT may turn a very long paste into a file attachment. The extension detects a new
  attachment, removes it, and uses a non-paste insertion method instead.
* Editing a bridged message (branching) or deleting the conversation pauses the bridge
  (`anchor_missing`), because the forwarded message can no longer be found.
* Only one bridge (one A/B pair) runs at a time.
