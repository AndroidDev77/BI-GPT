/*
 * content.js — runs inside each ChatGPT tab.
 *
 * Executes one operation at a time on behalf of the service worker:
 *   AB_COLLECT : wait until the page is idle and report the latest assistant reply
 *   AB_SEND    : put a message in the composer and submit it (with a commit
 *                handshake so the service worker knows a submission may have
 *                happened), then continue as AB_AWAIT
 *   AB_AWAIT   : wait for the reply to the forwarded message to be complete
 *
 * ChatGPT-specific DOM access goes through AgentBridgeAdapter.
 */
(function () {
  'use strict';

  const previous = window.__agentBridge;
  if (previous && previous.isAlive && previous.isAlive()) return; // already running in this page
  if (previous && previous.teardown) {
    try { previous.teardown(); } catch (_) { /* orphaned instance from an older extension load */ }
  }

  const Adapter = globalThis.AgentBridgeAdapter;
  const Hash = globalThis.AgentBridgeHash;
  const instanceId = Hash.randomId('cs');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const PROGRESS_INTERVAL_MS = 4000;

  let dead = false;
  let current = null; // { opId, cancelled, done, wake }

  function isAlive() {
    try { return !dead && !!(chrome.runtime && chrome.runtime.id); } catch (_) { return false; }
  }

  function teardown() {
    dead = true;
    if (current) { current.cancelled = true; if (current.wake) current.wake(); }
  }

  /** Message the service worker. Retries transient failures; tears down if the extension went away. */
  async function report(msg, retries) {
    const attempts = (retries || 0) + 1;
    for (let i = 0; i < attempts; i++) {
      if (!isAlive()) { teardown(); return null; }
      try {
        return await chrome.runtime.sendMessage(msg);
      } catch (err) {
        if (!isAlive() || /context invalidated/i.test(String(err && err.message))) { teardown(); return null; }
        if (i < attempts - 1) await sleep(500 * (i + 1));
      }
    }
    return null;
  }

  function log(level, msg) { report({ type: 'CS_LOG', level, msg }); }

  // ---------------------------------------------------------------------------
  // Operation management: exactly one operation at a time.
  // ---------------------------------------------------------------------------

  async function cancelCurrent() {
    const op = current;
    if (!op) return;
    op.cancelled = true;
    if (op.wake) op.wake();
    await op.done.catch(() => {});
  }

  let opChain = Promise.resolve();

  function startOp(opId, fn) {
    opChain = opChain.then(async () => {
      await cancelCurrent();
      if (dead) return;
      const op = { opId, cancelled: false, wake: null };
      current = op;
      op.done = (async () => {
        try {
          await fn(op);
        } catch (err) {
          if (!op.cancelled) {
            await report({ type: 'CS_WATCH_ERROR', opId, code: 'content_exception', message: String((err && err.message) || err), fatal: false }, 3);
          }
        } finally {
          if (current === op) current = null;
        }
      })();
    });
    return opChain;
  }

  function progressReporter(op) {
    let lastSent = 0;
    let lastGenerating = null;
    let lastNote = '';
    return function progress(generating, textLength, note, force) {
      const now = Date.now();
      if (!force && generating === lastGenerating && (note || '') === lastNote && now - lastSent < PROGRESS_INTERVAL_MS) return;
      lastSent = now;
      lastGenerating = generating;
      lastNote = note || '';
      report({ type: 'CS_PROGRESS', opId: op.opId, generating, textLength, note: note || '' });
    };
  }

  // ---------------------------------------------------------------------------
  // Watching for a completed response
  // ---------------------------------------------------------------------------

  /**
   * Resolves with {message:{ids,text}} once the response is complete, or {error}
   * or {cancelled:true}. A response is complete only when ALL of these hold:
   *   - it has text,
   *   - ChatGPT's stop control / streaming markers are absent,
   *   - neither the text nor the generating state changed for stabilizationMs,
   *   - and that is still true after the extra delayMs.
   */
  function watchResponse(op, opts) {
    const { mode, nonce, acceptManual, config } = opts;
    const progress = progressReporter(op);
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let lastText = null;
      let lastChangeAt = startedAt;
      let lastGeneratingAt = 0;
      let delayStartedAt = 0;
      let retries = 0;
      let continues = 0;
      let finished = false;
      let scheduled = false;
      let note = '';

      const observer = new MutationObserver(() => schedule());
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ['aria-label', 'data-testid', 'disabled', 'aria-busy', 'class', 'hidden'] });
      const timer = setInterval(() => evaluate(), 500);

      function finish(result) {
        if (finished) return;
        finished = true;
        observer.disconnect();
        clearInterval(timer);
        op.wake = null;
        resolve(result);
      }

      function schedule() {
        if (scheduled || finished) return;
        scheduled = true;
        setTimeout(() => { scheduled = false; evaluate(); }, 150);
      }

      op.wake = () => (op.cancelled ? finish({ cancelled: true }) : evaluate());

      function evaluate() {
        if (finished) return;
        if (op.cancelled || dead) { finish({ cancelled: true }); return; }
        const now = Date.now();
        const generating = Adapter.isGenerating();
        const turn = mode === 'collect'
          ? Adapter.getLatestAssistantTurn()
          : Adapter.getResponseAfterAnchor(nonce, { acceptManual });

        if (mode === 'await') {
          if (!turn.anchorFound) {
            if (now - startedAt > config.anchorWaitMs) {
              finish({ error: { code: 'anchor_missing', fatal: false,
                message: 'The forwarded message is no longer visible in this conversation (edited, branched or navigated away?).' } });
              return;
            }
            progress(generating, 0, 'Looking for the forwarded message…');
            return;
          }
          if (turn.foreignUserMessage) {
            finish({ error: { code: 'manual_message', fatal: false,
              message: 'A message was sent manually in this conversation. Press RESUME to forward the latest reply instead.' } });
            return;
          }
        }

        if (generating) lastGeneratingAt = now;
        const text = turn.text || '';
        if (text !== lastText) {
          lastText = text;
          lastChangeAt = now;
          delayStartedAt = 0;
        }

        if (!generating) {
          const err = Adapter.detectError(turn.scopeStart);
          if (err) {
            if (err.retryable && config.autoRetryOnError && retries < config.maxErrorRetries) {
              const btn = Adapter.findRetryButton(turn.scopeStart);
              if (btn) {
                retries += 1;
                log('warn', `ChatGPT error "${err.message.slice(0, 80)}" — clicking Retry (${retries}/${config.maxErrorRetries})`);
                btn.click();
                lastGeneratingAt = now;
                delayStartedAt = 0;
                return;
              }
            }
            finish({ error: { code: err.code, fatal: !err.retryable, message: 'ChatGPT error: ' + err.message } });
            return;
          }
          if (config.autoContinue && text && continues < 10) {
            const cont = Adapter.findContinueButton();
            if (cont) {
              continues += 1;
              log('info', 'Clicking "Continue generating" for a long response');
              cont.click();
              lastGeneratingAt = now;
              delayStartedAt = 0;
              return;
            }
          }
        }

        const streaming = generating || Adapter.isStreamingWithin(turn.elements);
        if (streaming) note = '';
        progress(streaming, text.length, note);

        if (!text.trim()) {
          if (mode === 'collect' && !generating && now - startedAt > 5000) {
            finish({ error: { code: 'no_response', fatal: true,
              message: 'This conversation has no assistant response to forward yet. Send it an opening prompt first.' } });
          }
          return;
        }
        if (streaming) { lastGeneratingAt = now; return; }

        const quiet = Math.min(now - lastChangeAt, now - lastGeneratingAt);
        if (quiet < config.stabilizationMs) {
          if (note !== 'Waiting for stabilization') { note = 'Waiting for stabilization'; progress(false, text.length, note, true); }
          return;
        }
        if (!delayStartedAt) delayStartedAt = now;
        if (now - delayStartedAt < config.delayMs) return;
        finish({ message: { ids: turn.ids, text } });
      }

      evaluate();
    });
  }

  async function deliverWatchResult(op, result) {
    if (result.cancelled || op.cancelled) return;
    if (result.error) {
      await report(Object.assign({ type: 'CS_WATCH_ERROR', opId: op.opId }, result.error), 4);
      return;
    }
    const hash = await Hash.hashMessage(result.message.text);
    if (op.cancelled) return;
    await report({ type: 'CS_WATCH_RESULT', opId: op.opId, message: Object.assign({ hash }, result.message) }, 4);
  }

  async function runCollect(op, msg) {
    const ready = await Adapter.waitForConversationReady({ timeoutMs: 20000, isCancelled: () => op.cancelled });
    if (op.cancelled) return;
    if (!ready.ready) log('warn', 'Page did not settle within 20s; watching anyway');
    const result = await watchResponse(op, { mode: 'collect', config: msg.config });
    await deliverWatchResult(op, result);
  }

  async function runAwait(op, msg) {
    await Adapter.waitForConversationReady({ timeoutMs: 20000, isCancelled: () => op.cancelled });
    if (op.cancelled) return;
    const result = await watchResponse(op, { mode: 'await', nonce: msg.nonce, acceptManual: msg.acceptManual, config: msg.config });
    await deliverWatchResult(op, result);
  }

  // ---------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------

  async function sendError(op, code, message, attempted, fatal) {
    await report({ type: 'CS_SEND_ERROR', opId: op.opId, code, message, attempted, fatal: !!fatal }, 4);
  }

  async function waitFor(predicate, timeoutMs, intervalMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const v = predicate();
      if (v) return v;
      await sleep(intervalMs || 200);
    }
    return predicate();
  }

  async function runSend(op, msg) {
    const { nonce, text, attempted, config } = msg;
    const progress = progressReporter(op);
    const isCancelled = () => op.cancelled;

    progress(false, 0, 'Preparing to send', true);
    const ready = await Adapter.waitForConversationReady({ timeoutMs: 20000, isCancelled });
    if (op.cancelled) return;
    if (!ready.composer) {
      await sendError(op, 'no_composer', 'Message box not found (logged out, or ChatGPT layout changed?)', false, false);
      return;
    }

    // Idempotency: if this exact message (by nonce) is already in the conversation, never send it again.
    if (Adapter.findUserMessageContaining(nonce)) {
      await report({ type: 'CS_SEND_RESULT', opId: op.opId, status: 'already_present' }, 4);
      if (op.cancelled) return;
      await runAwait(op, { nonce, acceptManual: false, config });
      return;
    }
    // "Apply now": stop the reply in progress so the operator note + redo request can be sent right away.
    // (Runs only after the nonce check above, so a re-armed send never stops the redone reply itself.)
    if (msg.stopGeneration && Adapter.isGenerating()) {
      const stopButton = Adapter.findStopButton();
      if (stopButton) {
        log('info', 'Stopping the current reply for the operator note');
        stopButton.click();
        await waitFor(() => !Adapter.isGenerating(), 10000, 250);
        await sleep(800);
      } else {
        log('warn', 'No Stop button found; waiting for the current reply to finish');
      }
    }

    // Never type while the target is still producing a reply.
    while (Adapter.isGenerating()) {
      progress(true, 0, 'Waiting for the agent to finish before sending');
      await sleep(1000);
      if (op.cancelled) return;
    }

    if (attempted) {
      // A submission may already have happened (e.g. the page reloaded mid-send) and we cannot see it: fail closed.
      await sendError(op, 'send_unconfirmed',
        'A previous submission of this message could not be confirmed. Check the conversation; press RESUME to send it only if it is missing.',
        true, false);
      return;
    }

    const draft = Adapter.getComposerText();
    if (draft.trim()) log('warn', 'The message box contained unsent text; it is being replaced');

    const inserted = await Adapter.setComposerText(text);
    if (op.cancelled) { Adapter.clearComposer(); return; }
    if (!inserted.ok) {
      await sendError(op, 'insert_failed', 'Could not insert the message: ' + inserted.reason, false, false);
      return;
    }

    const button = await Adapter.waitForSendButton(6000, isCancelled);
    if (op.cancelled) { Adapter.clearComposer(); return; }
    if (!button) log('warn', 'No Send button found; the message will be submitted with the Enter key');

    // Commit handshake: the service worker records that a submission is about to happen.
    const commit = await report({ type: 'CS_SEND_COMMIT', opId: op.opId, nonce }, 2);
    if (!commit || !commit.proceed) {
      Adapter.clearComposer();
      return;
    }
    if (!Adapter.composerMatches(text) || Adapter.isGenerating()) {
      Adapter.clearComposer();
      await sendError(op, 'insert_changed', 'The message box changed before it could be submitted', false, false);
      return;
    }

    // From here on we are committed: do not abort even if cancelled, so the outcome is always known.
    let method = 'send button';
    const sendButton = Adapter.findSendButton() || button;
    if (sendButton) sendButton.click();
    else { method = 'Enter key'; Adapter.pressEnter(); }
    await sleep(1500);
    if (sendButton && !Adapter.findUserMessageContaining(nonce) && Adapter.composerMatches(text) && !Adapter.isGenerating()) {
      // The click did not submit (text still in the box, nothing sent) — try the Enter key once.
      method = 'Enter key';
      Adapter.pressEnter();
    }
    const confirmed = await waitFor(() => Adapter.findUserMessageContaining(nonce), config.sendConfirmMs, 250);
    if (!confirmed) {
      await sendError(op, 'send_unconfirmed',
        'The message was submitted but did not appear in the conversation. It will NOT be re-sent automatically.',
        true, false);
      return;
    }
    await report({ type: 'CS_SEND_RESULT', opId: op.opId, status: 'submitted', method }, 4);
    if (op.cancelled) return;
    await runAwait(op, { nonce, acceptManual: false, config });
  }

  // ---------------------------------------------------------------------------
  // Command handling
  // ---------------------------------------------------------------------------

  function onMessage(msg, sender, sendResponse) {
    if (dead || sender.id !== chrome.runtime.id || !msg || typeof msg.type !== 'string') return undefined;
    switch (msg.type) {
      case 'AB_PING':
        sendResponse({ ok: true, instanceId, opId: current && current.opId, snapshot: Adapter.snapshot() });
        return undefined;
      case 'AB_DIAGNOSE':
        sendResponse({ ok: true, diagnosis: Adapter.diagnose() });
        return undefined;
      case 'AB_COLLECT':
        startOp(msg.opId, (op) => runCollect(op, msg));
        sendResponse({ ok: true });
        return undefined;
      case 'AB_SEND':
        startOp(msg.opId, (op) => runSend(op, msg));
        sendResponse({ ok: true });
        return undefined;
      case 'AB_AWAIT':
        startOp(msg.opId, (op) => runAwait(op, msg));
        sendResponse({ ok: true });
        return undefined;
      case 'AB_CANCEL':
        opChain = opChain.then(cancelCurrent);
        sendResponse({ ok: true });
        return undefined;
      case 'AB_POKE':
        if (current && current.wake) current.wake();
        sendResponse({ ok: true, opId: current ? current.opId : null });
        return undefined;
      default:
        return undefined;
    }
  }

  chrome.runtime.onMessage.addListener(onMessage);
  window.__agentBridge = { isAlive, teardown, instanceId };

  // Tell the service worker this page (re)connected; it decides whether an operation must be re-armed.
  report({ type: 'CS_READY', url: location.href, conversationId: Adapter.conversationId(), reason: 'load', instanceId }, 2);

  // ChatGPT is a single-page app: report URL changes that do not reload the page.
  let lastUrl = location.href;
  const urlTimer = setInterval(() => {
    if (dead) { clearInterval(urlTimer); return; }
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      report({ type: 'CS_READY', url: location.href, conversationId: Adapter.conversationId(), reason: 'navigation', instanceId });
    }
  }, 1000);
})();
