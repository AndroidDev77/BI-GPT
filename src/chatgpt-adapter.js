/*
 * chatgpt-adapter.js — ALL ChatGPT-specific DOM knowledge lives here.
 *
 * If ChatGPT changes its markup, update SELECTORS / PATTERNS below. Every
 * lookup goes through an ordered list of fallbacks, preferring stable
 * attributes (data-testid, data-message-author-role, aria-label, roles,
 * element types) over CSS class names.
 *
 * Classic content script: exposes globalThis.AgentBridgeAdapter.
 */
(function (root) {
  'use strict';

  const SELECTORS = {
    // The message box. Current ChatGPT uses a ProseMirror contenteditable with id prompt-textarea.
    composer: [
      '[data-composer-input] [contenteditable="true"]',
      '[data-composer-input] textarea:not([disabled]):not([readonly])',
      'textarea[aria-label="Ask ChatGPT"]',
      '#prompt-textarea[contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      'textarea#prompt-textarea',
      'textarea[name="prompt-textarea"]',
      'form textarea:not([aria-hidden="true"])',
      'main [contenteditable="true"]',
    ],
    // Containers around the composer (used to scope send/stop button lookups).
    composerScope: [
      '[data-composer-body]', '[data-thread-composer-backdrop]', 'form',
      '[data-testid*="composer"]', '[data-composer-layout]',
    ],
    sendButton: [
      '[data-composer-trailing-controls] button[aria-label="Send"]',
      'button[data-testid="send-button"]',
      'button#composer-submit-button',
      'button[aria-label="Send prompt"]',
      'button[aria-label="Send message"]',
      'button[aria-label="Send"]',
      'button[aria-label*="Send" i]',
      'button[type="submit"]',
    ],
    // "Stop generating" / "Stop streaming" control — present while a reply is being produced.
    stopButton: [
      'button[data-testid="stop-button"]',
      '[data-composer-trailing-controls] button[aria-label*="Stop" i]',
      'button[aria-label*="Stop streaming" i]',
      'button[aria-label*="Stop generating" i]',
      'button[aria-label="Stop" i]',
    ],
    // Per-turn state attribute in the current UI ("complete" when finished).
    turnState: 'data-talvt-turn-state',
    turnStateGenerating: /stream|progress|pending|generat|running|think|search|tool|queued|start/i,
    turnStateComplete: /^(complete|completed|done|finished|idle)$/i,
    turnStateError: /error|fail|abort|cancel|interrupt/i,
    // Elements that only exist while text is streaming.
    streaming: ['.result-streaming', '[data-is-streaming="true"]', '[data-streaming="true"]', '.streaming-animation'],
    // Per-message "busy" markers checked only inside the response being watched.
    messageBusy: ['[aria-busy="true"]', '[data-writing="true"]'],
    // Known ways ChatGPT has marked a message's author. Tried in order; if none
    // match, discoverMessageAttribute() scans the thread for an attribute whose
    // value is exactly "user" / "assistant".
    // Message strategies, tried in order; the first that finds messages wins.
    // Each: user / assistant selectors for the message element.
    messageStrategies: [
      { name: 'transcript-key',            // current UI (2026)
        user: '[data-transcript-key^="user-message"]',
        assistant: '[data-transcript-key^="assistant-message"]',
        answerOnly: '[data-turn-response="answer"], [data-final-response]' },
      { name: 'author-role',               // classic UI
        user: '[data-message-author-role="user"]',
        assistant: '[data-message-author-role="assistant"]' },
      { name: 'data-turn',
        user: '[data-turn="user"]',
        assistant: '[data-turn="assistant"]' },
      { name: 'conversation-role-heading', // the sr-only "You said:/ChatGPT said:" headings; use their parent
        user: '[data-conversation-role="user"]',
        assistant: '[data-conversation-role="assistant"]',
        useParent: true },
    ],
    userText: ['[data-user-message-bubble] .whitespace-pre-wrap', '[data-user-message-bubble]', '.whitespace-pre-wrap'],
    messageIdHolders: ['data-message-id', 'data-chatgpt-selection-message-id', 'data-response-body', 'data-accepted-prompt-id'],
    messageRoleAttributes: ['data-message-author-role', 'data-turn', 'data-author-role', 'data-message-role', 'data-role'],
    messageIdAttributes: ['data-message-id', 'data-turn-id', 'data-item-id', 'id'],
    threadRoot: ['[data-app-action-timeline-scroll]', '[data-mcp-app-scroll-host]', 'main'],
    pageLoading: ['[data-thread-opening-pending]'],
    turnContainer: ['article[data-testid^="conversation-turn"]', '[data-testid^="conversation-turn"]', 'article'],
    assistantContent: ['[data-markdown-text-style="assistant-message"]', '.markdown', '.prose', '[data-message-content]'],
    errorContainers: [
      '[role="alert"]',
      '.text-token-text-error',
      '[class*="text-red"]',
      '[class*="border-red"]',
      '[data-testid*="error"]',
      '[data-testid*="toast"]',
    ],
    attachmentRemove: [
      'button[aria-label*="Remove file" i]',
      'button[aria-label*="Remove attachment" i]',
      'button[data-testid*="remove-file" i]',
      'button[aria-label="Remove image" i]',
    ],
    // Skipped while converting an assistant message to text.
    textSkip: 'button, svg, style, script, noscript, textarea, input, h4.sr-only, .sr-only, [aria-hidden="true"], ' +
      '[data-testid*="copy" i], [data-markdown-copy="exclude"], [data-conversation-role]',
    // Content inside these is message text, never an error banner.
    messageContent: '.markdown, .prose, [data-markdown-text-style], [data-user-message-bubble], [data-message-author-role="user"]',
  };

  const PATTERNS = {
    retryButton: /^(retry|try again|regenerate)\b/i,
    continueButton: /continue generating/i,
    errors: [
      { code: 'rate_limited', retryable: false,
        re: /(you(?:'|’)ve (?:hit|reached)|usage (?:cap|limit)|too many requests|rate limit|limit for gpt|message limit)/i },
      { code: 'auth', retryable: false,
        re: /(log ?in again|session (?:has )?expired|sign in to continue|unauthori[sz]ed|please log in)/i },
      { code: 'conversation_not_found', retryable: false,
        re: /(conversation not found|unable to load conversation|conversation (?:was )?deleted)/i },
      { code: 'chatgpt_error', retryable: true,
        re: /(something went wrong|error (?:while )?generating|network error|error in (?:the )?message stream|an error occurred|request timed out|failed to fetch|connection (?:was )?(?:lost|interrupted)|seems to have gone wrong)/i },
    ],
  };

  // ---------------------------------------------------------------------------
  // Generic helpers
  // ---------------------------------------------------------------------------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('[hidden], [aria-hidden="true"]')) return false;
    if (el.offsetWidth > 0 || el.offsetHeight > 0) return true;
    return el.getClientRects().length > 0;
  }

  function isEnabled(el) {
    return !!el && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  }

  function firstVisible(selectors, scope) {
    const r = scope || document;
    for (const sel of selectors) {
      let list;
      try { list = r.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of list) if (isVisible(el)) return el;
    }
    return null;
  }

  function anyVisible(selectors, scope) {
    return !!firstVisible(selectors, scope);
  }

  function follows(reference, el) {
    if (!reference) return true;
    return !!(reference.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  function buttonLabel(btn) {
    return ((btn.getAttribute('aria-label') || '') + ' ' + (btn.textContent || '')).trim();
  }

  // ---------------------------------------------------------------------------
  // Composer / sending
  // ---------------------------------------------------------------------------

  function findComposer() {
    for (const sel of SELECTORS.composer) {
      let list;
      try { list = document.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of list) {
        if (!isVisible(el)) continue;
        if (el.tagName === 'TEXTAREA' && (el.disabled || el.readOnly)) continue;
        if (el.isContentEditable === false && el.tagName !== 'TEXTAREA') continue;
        return el;
      }
    }
    return null;
  }

  function composerScope(composer) {
    const c = composer || findComposer();
    if (!c) return null;
    for (const sel of SELECTORS.composerScope) {
      const s = c.closest(sel);
      if (s) return s;
    }
    return null;
  }

  function getComposerText(el) {
    const c = el || findComposer();
    if (!c) return '';
    return c.tagName === 'TEXTAREA' ? c.value : (c.innerText || c.textContent || '');
  }

  /**
   * Whitespace- and markdown-insensitive comparison: the composer is markdown-aware
   * and may render **bold** as bold text, but every other character must match.
   */
  function looseCompact(text) {
    return root.AgentBridgeHash.compact(text).replace(/[*_`~#>]/g, '');
  }

  function composerMatches(text) {
    return looseCompact(getComposerText()) === looseCompact(text);
  }

  function setNativeValue(el, value) {
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value') ||
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    desc.set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function selectAllIn(el) {
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function clearComposer() {
    const el = findComposer();
    if (!el) return;
    if (el.tagName === 'TEXTAREA') { setNativeValue(el, ''); return; }
    try {
      selectAllIn(el);
      document.execCommand('delete', false);
    } catch (_) { /* fall through */ }
    if (getComposerText(el).trim()) {
      el.replaceChildren(document.createElement('p'));
      el.firstChild.appendChild(document.createElement('br'));
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    }
  }

  function insertViaExecCommand(el, text) {
    selectAllIn(el);
    document.execCommand('insertText', false, text);
  }

  function insertViaDom(el, text) {
    const paragraphs = String(text).split('\n').map((line) => {
      const p = document.createElement('p');
      if (line) p.textContent = line;
      else p.appendChild(document.createElement('br'));
      return p;
    });
    el.focus();
    el.replaceChildren(...paragraphs);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  }

  function countAttachments() {
    const scope = composerScope() || document;
    let n = 0;
    for (const sel of SELECTORS.attachmentRemove) {
      try { n += scope.querySelectorAll(sel).length; } catch (_) { /* ignore */ }
    }
    return n;
  }

  function removeAttachments() {
    const scope = composerScope() || document;
    for (const sel of SELECTORS.attachmentRemove) {
      let list;
      try { list = scope.querySelectorAll(sel); } catch (_) { continue; }
      list.forEach((b) => b.click());
    }
  }

  function insertViaPaste(el, text) {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    selectAllIn(el);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }

  /**
   * Put the complete message into the composer and verify it is there verbatim
   * (ignoring whitespace). Tries several input strategies in order.
   */
  async function setComposerText(text) {
    let el = findComposer();
    if (!el) return { ok: false, reason: 'message box not found' };

    if (el.tagName === 'TEXTAREA') {
      el.focus();
      setNativeValue(el, text);
      await sleep(100);
      return composerMatches(text) ? { ok: true, method: 'textarea' } : { ok: false, reason: 'textarea value rejected' };
    }

    const strategies = [
      ['insertText', insertViaExecCommand],
      ['domWrite', insertViaDom],
      ['paste', insertViaPaste],
    ];
    for (const [name, fn] of strategies) {
      el = findComposer();
      if (!el) return { ok: false, reason: 'message box disappeared' };
      clearComposer();
      await sleep(60);
      const attachmentsBefore = countAttachments();
      try { fn(el, text); } catch (_) { /* try next */ }
      await sleep(250);
      if (countAttachments() > attachmentsBefore) {
        // ChatGPT turned a long paste into a file attachment; undo it and try the next strategy.
        removeAttachments();
        await sleep(200);
        continue;
      }
      if (composerMatches(text)) return { ok: true, method: name };
    }
    clearComposer();
    return { ok: false, reason: 'could not verify the message text in the message box' };
  }

  function findSendButton() {
    const scope = composerScope();
    const scopes = scope ? [scope, document] : [document];
    for (const s of scopes) {
      for (const sel of SELECTORS.sendButton) {
        let list;
        try { list = s.querySelectorAll(sel); } catch (_) { continue; }
        for (const b of list) {
          if (!isVisible(b)) continue;
          const lbl = buttonLabel(b);
          if (/stop|voice|dictat|attach|upload|search/i.test(lbl) && !/send/i.test(lbl)) continue;
          if (sel === 'button[type="submit"]' && !scope) continue; // too generic outside the composer form
          if (sel === 'button[type="submit"]' && !scope.contains(b)) continue;
          return b;
        }
      }
    }
    return null;
  }

  async function waitForSendButton(timeoutMs, isCancelled) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (isCancelled && isCancelled()) return null;
      const b = findSendButton();
      if (b && isEnabled(b)) return b;
      await sleep(100);
    }
    return null;
  }

  function pressEnter() {
    const el = findComposer();
    if (!el) return false;
    el.focus();
    const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    return true;
  }

  // ---------------------------------------------------------------------------
  // Generation state
  // ---------------------------------------------------------------------------

  function findStopButton() {
    const scope = composerScope();
    if (scope) {
      const b = firstVisible(SELECTORS.stopButton, scope);
      if (b) return b;
    }
    return firstVisible(SELECTORS.stopButton.slice(0, 1)); // only the most specific selector page-wide
  }

  /** State of the most recent conversation turn, if the page exposes one. */
  function latestTurnState() {
    const all = document.querySelectorAll(`[${SELECTORS.turnState}]`);
    if (!all.length) return null;
    return all[all.length - 1].getAttribute(SELECTORS.turnState) || '';
  }

  function turnStateGenerating(st) {
    if (st == null || SELECTORS.turnStateComplete.test(st) || SELECTORS.turnStateError.test(st)) return false;
    if (st === '') return false;
    return true; // any other, unknown state counts as "still working" (fail closed)
  }

  function isGenerating() {
    if (findStopButton()) return true;
    if (turnStateGenerating(latestTurnState())) return true;
    for (const sel of SELECTORS.streaming) {
      try { if (document.querySelector(sel)) return true; } catch (_) { /* ignore */ }
    }
    return false;
  }

  function isStreamingWithin(elements) {
    for (const el of elements || []) {
      for (const sel of SELECTORS.streaming.concat(SELECTORS.messageBusy)) {
        try {
          if (el.matches(sel) || el.querySelector(sel)) return true;
        } catch (_) { /* ignore */ }
      }
    }
    return false;
  }

  function findContinueButton() {
    for (const b of document.querySelectorAll('button')) {
      if (isVisible(b) && isEnabled(b) && PATTERNS.continueButton.test(buttonLabel(b))) return b;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  let cachedRoleAttribute = null;

  function threadRoot() {
    for (const sel of SELECTORS.threadRoot) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return document.body;
  }

  /** Find a data-* attribute whose value is "user" or "assistant" on conversation elements. */
  function discoverMessageAttribute() {
    const rootEl = threadRoot();
    const counts = {};
    const all = rootEl.getElementsByTagName('*');
    const limit = Math.min(all.length, 20000);
    for (let i = 0; i < limit; i++) {
      const attrs = all[i].attributes;
      for (let j = 0; j < attrs.length; j++) {
        const a = attrs[j];
        if (!a.name.startsWith('data-')) continue;
        const v = a.value.toLowerCase();
        if (v === 'user' || v === 'assistant') {
          counts[a.name] = counts[a.name] || { user: 0, assistant: 0 };
          counts[a.name][v] += 1;
        }
      }
    }
    let best = null;
    for (const [name, c] of Object.entries(counts)) {
      if (!c.assistant) continue;
      const score = c.user + c.assistant;
      if (!best || score > best.score) best = { name, score };
    }
    return best ? best.name : null;
  }

  function roleAttribute() {
    if (cachedRoleAttribute && document.querySelector(`[${cachedRoleAttribute}]`)) return cachedRoleAttribute;
    for (const name of SELECTORS.messageRoleAttributes) {
      const sel = `[${name}="assistant"], [${name}="user"]`;
      if (document.querySelector(sel)) { cachedRoleAttribute = name; return name; }
    }
    if (cachedRoleAttribute === '') return null;
    const found = discoverMessageAttribute();
    cachedRoleAttribute = found && found !== 'data-conversation-role' ? found : '';
    return cachedRoleAttribute || null;
  }

  function attrOf(el, name) {
    if (el.hasAttribute(name)) return el.getAttribute(name);
    const inner = el.querySelector(`[${name}]`);
    return inner ? inner.getAttribute(name) : null;
  }

  function messageId(el, role, i) {
    for (const name of SELECTORS.messageIdHolders) {
      const v = attrOf(el, name);
      if (v) return role + ':' + v.split(/\s+/)[0];
    }
    const turn = el.closest('[data-turn-key]');
    const tk = el.getAttribute('data-transcript-key');
    if (turn && tk) return role + ':' + turn.getAttribute('data-turn-key') + ':' + tk;
    for (const name of SELECTORS.messageIdAttributes) {
      const v = el.getAttribute(name);
      if (v) return role + ':' + v;
    }
    return 'idx-' + i;
  }

  function innermost(list) {
    return list.filter((el) => !list.some((o) => o !== el && el.contains(o)));
  }

  let lastStrategy = '';

  function messagesByStrategy(st) {
    const tag = (role) => (el) => ({ el: st.useParent ? el.parentElement : el, role });
    let users = [];
    let assistants = [];
    try {
      users = innermost(Array.from(document.querySelectorAll(st.user))).map(tag('user'));
      assistants = innermost(Array.from(document.querySelectorAll(st.assistant))).map(tag('assistant'));
    } catch (_) { return []; }
    if (st.answerOnly && assistants.length) {
      // Prefer final-answer items over "thinking"/tool items when the page marks them.
      assistants = assistants.filter((m) => {
        const turn = m.el.closest('[data-turn-key]') || m.el.parentElement;
        const turnHasAnswer = turn && turn.querySelector(st.answerOnly);
        return !turnHasAnswer || m.el.matches(st.answerOnly) || m.el.querySelector(st.answerOnly);
      });
    }
    const all = users.concat(assistants).filter((m) => m.el);
    all.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    return all;
  }

  /** All conversation messages in document order: [{el, role, id}]. */
  function getMessages() {
    let msgs = [];
    for (const st of SELECTORS.messageStrategies) {
      msgs = messagesByStrategy(st);
      if (msgs.length) { lastStrategy = st.name; break; }
    }
    if (!msgs.length) {
      const attr = roleAttribute();
      if (attr) {
        lastStrategy = 'discovered:' + attr;
        msgs = innermost(Array.from(document.querySelectorAll(`[${attr}="assistant"], [${attr}="user"]`)))
          .map((el) => ({ el, role: el.getAttribute(attr).toLowerCase() }));
      }
    }
    if (!msgs.length) {
      // Last resort: conversation turn containers; infer role from rendered markdown.
      for (const sel of SELECTORS.turnContainer) {
        const turns = Array.from(document.querySelectorAll(sel));
        if (!turns.length) continue;
        lastStrategy = 'turn-container';
        msgs = turns.map((el) => ({ el, role: firstMatch(el, SELECTORS.assistantContent) ? 'assistant' : 'user' }));
        break;
      }
    }
    return msgs.map((m, i) => ({ el: m.el, role: m.role, id: messageId(m.el, m.role, i) }));
  }

  function firstMatch(scope, selectors) {
    for (const sel of selectors) {
      try {
        const el = scope.querySelector(sel);
        if (el) return el;
      } catch (_) { /* ignore */ }
    }
    return null;
  }

  function userText(el) {
    return el.textContent || '';
  }

  function userDisplayText(el) {
    const t = firstMatch(el, SELECTORS.userText);
    return ((t || el).textContent || '').trim();
  }

  function findUserMessageContaining(needle) {
    const msgs = getMessages();
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user' && userText(msgs[i].el).includes(needle)) return msgs[i].el;
    }
    return null;
  }

  function assistantText(el) {
    let roots = [];
    for (const sel of SELECTORS.assistantContent) {
      try { roots = Array.from(el.querySelectorAll(sel)); } catch (_) { roots = []; }
      if (roots.length) break;
    }
    roots = roots.filter((r) => !roots.some((o) => o !== r && o.contains(r)));
    if (!roots.length) roots = [el];
    return roots.map(serialize).filter(Boolean).join('\n\n').trim();
  }

  function collectTurn(assistants, scopeStart, extra) {
    const texts = assistants.map((m) => assistantText(m.el)).filter(Boolean);
    return Object.assign({
      elements: assistants.map((m) => m.el),
      ids: assistants.map((m) => m.id),
      text: texts.join('\n\n'),
      scopeStart,
    }, extra || {});
  }

  /** The assistant reply that follows the most recent user message (used at START). */
  function getLatestAssistantTurn() {
    const msgs = getMessages();
    let lastUser = -1;
    msgs.forEach((m, i) => { if (m.role === 'user') lastUser = i; });
    const after = msgs.slice(lastUser + 1).filter((m) => m.role === 'assistant');
    return collectTurn(after, lastUser >= 0 ? msgs[lastUser].el : null, { anchorFound: true });
  }

  /**
   * The assistant reply to the user message that contains `nonce` (the
   * forwarded message). With acceptManual, the reply after the latest user
   * message that follows it is used instead.
   */
  function getResponseAfterAnchor(nonce, opts) {
    const acceptManual = !!(opts && opts.acceptManual);
    const msgs = getMessages();
    let anchor = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user' && userText(msgs[i].el).includes(nonce)) { anchor = i; break; }
    }
    if (anchor < 0) return { anchorFound: false, elements: [], ids: [], text: '', scopeStart: null };
    let start = anchor;
    let end = msgs.length;
    let foreign = false;
    for (let i = anchor + 1; i < msgs.length; i++) {
      if (msgs[i].role === 'user') {
        foreign = true;
        if (acceptManual) start = i;
        else { end = i; break; }
      }
    }
    const assistants = msgs.slice(start + 1, end).filter((m) => m.role === 'assistant');
    return collectTurn(assistants, msgs[start].el, {
      anchorFound: true,
      foreignUserMessage: foreign && !acceptManual,
    });
  }

  // ---------------------------------------------------------------------------
  // Errors
  // ---------------------------------------------------------------------------

  function classifyError(text) {
    for (const p of PATTERNS.errors) if (p.re.test(text)) return p;
    return null;
  }

  /** Detect a ChatGPT error shown after `scopeStart` (outside of message markdown). */
  function detectError(scopeStart) {
    const st = latestTurnState();
    if (st && SELECTORS.turnStateError.test(st)) {
      return { code: 'chatgpt_error', retryable: true, message: `ChatGPT reported the turn as "${st}"` };
    }
    let candidates;
    try { candidates = document.querySelectorAll(SELECTORS.errorContainers.join(',')); } catch (_) { return null; }
    const composer = composerScope();
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (el.closest(SELECTORS.messageContent)) continue;
      if (composer && composer.contains(el)) continue;
      if (!follows(scopeStart, el)) continue;
      const t = (el.innerText || el.textContent || '').trim();
      if (!t || t.length > 600) continue;
      const p = classifyError(t);
      if (p) return { code: p.code, retryable: p.retryable, message: t.replace(/\s+/g, ' ').slice(0, 300) };
    }
    return null;
  }

  function findRetryButton(scopeStart) {
    const composer = composerScope();
    const buttons = Array.from(document.querySelectorAll('button')).filter((b) =>
      isVisible(b) && isEnabled(b) && follows(scopeStart, b) && !(composer && composer.contains(b)) &&
      PATTERNS.retryButton.test(buttonLabel(b)));
    return buttons.length ? buttons[buttons.length - 1] : null;
  }

  // ---------------------------------------------------------------------------
  // Assistant message -> plain text / markdown
  // ---------------------------------------------------------------------------

  function serialize(rootEl) {
    const out = [];
    const push = (s) => out.push(s);

    function codeLanguage(pre, code) {
      const cls = ((code && code.className) || '') + ' ' + (pre.className || '');
      const m = /language-([\w+#.-]+)/.exec(cls);
      return m ? m[1] : '';
    }

    function walk(node, ctx) {
      if (node.nodeType === Node.TEXT_NODE) {
        const t = ctx.pre ? node.nodeValue : node.nodeValue.replace(/\s+/g, ' ');
        if (t) push(t);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      const tag = el.tagName;

      // KaTeX: use the TeX source rather than the visual rendering.
      if (el.classList && el.classList.contains('katex')) {
        const ann = el.querySelector('annotation[encoding="application/x-tex"]');
        if (ann) {
          const display = !!el.closest('.katex-display');
          push(display ? `\n$$${ann.textContent}$$\n` : `$${ann.textContent}$`);
          return;
        }
      }
      if (el.matches(SELECTORS.textSkip)) return;

      switch (tag) {
        case 'BR': push('\n'); return;
        case 'HR': push('\n\n---\n\n'); return;
        case 'IMG': if (el.alt) push(`[image: ${el.alt}]`); return;
        case 'PRE': {
          const code = el.querySelector('code');
          const lang = codeLanguage(el, code);
          const body = (code ? code.textContent : el.innerText || el.textContent || '').replace(/\n+$/, '');
          push(`\n\n\`\`\`${lang}\n${body}\n\`\`\`\n\n`);
          return;
        }
        case 'CODE':
          if (!ctx.pre) { push('`' + el.textContent + '`'); return; }
          break;
        case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
          push('\n\n' + '#'.repeat(Number(tag[1])) + ' ');
          children(el, ctx);
          push('\n\n');
          return;
        case 'STRONG': case 'B':
          push('**'); children(el, ctx); push('**'); return;
        case 'EM': case 'I':
          push('*'); children(el, ctx); push('*'); return;
        case 'UL': case 'OL': {
          const ordered = tag === 'OL';
          let n = Number(el.getAttribute('start')) || 1;
          push('\n');
          for (const li of el.children) {
            if (li.tagName !== 'LI') continue;
            push('\n' + '  '.repeat(ctx.depth) + (ordered ? `${n++}. ` : '- '));
            children(li, Object.assign({}, ctx, { depth: ctx.depth + 1 }));
          }
          push('\n\n');
          return;
        }
        case 'BLOCKQUOTE': {
          const inner = serialize(el).split('\n').map((l) => '> ' + l).join('\n');
          push('\n\n' + inner + '\n\n');
          return;
        }
        case 'TABLE': {
          const rows = Array.from(el.querySelectorAll('tr'));
          push('\n\n');
          rows.forEach((tr, i) => {
            const cells = Array.from(tr.children).map((c) => serialize(c).replace(/\n+/g, ' ').replace(/\|/g, '\\|'));
            push('| ' + cells.join(' | ') + ' |\n');
            if (i === 0) push('|' + cells.map(() => ' --- |').join('') + '\n');
          });
          push('\n');
          return;
        }
        case 'A': {
          const href = el.getAttribute('href') || '';
          const before = out.length;
          children(el, ctx);
          const txt = out.slice(before).join('');
          if (/^https?:/i.test(href) && txt.trim() && txt.trim() !== href) push(` (${href})`);
          return;
        }
        case 'P': case 'DIV': case 'SECTION': case 'ARTICLE': case 'HEADER': case 'FOOTER': case 'FIGURE':
        case 'DETAILS': case 'SUMMARY': case 'DL': case 'DT': case 'DD':
          push('\n\n'); children(el, ctx); push('\n\n'); return;
        default:
          break;
      }
      children(el, ctx);
    }

    function children(el, ctx) {
      const c = el.tagName === 'PRE' ? Object.assign({}, ctx, { pre: true }) : ctx;
      for (const ch of el.childNodes) walk(ch, c);
    }

    walk(rootEl, { pre: false, depth: 0 });
    return out.join('')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+(?=[^\s-\d])/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // ---------------------------------------------------------------------------
  // Page readiness / identity
  // ---------------------------------------------------------------------------

  function conversationId() {
    const m = /\/c\/([0-9A-Za-z-]+)/.exec(location.pathname);
    return m ? m[1] : null;
  }

  /** Wait until the composer exists and the conversation DOM has stopped changing. */
  function waitForConversationReady(opts) {
    const timeoutMs = (opts && opts.timeoutMs) || 20000;
    const quietMs = (opts && opts.quietMs) || 1000;
    const isCancelled = (opts && opts.isCancelled) || (() => false);
    return new Promise((resolve) => {
      const start = Date.now();
      let lastMutation = Date.now();
      const obs = new MutationObserver(() => { lastMutation = Date.now(); });
      obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      const timer = setInterval(() => {
        const now = Date.now();
        const composer = findComposer();
        const needsMessages = !!conversationId();
        const hasMessages = getMessages().length > 0;
        const loading = SELECTORS.pageLoading.some((sel) => document.querySelector(sel));
        const ready = composer && !loading && document.readyState === 'complete' &&
          (!needsMessages || hasMessages || now - start > 8000) &&
          (now - lastMutation >= quietMs || now - start > 3000 || isGenerating());
        if (ready || isCancelled() || now - start > timeoutMs) {
          clearInterval(timer);
          obs.disconnect();
          resolve({ ready: !!ready, composer: !!composer, messages: getMessages().length });
        }
      }, 200);
    });
  }

  /** Report which selectors match; shown in the popup log by the "Diagnose" button. */
  function diagnose() {
    const composer = findComposer();
    const scope = composerScope(composer);
    const send = findSendButton();
    const msgs = getMessages();
    const latest = getLatestAssistantTurn();
    const describe = (el) => {
      if (!el) return 'NOT FOUND';
      const attrs = ['id', 'data-testid', 'aria-label', 'contenteditable'].map((a) =>
        el.getAttribute(a) != null ? `${a}="${el.getAttribute(a)}"` : '').filter(Boolean).join(' ');
      return `<${el.tagName.toLowerCase()} ${attrs}>`;
    };
    return {
      url: location.pathname,
      composer: describe(composer),
      composerScope: describe(scope),
      sendButton: describe(send) + (send ? (isEnabled(send) ? ' (enabled)' : ' (disabled)') : ''),
      stopButton: describe(findStopButton()),
      generating: isGenerating(),
      messageStrategy: (msgs.length ? lastStrategy : 'NOT FOUND'),
      turnState: latestTurnState() == null ? '(not exposed)' : latestTurnState(),
      messages: `${msgs.length} total, ${msgs.filter((m) => m.role === 'user').length} user, ` +
        `${msgs.filter((m) => m.role === 'assistant').length} assistant`,
      latestUser: (() => { const u = msgs.filter((m) => m.role === 'user').pop(); return u ? userDisplayText(u.el).slice(0, 80) : '(none)'; })(),
      latestAssistant: latest.text ? latest.text.replace(/\s+/g, ' ').slice(0, 120) : '(none)',
      error: (detectError(null) || {}).message || 'none',
    };
  }

  function snapshot() {
    const msgs = getMessages();
    return {
      url: location.href,
      title: document.title,
      conversationId: conversationId(),
      hasComposer: !!findComposer(),
      generating: isGenerating(),
      messageCount: msgs.length,
      userCount: msgs.filter((m) => m.role === 'user').length,
      assistantCount: msgs.filter((m) => m.role === 'assistant').length,
    };
  }

  root.AgentBridgeAdapter = Object.freeze({
    SELECTORS, PATTERNS,
    findComposer, getComposerText, composerMatches, clearComposer, setComposerText,
    findSendButton, waitForSendButton, pressEnter,
    findStopButton, isGenerating, isStreamingWithin, findContinueButton,
    getMessages, findUserMessageContaining, getLatestAssistantTurn, getResponseAfterAnchor, assistantText,
    detectError, findRetryButton, serialize,
    conversationId, waitForConversationReady, snapshot, diagnose,
  });
})(globalThis);
