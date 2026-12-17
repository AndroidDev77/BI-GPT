/*
 * storage.js — persistent bridge state and debug log (service worker only).
 * Everything lives in chrome.storage.local so that a suspended / restarted
 * service worker resumes from exactly the same state.
 * Classic script: exposes globalThis.AgentBridgeStorage.
 */
(function (root) {
  'use strict';

  const STATE_KEY = 'bridgeState';
  const LOG_KEY = 'bridgeLog';
  const UI_CONFIG_KEY = 'uiConfig';
  const MAX_LOG_ENTRIES = 600;

  const DEFAULT_PREAMBLE =
    'This is a message from the other agent. Respond directly to the content inside AGENT_MESSAGE. ' +
    'Do not address the human operator unless necessary.';

  const DEFAULT_NUDGE =
    'Your last reply did not come through to the other agent. Please write your reply to the other ' +
    "agent's last AGENT_MESSAGE again now, as plain text in this chat. It will be forwarded to the other agent.";

  const DEFAULT_CONFIG = Object.freeze({
    maxTurns: 20,               // number of messages the bridge forwards before stopping (0 = unlimited)
    delayMs: 1500,              // extra wait after a response is complete and stable
    stopPhrase: '<FINISHED>',
    stabilizationMs: 2000,      // response text + "generating" indicator must be quiet this long
    responseTimeoutMs: 180000,  // pause if no progress (no text growth, not generating) for this long
    nudgeAfterMs: 60000,        // send the nudge message after this long without progress (0 = never)
    maxNudges: 2,               // automatic nudges per turn before pausing
    nudgeText: DEFAULT_NUDGE,
    maxResponseMs: 1800000,     // hard cap for a single response (30 min)
    sendTimeoutMs: 90000,       // pause if a message cannot be delivered within this time
    sendConfirmMs: 20000,       // time allowed for the submitted message to appear in the conversation
    anchorWaitMs: 30000,        // time allowed to find the forwarded message after a reload
    startFrom: 'A',             // whose latest response is forwarded first
    autoRetryOnError: true,     // click ChatGPT's "Retry" button on a transient error
    maxErrorRetries: 1,
    autoContinue: true,         // click "Continue generating" for very long answers
    preamble: DEFAULT_PREAMBLE,
  });

  function defaultState() {
    return {
      version: 1,
      status: 'idle',           // idle | running | paused | stopped
      phase: null,              // collect | send | await | done
      stopReason: '',
      tabs: {
        A: { tabId: null, title: '', url: '', conversationId: null },
        B: { tabId: null, title: '', url: '', conversationId: null },
      },
      config: Object.assign({}, DEFAULT_CONFIG),
      turn: 0,
      currentSpeaker: null,     // agent whose response is being produced / collected
      pending: null,            // message currently being delivered
      op: null,                 // the single outstanding content-script operation
      lastMessageFromA: '',
      lastMessageFromB: '',
      lastMessageHashFromA: '',
      lastMessageHashFromB: '',
      forwardedHashes: [],      // persists across runs (cleared with "Clear history")
      seenAssistantIds: { A: [], B: [] },
      duplicateCount: 0,
      lastMessage: null,
      lastError: null,
      operatorNotes: { A: [], B: [] }, // queued notes, attached to each agent's next incoming message
      lastOperatorNote: null,
      nudges: 0,                // nudges sent for the current turn
      timestamps: { startedAt: null, updatedAt: null, stoppedAt: null },
    };
  }

  function clampInt(v, min, max, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function sanitizeConfig(input) {
    const c = Object.assign({}, DEFAULT_CONFIG, input || {});
    return {
      maxTurns: clampInt(c.maxTurns, 0, 1000000, DEFAULT_CONFIG.maxTurns),
      delayMs: clampInt(c.delayMs, 0, 600000, DEFAULT_CONFIG.delayMs),
      stopPhrase: String(c.stopPhrase == null ? '' : c.stopPhrase).slice(0, 200),
      stabilizationMs: clampInt(c.stabilizationMs, 300, 60000, DEFAULT_CONFIG.stabilizationMs),
      responseTimeoutMs: clampInt(c.responseTimeoutMs, 15000, 3600000, DEFAULT_CONFIG.responseTimeoutMs),
      nudgeAfterMs: Number(c.nudgeAfterMs) === 0 ? 0 : clampInt(c.nudgeAfterMs, 20000, 3600000, DEFAULT_CONFIG.nudgeAfterMs),
      maxNudges: clampInt(c.maxNudges, 0, 10, DEFAULT_CONFIG.maxNudges),
      nudgeText: (String(c.nudgeText == null ? '' : c.nudgeText).trim() || DEFAULT_NUDGE).slice(0, 4000),
      maxResponseMs: clampInt(c.maxResponseMs, 60000, 7200000, DEFAULT_CONFIG.maxResponseMs),
      sendTimeoutMs: clampInt(c.sendTimeoutMs, 15000, 3600000, DEFAULT_CONFIG.sendTimeoutMs),
      sendConfirmMs: clampInt(c.sendConfirmMs, 3000, 120000, DEFAULT_CONFIG.sendConfirmMs),
      anchorWaitMs: clampInt(c.anchorWaitMs, 5000, 300000, DEFAULT_CONFIG.anchorWaitMs),
      startFrom: c.startFrom === 'B' ? 'B' : 'A',
      autoRetryOnError: !!c.autoRetryOnError,
      maxErrorRetries: clampInt(c.maxErrorRetries, 0, 5, DEFAULT_CONFIG.maxErrorRetries),
      autoContinue: !!c.autoContinue,
      preamble: String(c.preamble == null ? DEFAULT_PREAMBLE : c.preamble).slice(0, 4000),
    };
  }

  /** Merge a stored (possibly older) state object with the current defaults. */
  function migrate(stored) {
    const d = defaultState();
    if (!stored || typeof stored !== 'object') return d;
    const s = Object.assign(d, stored);
    s.config = sanitizeConfig(stored.config);
    s.tabs = {
      A: Object.assign(defaultState().tabs.A, (stored.tabs && stored.tabs.A) || {}),
      B: Object.assign(defaultState().tabs.B, (stored.tabs && stored.tabs.B) || {}),
    };
    const seen = stored.seenAssistantIds || {};
    s.seenAssistantIds = { A: Array.isArray(seen.A) ? seen.A : [], B: Array.isArray(seen.B) ? seen.B : [] };
    s.forwardedHashes = Array.isArray(stored.forwardedHashes) ? stored.forwardedHashes : [];
    const notes = stored.operatorNotes || {};
    s.operatorNotes = { A: Array.isArray(notes.A) ? notes.A : [], B: Array.isArray(notes.B) ? notes.B : [] };
    s.timestamps = Object.assign(defaultState().timestamps, stored.timestamps || {});
    return s;
  }

  async function loadState() {
    const r = await chrome.storage.local.get(STATE_KEY);
    return migrate(r[STATE_KEY]);
  }

  async function saveState(state) {
    state.timestamps.updatedAt = Date.now();
    await chrome.storage.local.set({ [STATE_KEY]: state });
  }

  /** Defensive scrubbing: the bridge never reads credentials, but never log anything token-like either. */
  function redact(text) {
    return String(text == null ? '' : text)
      .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, '[redacted]')
      .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[redacted-jwt]')
      .replace(/((?:session|token|cookie|auth)[\w-]*\s*[=:]\s*)[^\s;,]{8,}/gi, '$1[redacted]')
      .slice(0, 1000);
  }

  let logChain = Promise.resolve();

  /** Append log entries ({level, msg}); serialised so concurrent writers never lose lines. */
  function appendLogs(entries) {
    if (!entries || !entries.length) return logChain;
    const stamped = entries.map((e) => ({ t: e.t || Date.now(), level: e.level || 'info', msg: redact(e.msg) }));
    logChain = logChain
      .then(async () => {
        const r = await chrome.storage.local.get(LOG_KEY);
        const arr = Array.isArray(r[LOG_KEY]) ? r[LOG_KEY] : [];
        arr.push(...stamped);
        if (arr.length > MAX_LOG_ENTRIES) arr.splice(0, arr.length - MAX_LOG_ENTRIES);
        await chrome.storage.local.set({ [LOG_KEY]: arr });
      })
      .catch((err) => console.warn('[AgentBridge] log write failed', err));
    for (const e of stamped) console.log(`[AgentBridge] ${e.level.toUpperCase()} ${e.msg}`);
    return logChain;
  }

  function clearLog() {
    logChain = logChain.then(() => chrome.storage.local.set({ [LOG_KEY]: [] })).catch(() => {});
    return logChain;
  }

  root.AgentBridgeStorage = Object.freeze({
    STATE_KEY, LOG_KEY, UI_CONFIG_KEY, DEFAULT_CONFIG, DEFAULT_PREAMBLE,
    defaultState, sanitizeConfig, loadState, saveState, appendLogs, clearLog, redact,
  });
})(globalThis);
