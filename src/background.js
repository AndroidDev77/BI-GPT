/*
 * background.js — Manifest V3 service worker entry point.
 * Wires Chrome events to the bridge state machine (bridge.js).
 * All listeners are registered synchronously at top level so Chrome can wake
 * the worker for them after suspension.
 */
'use strict';

importScripts('hashing.js', 'storage.js', 'bridge.js');

const Bridge = globalThis.AgentBridge;
const Store = globalThis.AgentBridgeStorage;
const Hash = globalThis.AgentBridgeHash;

const EXTENSION_ORIGIN = chrome.runtime.getURL('');

function fromExtensionPage(sender) {
  return sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(EXTENSION_ORIGIN);
}

function fromContentScript(sender) {
  return sender.id === chrome.runtime.id && sender.tab && sender.tab.id != null && Bridge.isChatGptUrl(sender.url || sender.tab.url || '');
}

async function handleUiStart(msg) {
  const ids = { A: Number(msg.tabA), B: Number(msg.tabB) };
  if (!Number.isInteger(ids.A) || !Number.isInteger(ids.B)) return { ok: false, error: 'Select a tab for both agents.' };
  if (ids.A === ids.B) return { ok: false, error: 'Agent A and Agent B must be different tabs.' };

  const tabs = {};
  for (const a of ['A', 'B']) {
    let tab;
    try {
      tab = await chrome.tabs.get(ids[a]);
    } catch (_) {
      return { ok: false, error: `Agent ${a}'s tab no longer exists. Refresh the tab list.` };
    }
    if (!Bridge.isChatGptUrl(tab.url)) return { ok: false, error: `Agent ${a}'s tab is not a ChatGPT page.` };
    if (tab.discarded) return { ok: false, error: `Agent ${a}'s tab is discarded/asleep. Click on it once to reload it.` };
    let probe;
    try {
      probe = await Bridge.ensureContentScript(tab.id);
    } catch (err) {
      return { ok: false, error: `Could not connect to Agent ${a}'s tab (${err.message}). Reload that tab and try again.` };
    }
    if (!probe.snapshot || !probe.snapshot.hasComposer) {
      return { ok: false, error: `Agent ${a}'s tab has no message box. Make sure you are logged in and the conversation is open.` };
    }
    tabs[a] = { tabId: tab.id, title: tab.title, url: tab.url };
  }
  return Bridge.dispatch({ type: 'UI_START', tabs, config: msg.config });
}

async function handleUiResume() {
  const state = await Store.loadState();
  for (const a of ['A', 'B']) {
    const health = await Bridge.tabHealth(state.tabs[a].tabId);
    if (!health.exists) return { ok: false, error: `Agent ${a}'s tab no longer exists. Press STOP and start again.` };
    if (health.discarded) return { ok: false, error: `Agent ${a}'s tab is discarded/asleep. Click on it once to reload it.` };
    try {
      await Bridge.ensureContentScript(state.tabs[a].tabId);
    } catch (err) {
      return { ok: false, error: `Could not connect to Agent ${a}'s tab (${err.message}).` };
    }
  }
  return Bridge.dispatch({ type: 'UI_RESUME' });
}

async function handleUiInterrupt(msg) {
  const state = await Store.loadState();
  if (state.status !== 'running' && state.status !== 'paused') {
    return { ok: false, error: 'Start the bridge first; operator messages interrupt a running or paused bridge.' };
  }
  const targets = ['A', 'B'].filter((a) => Array.isArray(msg.targets) && msg.targets.includes(a));
  for (const a of targets) {
    const health = await Bridge.tabHealth(state.tabs[a].tabId);
    if (!health.exists) return { ok: false, error: `Agent ${a}'s tab no longer exists.` };
    if (health.discarded) return { ok: false, error: `Agent ${a}'s tab is discarded/asleep. Click on it once to reload it.` };
    try {
      await Bridge.ensureContentScript(state.tabs[a].tabId);
    } catch (err) {
      return { ok: false, error: `Could not connect to Agent ${a}'s tab (${err.message}).` };
    }
  }
  return Bridge.dispatch({
    type: 'UI_INTERRUPT', text: String(msg.text || '').slice(0, 20000), targets,
    stopGeneration: msg.stopGeneration !== false, after: msg.after,
  });
}

async function handleUiDiagnose(msg) {
  const lines = [];
  for (const a of ['A', 'B']) {
    const tabId = Number(a === 'A' ? msg.tabA : msg.tabB);
    if (!Number.isInteger(tabId)) { lines.push(`Agent ${a}: no tab selected`); continue; }
    try {
      await Bridge.ensureContentScript(tabId);
      const r = await chrome.tabs.sendMessage(tabId, { type: 'AB_DIAGNOSE' });
      const d = (r && r.diagnosis) || {};
      lines.push(`Agent ${a} (tab ${tabId}) diagnosis:`);
      for (const [k, v] of Object.entries(d)) lines.push(`  ${k}: ${v}`);
    } catch (err) {
      lines.push(`Agent ${a} (tab ${tabId}): could not connect (${err.message})`);
    }
  }
  await Store.appendLogs(lines.map((l) => ({ level: 'debug', msg: l })));
  return { ok: true };
}

async function handleMessage(msg, sender) {
  if (!msg || typeof msg.type !== 'string') return { ok: false, error: 'bad message' };

  if (msg.type.startsWith('UI_')) {
    if (!fromExtensionPage(sender)) return { ok: false, error: 'forbidden' };
    switch (msg.type) {
      case 'UI_START': return handleUiStart(msg);
      case 'UI_RESUME': return handleUiResume();
      case 'UI_INTERRUPT':
        return handleUiInterrupt(msg);
      case 'UI_PAUSE':
      case 'UI_STOP':
      case 'UI_CLEAR_HISTORY':
        return Bridge.dispatch({ type: msg.type });
      case 'UI_DIAGNOSE':
        return handleUiDiagnose(msg);
      case 'UI_CLEAR_LOG':
        await Store.clearLog();
        return { ok: true };
      default:
        return { ok: false, error: 'unknown command' };
    }
  }

  if (msg.type.startsWith('CS_')) {
    if (!fromContentScript(sender)) return { ok: false, error: 'forbidden' };
    const tabId = sender.tab.id;
    switch (msg.type) {
      case 'CS_LOG': {
        const state = await Store.loadState();
        const who = state.tabs.A.tabId === tabId ? 'Agent A' : state.tabs.B.tabId === tabId ? 'Agent B' : `tab ${tabId}`;
        Store.appendLogs([{ level: msg.level || 'info', msg: `${who}: ${String(msg.msg || '')}` }]);
        return { ok: true };
      }
      case 'CS_WATCH_RESULT': {
        // Never trust a hash computed elsewhere: recompute from the text we will forward.
        const text = String((msg.message && msg.message.text) || '');
        const verifiedHash = text.trim() ? await Hash.hashMessage(text) : '';
        return Bridge.dispatch(Object.assign({}, msg, { tabId, verifiedHash }));
      }
      case 'CS_READY':
      case 'CS_PROGRESS':
      case 'CS_SEND_COMMIT':
      case 'CS_SEND_RESULT':
      case 'CS_SEND_ERROR':
      case 'CS_WATCH_ERROR':
        return Bridge.dispatch(Object.assign({}, msg, { tabId }));
      default:
        return { ok: false, error: 'unknown report' };
    }
  }
  return { ok: false, error: 'unknown message type' };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender).then(
    (r) => sendResponse(r),
    (err) => sendResponse({ ok: false, error: String((err && err.message) || err) })
  );
  return true; // async response
});

chrome.tabs.onRemoved.addListener((tabId) => {
  Bridge.dispatch({ type: 'TAB_REMOVED', tabId });
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  Bridge.dispatch({ type: 'TAB_REPLACED', addedTabId, removedTabId });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url && changeInfo.status !== 'loading' && !changeInfo.title) return;
  Bridge.dispatch({ type: 'TAB_UPDATED', tabId, url: changeInfo.url, status: changeInfo.status, title: changeInfo.title });
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== Bridge.ALARM_NAME) return;
  const state = await Store.loadState();
  const tabs = {
    A: await Bridge.tabHealth(state.tabs.A.tabId),
    B: await Bridge.tabHealth(state.tabs.B.tabId),
  };
  Bridge.dispatch({ type: 'ALARM_TICK', tabs });
});

chrome.runtime.onInstalled.addListener(() => {
  Bridge.dispatch({ type: 'EXTENSION_RESTARTED' });
});

chrome.runtime.onStartup.addListener(() => {
  Bridge.dispatch({ type: 'BROWSER_STARTED' });
});
