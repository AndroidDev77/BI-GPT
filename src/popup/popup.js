/*
 * popup.js — UI only. Reads the authoritative state from chrome.storage.local
 * (written by the service worker) and sends UI_* commands to the service worker.
 */
'use strict';

const STATE_KEY = 'bridgeState';
const LOG_KEY = 'bridgeLog';
const UI_CONFIG_KEY = 'uiConfig';
const CHATGPT_URLS = ['https://chatgpt.com/*', 'https://chat.openai.com/*'];

const DEFAULT_UI = {
  maxTurns: 20, delayMs: 1500, stopPhrase: '<FINISHED>', startFrom: 'A', stabilizationMs: 2000,
  responseTimeoutSec: 180, autoRetryOnError: true, autoContinue: true,
  nudgeAfterSec: 60, maxNudges: 2,
  nudgeText: 'Your last reply did not come through to the other agent. Please write your reply to the other ' +
    "agent's last AGENT_MESSAGE again now, as plain text in this chat. It will be forwarded to the other agent.",
  preamble: 'This is a message from the other agent. Respond directly to the content inside AGENT_MESSAGE. ' +
    'Do not address the human operator unless necessary.',
  tabA: null, tabB: null,
};

const $ = (id) => document.getElementById(id);
let state = null;
let logEntries = [];

if (new URLSearchParams(location.search).get('full') === '1') document.body.classList.add('full');

function send(type, extra) {
  return chrome.runtime.sendMessage(Object.assign({ type }, extra || {}))
    .catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
}

function showActionError(text) {
  const el = $('actionError');
  el.textContent = text || '';
  el.hidden = !text;
}

// ---------------------------------------------------------------------------
// Configuration form
// ---------------------------------------------------------------------------

function readForm() {
  return {
    // An empty box falls back to the default limit; only an explicit 0 means unlimited.
    maxTurns: $('maxTurns').value.trim() === '' ? DEFAULT_UI.maxTurns : Number($('maxTurns').value),
    delayMs: Number($('delayMs').value),
    stopPhrase: $('stopPhrase').value,
    startFrom: $('startFrom').value,
    stabilizationMs: Number($('stabilizationMs').value),
    responseTimeoutSec: Number($('responseTimeoutSec').value),
    nudgeAfterSec: $('nudgeAfterSec').value.trim() === '' ? DEFAULT_UI.nudgeAfterSec : Number($('nudgeAfterSec').value),
    maxNudges: $('maxNudges').value.trim() === '' ? DEFAULT_UI.maxNudges : Number($('maxNudges').value),
    nudgeText: $('nudgeText').value,
    autoRetryOnError: $('autoRetryOnError').checked,
    autoContinue: $('autoContinue').checked,
    preamble: $('preamble').value,
    tabA: $('tabA').value ? Number($('tabA').value) : null,
    tabB: $('tabB').value ? Number($('tabB').value) : null,
  };
}

function writeForm(cfg) {
  $('maxTurns').value = cfg.maxTurns;
  $('delayMs').value = cfg.delayMs;
  $('stopPhrase').value = cfg.stopPhrase;
  $('startFrom').value = cfg.startFrom;
  $('stabilizationMs').value = cfg.stabilizationMs;
  $('responseTimeoutSec').value = cfg.responseTimeoutSec;
  $('nudgeAfterSec').value = cfg.nudgeAfterSec;
  $('maxNudges').value = cfg.maxNudges;
  $('nudgeText').value = cfg.nudgeText;
  $('autoRetryOnError').checked = !!cfg.autoRetryOnError;
  $('autoContinue').checked = !!cfg.autoContinue;
  $('preamble').value = cfg.preamble;
}

function bridgeConfigFromForm(f) {
  return {
    maxTurns: f.maxTurns, delayMs: f.delayMs, stopPhrase: f.stopPhrase, startFrom: f.startFrom,
    stabilizationMs: f.stabilizationMs, responseTimeoutMs: f.responseTimeoutSec * 1000,
    autoRetryOnError: f.autoRetryOnError, autoContinue: f.autoContinue, preamble: f.preamble,
    nudgeAfterMs: f.nudgeAfterSec * 1000, maxNudges: f.maxNudges, nudgeText: f.nudgeText,
  };
}

function saveForm() {
  chrome.storage.local.set({ [UI_CONFIG_KEY]: readForm() });
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

async function refreshTabs(preferred) {
  const tabs = await chrome.tabs.query({ url: CHATGPT_URLS });
  const want = preferred || readForm();
  for (const id of ['tabA', 'tabB']) {
    const sel = $(id);
    sel.replaceChildren();
    const none = document.createElement('option');
    none.value = '';
    none.textContent = tabs.length ? '— select a ChatGPT tab —' : '— no ChatGPT tabs open —';
    sel.appendChild(none);
    for (const t of tabs) {
      const o = document.createElement('option');
      o.value = String(t.id);
      const path = (() => { try { return new URL(t.url).pathname; } catch (_) { return ''; } })();
      o.textContent = `#${t.id} · ${(t.title || 'ChatGPT').slice(0, 40)} · ${path.slice(0, 28)}`;
      sel.appendChild(o);
    }
    const target = want[id];
    if (target && tabs.some((t) => t.id === target)) sel.value = String(target);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function fmtTime(t) {
  const d = new Date(t);
  return d.toTimeString().slice(0, 8);
}

function render() {
  const s = state || { status: 'idle' };
  const status = s.status || 'idle';
  const badge = $('statusBadge');
  badge.textContent = status;
  badge.className = 'badge ' + status;

  const active = status === 'running' || status === 'paused';
  $('start').disabled = active;
  $('pause').disabled = status !== 'running';
  $('resume').disabled = status !== 'paused';
  $('stop').disabled = !active;
  const waiting = s.pending && (s.phase === 'await' || (s.phase === 'send' && s.pending.submitAttempted));
  $('nudge').disabled = !active || !waiting;
  $('clearHistory').disabled = active;
  for (const el of document.querySelectorAll('.settings input, .settings select, .settings textarea, #tabA, #tabB')) {
    el.disabled = active;
  }

  let statusText = status;
  if (status === 'stopped' && s.stopReason) statusText += ' — ' + s.stopReason;
  $('stStatus').textContent = statusText;

  const phaseNames = { collect: 'reading starting reply', send: 'sending message', await: 'waiting for reply', done: 'done' };
  let phase = s.phase ? (phaseNames[s.phase] || s.phase) : '—';
  if (s.op && s.op.generating) phase += ' (generating…)';
  else if (s.op && s.op.note) phase += ` (${s.op.note})`;
  $('stPhase').textContent = phase;

  $('stSpeaker').textContent = s.currentSpeaker ? `Agent ${s.currentSpeaker}` +
    (s.tabs && s.tabs[s.currentSpeaker] ? ` (tab ${s.tabs[s.currentSpeaker].tabId})` : '') : '—';
  $('stTurn').textContent = s.config ? `${s.turn || 0} / ${s.config.maxTurns > 0 ? s.config.maxTurns : '∞ (unlimited)'}` : '—';
  $('opNext').disabled = $('opNow').disabled = !active;
  const q = s.operatorNotes || { A: [], B: [] };
  const queued = ['A', 'B'].filter((a) => q[a] && q[a].length).map((a) => `${a}: ${q[a].length}`);
  const pendingNote = s.pending && s.pending.notes && s.pending.notes.length
    ? (s.pending.kind === 'redo' ? `Redo request with note → Agent ${s.pending.to}` : `Note riding on turn ${s.pending.turn} → Agent ${s.pending.to}`) : '';
  $('opStatus').textContent = !active ? 'Available while the bridge is running or paused.'
    : [pendingNote, queued.length ? `Queued for next turn — ${queued.join(', ')}` : ''].filter(Boolean).join('\n') ||
      (s.lastOperatorNote ? `Last note (${fmtTime(s.lastOperatorNote.at)}) delivered: ${s.lastOperatorNote.text.slice(0, 100)}` : '');
  $('stError').textContent = s.lastError ? `${s.lastError.message} [${s.lastError.code}]` : 'none';

  if (s.lastMessage) {
    $('stLastMeta').textContent = `— from Agent ${s.lastMessage.from}, ${s.lastMessage.length} chars, ${fmtTime(s.lastMessage.at)}`;
    $('stLast').textContent = s.lastMessage.text;
  } else {
    $('stLastMeta').textContent = '';
    $('stLast').textContent = '—';
  }
}

function renderLog() {
  const box = $('log');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  box.replaceChildren();
  const frag = document.createDocumentFragment();
  for (const e of logEntries) {
    const div = document.createElement('div');
    div.className = e.level;
    div.textContent = `[${fmtTime(e.t)}] ${e.msg}`;
    frag.appendChild(div);
  }
  box.appendChild(frag);
  if (atBottom) box.scrollTop = box.scrollHeight;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function act(type, extra) {
  showActionError('');
  const r = await send(type, extra);
  if (!r || !r.ok) showActionError((r && r.error) || 'No response from the extension service worker.');
  return r;
}

$('start').addEventListener('click', async () => {
  const f = readForm();
  if (!f.tabA || !f.tabB) { showActionError('Select a ChatGPT tab for both Agent A and Agent B.'); return; }
  if (f.tabA === f.tabB) { showActionError('Agent A and Agent B must be different tabs.'); return; }
  saveForm();
  $('start').disabled = true;
  await act('UI_START', { tabA: f.tabA, tabB: f.tabB, config: bridgeConfigFromForm(f) });
  render();
});
$('pause').addEventListener('click', () => act('UI_PAUSE'));
async function sendNote(mode) {
  const targets = [];
  if ($('opA').checked) targets.push('A');
  if ($('opB').checked) targets.push('B');
  const text = $('opText').value.trim();
  if (!text) { showActionError('Type a note first.'); return; }
  if (!targets.length) { showActionError('Choose at least one agent for the note.'); return; }
  const r = await act('UI_NOTE', { text, targets, mode });
  if (r && r.ok) $('opText').value = '';
}
$('opNext').addEventListener('click', () => sendNote('next'));
$('opNow').addEventListener('click', () => sendNote('now'));
$('resume').addEventListener('click', () => act('UI_RESUME'));
$('nudge').addEventListener('click', () => act('UI_NUDGE'));
$('stop').addEventListener('click', () => act('UI_STOP'));
$('clearLog').addEventListener('click', () => act('UI_CLEAR_LOG'));
$('clearHistory').addEventListener('click', () => {
  if (confirm('Forget which messages were already forwarded? Old replies could then be forwarded again on the next START.')) {
    act('UI_CLEAR_HISTORY');
  }
});
$('diagnose').addEventListener('click', () => {
  const f = readForm();
  act('UI_DIAGNOSE', { tabA: f.tabA, tabB: f.tabB });
});
$('refreshTabs').addEventListener('click', () => refreshTabs());
$('copyLog').addEventListener('click', async () => {
  const text = logEntries.map((e) => `[${fmtTime(e.t)}] ${e.msg}`).join('\n');
  try { await navigator.clipboard.writeText(text); } catch (_) { showActionError('Could not copy the log.'); }
});
$('openTab').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/popup/popup.html?full=1') });
});
for (const el of document.querySelectorAll('.settings input, .settings select, .settings textarea, #tabA, #tabB')) {
  el.addEventListener('change', saveForm);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[STATE_KEY]) { state = changes[STATE_KEY].newValue; render(); }
  if (changes[LOG_KEY]) { logEntries = changes[LOG_KEY].newValue || []; renderLog(); }
});

(async function init() {
  const r = await chrome.storage.local.get([STATE_KEY, LOG_KEY, UI_CONFIG_KEY]);
  state = r[STATE_KEY] || null;
  logEntries = r[LOG_KEY] || [];
  const ui = Object.assign({}, DEFAULT_UI, r[UI_CONFIG_KEY] || {});
  writeForm(ui);
  const preferredTabs = { tabA: ui.tabA, tabB: ui.tabB };
  if (state && (state.status === 'running' || state.status === 'paused') && state.tabs) {
    preferredTabs.tabA = state.tabs.A.tabId;
    preferredTabs.tabB = state.tabs.B.tabId;
  }
  await refreshTabs(preferredTabs);
  render();
  renderLog();
})();
