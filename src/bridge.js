/*
 * bridge.js — the authoritative relay state machine (service worker only).
 *
 * Every event (popup command, content-script report, tab change, alarm) goes
 * through dispatch(), which processes events strictly one at a time:
 *   load state from chrome.storage.local -> reduce -> save -> run effects.
 * Effects (messages to content scripts, alarms) run only after the new state is
 * persisted, so a service-worker suspension can never lose a transition.
 *
 * Phases while running:
 *   collect : read the starting agent's latest completed response
 *   send    : deliver `pending` (an enveloped message) to the target agent
 *   await   : wait for the target agent's reply to `pending`
 *
 * Each content-script operation carries an opId. Reports whose opId is not the
 * current state.op.id are ignored, which makes late/duplicate reports harmless.
 *
 * Classic script: exposes globalThis.AgentBridge.
 */
(function (root) {
  'use strict';

  const S = root.AgentBridgeStorage;
  const H = root.AgentBridgeHash;

  const ALARM_NAME = 'agent-bridge-watchdog';
  const MAX_HASHES = 2000;
  const MAX_IDS = 500;
  const LAST_MESSAGE_PREVIEW = 4000;

  const turnLimit = (c) => (c.maxTurns > 0 ? String(c.maxTurns) : '∞');
  const other = (agent) => (agent === 'A' ? 'B' : 'A');
  const label = (agent) => 'Agent ' + agent;

  function snippet(text, n) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    const max = n || 80;
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function conversationIdFromUrl(url) {
    const m = /\/c\/([0-9A-Za-z-]+)/.exec(String(url || ''));
    return m ? m[1] : null;
  }

  function isChatGptUrl(url) {
    try {
      const u = new URL(url);
      return u.protocol === 'https:' && (u.hostname === 'chatgpt.com' || u.hostname === 'chat.openai.com');
    } catch (_) {
      return false;
    }
  }

  function agentForTab(state, tabId) {
    if (tabId == null) return null;
    if (state.tabs.A.tabId === tabId) return 'A';
    if (state.tabs.B.tabId === tabId) return 'B';
    return null;
  }

  function pushCapped(arr, values, cap) {
    for (const v of values) if (!arr.includes(v)) arr.push(v);
    if (arr.length > cap) arr.splice(0, arr.length - cap);
  }

  const NOTE_INSTRUCTION =
    'It also contains a note from the human operator inside OPERATOR_MESSAGE. Follow the note, ' +
    'but do not reply to the operator: reply to the other agent.';

  const REDO_INSTRUCTION =
    'This is a note from the human operator who is supervising your conversation with the other agent. ' +
    'Your previous reply was interrupted. Do not reply to the operator. Write your reply to the other ' +
    "agent's last AGENT_MESSAGE again, taking the note into account. Your reply will be sent to the other agent.";

  function noteBlocks(notes) {
    return (notes || []).map((n) => `<OPERATOR_MESSAGE id="${n.id}">\n${n.text}\n</OPERATOR_MESSAGE>`).join('\n\n');
  }

  function buildEnvelope(state, from, turn, nonce, text, notes) {
    const parts = [String(state.config.preamble || '').trim()];
    if (notes && notes.length) {
      parts[0] = (parts[0] ? parts[0] + ' ' : '') + NOTE_INSTRUCTION;
      parts.push(noteBlocks(notes));
    }
    parts.push(
      `<AGENT_MESSAGE sender="${label(from)}" turn="${turn}" id="${nonce}">\n` +
      `${text}\n` +
      `</AGENT_MESSAGE>`);
    return parts.filter(Boolean).join('\n\n');
  }

  /** "Apply now" message: the operator note(s) plus a request to redo the reply to the other agent. */
  function buildRedoEnvelope(nonce, notes) {
    return `${REDO_INSTRUCTION}\n\n${noteBlocks(notes)}\n\n[redo request ${nonce}]`;
  }

  /** Nudge message: asks a stalled agent to send its reply to the other agent again. */
  function buildNudgeEnvelope(state, nonce, notes) {
    const parts = [String(state.config.nudgeText || '').trim()];
    if (notes && notes.length) {
      parts[0] += ' ' + NOTE_INSTRUCTION;
      parts.push(noteBlocks(notes));
    }
    parts.push(`[nudge ${nonce}]`);
    return parts.join('\n\n');
  }

  /** Re-render the pending relay message (after notes were folded into it). */
  function rebuildPending(state) {
    const p = state.pending;
    p.envelope = p.kind === 'redo' ? buildRedoEnvelope(p.id, p.notes)
      : p.kind === 'nudge' ? buildNudgeEnvelope(state, p.id, p.notes)
        : buildEnvelope(state, p.from, p.turn, p.id, p.text, p.notes);
  }

  /** The agent whose reply the bridge is waiting for (or is about to wait for), else null. */
  function currentWriter(state) {
    const p = state.pending;
    return p && (state.phase === 'await' || (state.phase === 'send' && p.submitAttempted)) ? p.to : null;
  }

  /** Ask the stalled agent to send its reply again. Its next reply is forwarded as usual. */
  function startNudge(state, ctx, agent, manual) {
    const nonce = H.randomId('ab');
    state.pending = {
      id: nonce, kind: 'nudge', from: 'bridge', to: agent, turn: state.turn, hash: null, text: null,
      notes: takeQueuedNotes(state, agent), stopGeneration: true,
      submitAttempted: false, submitted: false, createdAt: Date.now(),
    };
    rebuildPending(state);
    state.phase = 'send';
    state.currentSpeaker = agent;
    if (!manual) state.nudges = (state.nudges || 0) + 1;
    log(ctx, 'warn', manual
      ? `Nudging ${label(agent)} (by operator)`
      : `${label(agent)} has stalled: nudging it (${state.nudges}/${state.config.maxNudges})`);
  }

  function takeQueuedNotes(state, agent) {
    const q = state.operatorNotes[agent] || [];
    state.operatorNotes[agent] = [];
    return q;
  }

  /** The subset of configuration the content script needs. */
  function contentConfig(c) {
    return {
      stabilizationMs: c.stabilizationMs,
      delayMs: c.delayMs,
      sendTimeoutMs: c.sendTimeoutMs,
      sendConfirmMs: c.sendConfirmMs,
      anchorWaitMs: c.anchorWaitMs,
      autoRetryOnError: c.autoRetryOnError,
      maxErrorRetries: c.maxErrorRetries,
      autoContinue: c.autoContinue,
      maxResponseMs: c.maxResponseMs,
    };
  }

  // ---------------------------------------------------------------------------
  // Context helpers used by the reducer
  // ---------------------------------------------------------------------------

  function makeCtx() {
    return { effects: [], logs: [], reply: { ok: true } };
  }
  function log(ctx, level, msg) {
    ctx.logs.push({ t: Date.now(), level, msg });
  }
  function cmd(state, ctx, agent, msg) {
    ctx.effects.push({ kind: 'cmd', agent, tabId: state.tabs[agent].tabId, msg });
  }
  function cancelBoth(state, ctx) {
    for (const a of ['A', 'B']) {
      if (state.tabs[a].tabId != null) ctx.effects.push({ kind: 'cancel', tabId: state.tabs[a].tabId });
    }
  }

  /** Create a fresh op for the current phase and send the matching command. */
  function armCurrentOp(state, ctx, opts) {
    const o = opts || {};
    const id = H.randomId('op');
    const now = Date.now();
    const base = { id, startedAt: now, lastProgressAt: now, generating: false, textLength: -1, note: '' };
    const cc = contentConfig(state.config);

    if (state.phase === 'collect') {
      const agent = state.currentSpeaker;
      state.op = Object.assign(base, { kind: 'collect', agent });
      cmd(state, ctx, agent, { type: 'AB_COLLECT', opId: id, agent, config: cc });
      log(ctx, 'info', `Waiting for ${label(agent)}'s latest completed response`);
    } else if (state.phase === 'send') {
      const p = state.pending;
      state.op = Object.assign(base, { kind: 'send', agent: p.to });
      cmd(state, ctx, p.to, {
        type: 'AB_SEND', opId: id, agent: p.to, nonce: p.id, text: p.envelope,
        attempted: !!p.submitAttempted, stopGeneration: !!p.stopGeneration, config: cc,
      });
    } else if (state.phase === 'await') {
      const p = state.pending;
      state.op = Object.assign(base, { kind: 'await', agent: p.to });
      cmd(state, ctx, p.to, {
        type: 'AB_AWAIT', opId: id, agent: p.to, nonce: p.id,
        acceptManual: !!o.acceptManual, config: cc,
      });
      log(ctx, 'info', p.kind === 'redo' ? `Watching ${label(p.to)} for its redone reply`
        : p.kind === 'nudge' ? `Watching ${label(p.to)} for its reply after the nudge`
        : `Watching ${label(p.to)} for its reply to turn ${p.turn}`);
    } else {
      state.op = null;
    }
  }

  function stop(state, ctx, reason, error) {
    state.status = 'stopped';
    state.phase = 'done';
    state.stopReason = reason;
    state.op = null;
    state.operatorNotes = { A: [], B: [] };
    state.timestamps.stoppedAt = Date.now();
    if (error) state.lastError = { code: error.code || 'error', message: error.message || reason, at: Date.now() };
    cancelBoth(state, ctx);
    ctx.effects.push({ kind: 'alarm', on: false });
    log(ctx, error ? 'error' : 'info', `Bridge stopped: ${reason}`);
  }

  function pauseWithError(state, ctx, code, message) {
    state.status = 'paused';
    state.op = null;
    state.lastError = { code, message, at: Date.now() };
    cancelBoth(state, ctx);
    ctx.effects.push({ kind: 'alarm', on: false });
    log(ctx, 'error', `Paused (${code}): ${message}`);
  }

  /** Returns the op when the report matches the outstanding operation, else null. */
  function currentOp(state, event, kinds) {
    const op = state.op;
    if (state.status !== 'running' || !op || op.id !== event.opId) return null;
    if (kinds && !kinds.includes(op.kind)) return null;
    if (event.tabId != null && state.tabs[op.agent].tabId !== event.tabId) return null;
    return op;
  }

  // ---------------------------------------------------------------------------
  // Reducer
  // ---------------------------------------------------------------------------

  const handlers = {
    UI_START(state, ev, ctx) {
      if (state.status === 'running' || state.status === 'paused') {
        ctx.reply = { ok: false, error: 'The bridge is already active. Press STOP first.' };
        return;
      }
      const keep = { forwardedHashes: state.forwardedHashes, seenAssistantIds: state.seenAssistantIds };
      Object.assign(state, S.defaultState(), keep);
      state.config = S.sanitizeConfig(ev.config);
      for (const a of ['A', 'B']) {
        const info = ev.tabs[a];
        state.tabs[a] = {
          tabId: info.tabId, title: info.title || '', url: info.url || '',
          conversationId: conversationIdFromUrl(info.url),
        };
      }
      state.status = 'running';
      state.phase = 'collect';
      state.currentSpeaker = state.config.startFrom;
      state.timestamps.startedAt = Date.now();
      log(ctx, 'info',
        `Bridge started. Agent A = tab ${state.tabs.A.tabId}, Agent B = tab ${state.tabs.B.tabId}, ` +
        `max turns ${state.config.maxTurns > 0 ? state.config.maxTurns : 'unlimited'}, starting from ${label(state.config.startFrom)}`);
      ctx.effects.push({ kind: 'alarm', on: true });
      armCurrentOp(state, ctx);
    },

    UI_PAUSE(state, ev, ctx) {
      if (state.status !== 'running') {
        ctx.reply = { ok: false, error: 'The bridge is not running.' };
        return;
      }
      state.status = 'paused';
      state.op = null;
      cancelBoth(state, ctx);
      ctx.effects.push({ kind: 'alarm', on: false });
      log(ctx, 'info', `Paused by user (phase: ${state.phase}, turn ${state.turn})`);
    },

    UI_RESUME(state, ev, ctx) {
      if (state.status !== 'paused') {
        ctx.reply = { ok: false, error: 'The bridge is not paused.' };
        return;
      }
      const errCode = state.lastError && state.lastError.code;
      const opts = {};
      if (errCode === 'manual_message') {
        opts.acceptManual = true;
        log(ctx, 'warn', 'Resuming after a manual message: the latest reply in that conversation will be used.');
      }
      if (errCode === 'send_unconfirmed' && state.pending) {
        // The content script still checks that the message is absent before re-sending.
        state.pending.submitAttempted = false;
        log(ctx, 'warn', 'Resuming after an unconfirmed send: the message will be re-sent only if it is not already in the conversation.');
      }
      if (errCode === 'timeout') state.nudges = 0;
      state.status = 'running';
      state.lastError = null;
      ctx.effects.push({ kind: 'alarm', on: true });
      log(ctx, 'info', `Resumed (phase: ${state.phase}, turn ${state.turn})`);
      armCurrentOp(state, ctx, opts);
    },

    UI_NOTE(state, ev, ctx) {
      if (state.status !== 'running' && state.status !== 'paused') {
        ctx.reply = { ok: false, error: 'Start the bridge first.' };
        return;
      }
      const text = String(ev.text || '').trim();
      const targets = ['A', 'B'].filter((a) => (ev.targets || []).includes(a));
      if (!text) { ctx.reply = { ok: false, error: 'Type a note first.' }; return; }
      if (!targets.length) { ctx.reply = { ok: false, error: 'Choose at least one agent.' }; return; }
      const now = ev.mode === 'now';
      const note = { id: H.randomId('note'), text, at: Date.now() };
      for (const a of targets) state.operatorNotes[a].push(note);
      state.lastOperatorNote = { text: text.slice(0, 2000), targets, mode: now ? 'now' : 'next', at: Date.now() };
      log(ctx, 'info', `Operator note for ${targets.map(label).join(' and ')} (${now ? 'apply now' : 'next turn'}): "${snippet(text)}"`);

      const p = state.pending;
      const unsent = state.phase === 'send' && p && !p.submitAttempted;
      // Who is currently writing a reply (or about to, because its message was already submitted)?
      const writer = currentWriter(state);

      if (unsent && targets.includes(p.to)) {
        // The next message to this agent has not been typed in yet: fold the note into it right away.
        p.notes = (p.notes || []).concat(takeQueuedNotes(state, p.to));
        rebuildPending(state);
        log(ctx, 'info', `Note added to the message about to be sent to ${label(p.to)}`);
        if (state.status === 'running') { cancelBoth(state, ctx); armCurrentOp(state, ctx); }
        return;
      }
      if (now && writer && targets.includes(writer)) {
        // Stop the writer and ask it to redo its reply to the other agent with the note.
        const nonce = H.randomId('ab');
        state.pending = {
          id: nonce, kind: 'redo', from: 'operator', to: writer, turn: state.turn, hash: null, text: null,
          notes: takeQueuedNotes(state, writer), stopGeneration: true,
          submitAttempted: false, submitted: false, createdAt: Date.now(),
        };
        rebuildPending(state);
        state.phase = 'send';
        state.currentSpeaker = writer;
        log(ctx, 'info', `Stopping ${label(writer)} and asking it to redo its reply with the note`);
        if (state.status === 'running') { cancelBoth(state, ctx); armCurrentOp(state, ctx); }
        else log(ctx, 'info', 'The bridge is paused: this happens when you press RESUME');
        return;
      }
      const waitingFor = targets.map((a) => `${label(a)} gets it with its next incoming message`).join('; ');
      log(ctx, 'info', `Note queued: ${waitingFor}`);
    },

    UI_NUDGE(state, ev, ctx) {
      if (state.status !== 'running' && state.status !== 'paused') {
        ctx.reply = { ok: false, error: 'Start the bridge first.' };
        return;
      }
      const writer = currentWriter(state);
      if (!writer) {
        ctx.reply = { ok: false, error: 'Nothing to nudge: the bridge is not waiting for a reply right now.' };
        return;
      }
      startNudge(state, ctx, writer, true);
      if (state.status === 'paused') {
        if (state.lastError && state.lastError.code === 'timeout') state.nudges = 0;
        state.status = 'running';
        state.lastError = null;
        ctx.effects.push({ kind: 'alarm', on: true });
        log(ctx, 'info', 'Resumed by the nudge');
      } else {
        cancelBoth(state, ctx);
      }
      armCurrentOp(state, ctx);
    },

    UI_STOP(state, ev, ctx) {
      if (state.status !== 'running' && state.status !== 'paused') {
        ctx.reply = { ok: false, error: 'The bridge is not active.' };
        return;
      }
      stop(state, ctx, 'Stopped by user');
    },

    UI_CLEAR_HISTORY(state, ev, ctx) {
      if (state.status === 'running' || state.status === 'paused') {
        ctx.reply = { ok: false, error: 'Stop the bridge before clearing history.' };
        return;
      }
      state.forwardedHashes = [];
      state.seenAssistantIds = { A: [], B: [] };
      state.duplicateCount = 0;
      log(ctx, 'info', 'Forwarded-message history cleared');
    },

    EXTENSION_RESTARTED(state, ev, ctx) {
      if (state.status === 'running') {
        pauseWithError(state, ctx, 'extension_reloaded',
          'The extension was reloaded/updated while running. Press RESUME to continue (no message will be sent twice).');
      }
    },

    BROWSER_STARTED(state, ev, ctx) {
      if (state.status === 'running' || state.status === 'paused') {
        stop(state, ctx, 'Browser restarted; tab IDs are no longer valid', { code: 'browser_restart' });
      }
    },

    CS_READY(state, ev, ctx) {
      const agent = agentForTab(state, ev.tabId);
      if (!agent) return;
      state.tabs[agent].url = ev.url || state.tabs[agent].url;
      if (state.status !== 'running' && state.status !== 'paused') return;
      if (ev.reason === 'load') log(ctx, 'info', `${label(agent)} page connected`);
      if (!checkConversation(state, ctx, agent, ev.url)) return;
      // Only a freshly loaded content script has lost its operation; an in-page (SPA) URL change has not.
      if (ev.reason === 'load' && state.status === 'running' && state.op && state.op.agent === agent) {
        log(ctx, 'warn', `${label(agent)} content script restarted during "${state.op.kind}"; re-arming safely`);
        armCurrentOp(state, ctx);
      }
    },

    CS_PROGRESS(state, ev, ctx) {
      const op = currentOp(state, ev);
      if (!op) return;
      const now = Date.now();
      const generating = !!ev.generating;
      if (generating !== op.generating) {
        log(ctx, 'info', generating ? `${label(op.agent)} generating` : `${label(op.agent)} stopped generating`);
      }
      if (generating || ev.textLength !== op.textLength) op.lastProgressAt = now;
      if (ev.note && ev.note !== op.note) {
        log(ctx, 'info', `${label(op.agent)}: ${ev.note}`);
        op.lastProgressAt = now;
      }
      op.generating = generating;
      op.textLength = ev.textLength;
      op.note = ev.note || op.note;
    },

    CS_OP_LOST(state, ev, ctx) {
      if (state.status !== 'running' || !state.op || state.op.id !== ev.opId) return;
      log(ctx, 'warn', `${label(state.op.agent)} is no longer running operation ${state.op.kind}; re-arming`);
      armCurrentOp(state, ctx);
    },

    CS_SEND_COMMIT(state, ev, ctx) {
      const op = currentOp(state, ev, ['send']);
      if (!op || state.phase !== 'send' || !state.pending || state.pending.id !== ev.nonce) {
        ctx.reply = { ok: true, proceed: false };
        return;
      }
      const p = state.pending;
      p.submitAttempted = true;
      p.submitAttemptedAt = Date.now();
      if (p.hash) pushCapped(state.forwardedHashes, [p.hash], MAX_HASHES);
      if (p.from === 'A') state.lastMessageHashFromA = p.hash;
      else if (p.from === 'B') state.lastMessageHashFromB = p.hash;
      op.lastProgressAt = Date.now();
      ctx.reply = { ok: true, proceed: true };
      log(ctx, 'info', p.kind === 'redo' ? `Submitting operator note + redo request to ${label(p.to)}`
        : p.kind === 'nudge' ? `Submitting nudge to ${label(p.to)}`
        : `Submitting turn ${p.turn} to ${label(p.to)}${p.notes && p.notes.length ? ' (with operator note)' : ''}`);
    },

    CS_SEND_RESULT(state, ev, ctx) {
      const op = currentOp(state, ev, ['send']);
      if (!op) return;
      const p = state.pending;
      p.submitted = true;
      p.submittedAt = Date.now();
      if (ev.status === 'already_present') {
        if (p.hash) pushCapped(state.forwardedHashes, [p.hash], MAX_HASHES);
        log(ctx, 'warn', `Turn ${p.turn} was already present in ${label(p.to)}'s conversation — not sent again`);
      } else {
        log(ctx, 'info', `Message submitted to ${label(p.to)} (via ${ev.method || 'send button'})`);
      }
      state.phase = 'await';
      op.kind = 'await';
      op.lastProgressAt = Date.now();
      op.textLength = -1;
    },

    CS_SEND_ERROR(state, ev, ctx) {
      const op = currentOp(state, ev, ['send']);
      if (!op) return;
      if (state.pending && typeof ev.attempted === 'boolean') state.pending.submitAttempted = ev.attempted;
      const msg = `${label(op.agent)}: ${ev.message || ev.code}`;
      if (ev.fatal) stop(state, ctx, msg, { code: ev.code, message: msg });
      else pauseWithError(state, ctx, ev.code || 'send_failed', msg);
    },

    CS_WATCH_ERROR(state, ev, ctx) {
      const op = currentOp(state, ev, ['collect', 'await']);
      if (!op) return;
      const msg = `${label(op.agent)}: ${ev.message || ev.code}`;
      if (ev.fatal) stop(state, ctx, msg, { code: ev.code, message: msg });
      else pauseWithError(state, ctx, ev.code || 'watch_failed', msg);
    },

    CS_WATCH_RESULT(state, ev, ctx) {
      const op = currentOp(state, ev, ['collect', 'await']);
      if (!op) {
        log(ctx, 'debug', `Ignored stale response report (${ev.opId})`);
        return;
      }
      const agent = op.agent;
      const m = ev.message || {};
      const text = String(m.text || '');
      const ids = Array.isArray(m.ids) ? m.ids.map(String) : [];
      const hash = ev.verifiedHash;

      if (!text.trim() || !hash) {
        pauseWithError(state, ctx, 'empty_response', `${label(agent)} produced an empty response`);
        return;
      }
      if (op.kind === 'await') {
        const seen = state.seenAssistantIds[agent];
        const stale = ids.filter((id) => !id.startsWith('idx-') && seen.includes(id));
        if (stale.length) {
          stop(state, ctx, `${label(agent)} reported a message that was already processed`, { code: 'old_message' });
          return;
        }
      }

      pushCapped(state.seenAssistantIds[agent], ids.filter((id) => !id.startsWith('idx-')), MAX_IDS);
      if (agent === 'A') { state.lastMessageFromA = text; }
      else { state.lastMessageFromB = text; }
      state.lastMessage = {
        from: agent, turn: op.kind === 'await' ? state.turn : 0,
        text: text.length > LAST_MESSAGE_PREVIEW ? text.slice(0, LAST_MESSAGE_PREVIEW) + '\n…[truncated in preview]' : text,
        length: text.length, at: Date.now(),
      };
      log(ctx, 'info', `${label(agent)} response complete (${text.length} chars): "${snippet(text)}"`);

      const stopPhrase = state.config.stopPhrase;
      if (stopPhrase && text.includes(stopPhrase)) {
        stop(state, ctx, `${label(agent)} output the stop phrase ${stopPhrase}`);
        return;
      }
      if (op.kind === 'await' && state.config.maxTurns > 0 && state.turn >= state.config.maxTurns) {
        stop(state, ctx, `Maximum turns reached (${state.config.maxTurns})`);
        return;
      }
      if (state.forwardedHashes.includes(hash) || (state.pending && state.pending.hash === hash)) {
        state.duplicateCount += 1;
        if (op.kind === 'collect') {
          stop(state, ctx,
            `${label(agent)}'s latest response was already forwarded in an earlier run. Give ${label(agent)} a new ` +
            'prompt, start from the other agent, or press "Clear history" if you really want to forward it again.',
            { code: 'duplicate' });
        } else {
          stop(state, ctx,
            `${label(agent)}'s response is identical to a message that was already forwarded (duplicate protection)`,
            { code: 'duplicate' });
        }
        return;
      }

      const to = other(agent);
      const turn = state.turn + 1;
      const nonce = H.randomId('ab');
      const notes = takeQueuedNotes(state, to);
      state.pending = {
        id: nonce, kind: 'relay', from: agent, to, turn, hash, text, notes,
        envelope: buildEnvelope(state, agent, turn, nonce, text, notes),
        submitAttempted: false, submitted: false, createdAt: Date.now(),
      };
      if (notes.length) log(ctx, 'info', `Operator note attached to turn ${turn} for ${label(to)}`);
      state.turn = turn;
      state.nudges = 0;
      state.phase = 'send';
      state.currentSpeaker = to;
      log(ctx, 'info', `Forwarding ${agent} → ${to} (turn ${turn}/${turnLimit(state.config)})`);
      armCurrentOp(state, ctx);
    },

    CMD_FAILED(state, ev, ctx) {
      if (!state.op || state.op.id !== ev.opId) return;
      log(ctx, 'warn', `Could not reach ${label(ev.agent)}'s page (${ev.error}). Waiting for it to reconnect…`);
    },

    TAB_REMOVED(state, ev, ctx) {
      const agent = agentForTab(state, ev.tabId);
      if (!agent) return;
      if (state.status === 'running' || state.status === 'paused') {
        stop(state, ctx, `${label(agent)}'s tab was closed`, { code: 'tab_closed' });
      }
    },

    TAB_REPLACED(state, ev, ctx) {
      const agent = agentForTab(state, ev.removedTabId);
      if (!agent) return;
      state.tabs[agent].tabId = ev.addedTabId;
      log(ctx, 'warn', `${label(agent)}'s tab was replaced by Chrome (new id ${ev.addedTabId})`);
    },

    TAB_UPDATED(state, ev, ctx) {
      const agent = agentForTab(state, ev.tabId);
      if (!agent || (state.status !== 'running' && state.status !== 'paused')) return;
      if (ev.title) state.tabs[agent].title = ev.title;
      if (ev.status === 'loading' && !ev.url) log(ctx, 'warn', `${label(agent)}'s tab is reloading`);
      if (ev.url) {
        state.tabs[agent].url = ev.url;
        checkConversation(state, ctx, agent, ev.url);
      }
    },

    ALARM_TICK(state, ev, ctx) {
      if (state.status !== 'running') {
        ctx.effects.push({ kind: 'alarm', on: false });
        return;
      }
      for (const a of ['A', 'B']) {
        const t = ev.tabs[a];
        if (!t || !t.exists) {
          stop(state, ctx, `${label(a)}'s tab no longer exists`, { code: 'tab_closed' });
          return;
        }
        if (t.discarded) {
          pauseWithError(state, ctx, 'tab_discarded',
            `${label(a)}'s tab was discarded by Chrome (Memory Saver). Open the tab, then press RESUME.`);
          return;
        }
      }
      const op = state.op;
      if (!op) {
        log(ctx, 'warn', 'Running without an outstanding operation; re-arming');
        armCurrentOp(state, ctx);
        return;
      }
      const now = Date.now();
      const idle = now - op.lastProgressAt;
      const c = state.config;
      if (op.kind === 'send' && idle > c.sendTimeoutMs) {
        pauseWithError(state, ctx, 'send_timeout',
          `Could not deliver turn ${state.pending && state.pending.turn} to ${label(op.agent)} within ${Math.round(c.sendTimeoutMs / 1000)}s`);
        return;
      }
      if (op.kind === 'await' && c.nudgeAfterMs > 0 && idle > c.nudgeAfterMs && (state.nudges || 0) < c.maxNudges) {
        startNudge(state, ctx, op.agent, false);
        cancelBoth(state, ctx);
        armCurrentOp(state, ctx);
        return;
      }
      if (op.kind === 'await' && idle > c.responseTimeoutMs) {
        const tried = state.nudges ? ` (after ${state.nudges} nudge${state.nudges > 1 ? 's' : ''})` : '';
        pauseWithError(state, ctx, 'timeout',
          `No response progress from ${label(op.agent)} for ${Math.round(idle / 1000)}s${tried}. ` +
          `Check its tab, then press NUDGE or RESUME.`);
        return;
      }
      if (op.kind !== 'send' && idle > c.responseTimeoutMs) {
        stop(state, ctx, `No response progress from ${label(op.agent)} for ${Math.round(idle / 1000)}s`, { code: 'timeout' });
        return;
      }
      if (op.kind !== 'send' && now - op.startedAt > c.maxResponseMs) {
        stop(state, ctx, `${label(op.agent)}'s response exceeded ${Math.round(c.maxResponseMs / 60000)} minutes`, { code: 'timeout' });
        return;
      }
      // Wake the content script (timers in background tabs are throttled) and verify it still runs the op.
      ctx.effects.push({ kind: 'poke', agent: op.agent, tabId: state.tabs[op.agent].tabId, opId: op.id });
    },
  };

  /** Returns false (and pauses) if the tab left the conversation it was bound to. */
  function checkConversation(state, ctx, agent, url) {
    if (!url) return true;
    const t = state.tabs[agent];
    if (!isChatGptUrl(url)) {
      if (state.status === 'running') pauseWithError(state, ctx, 'navigated', `${label(agent)}'s tab left ChatGPT`);
      return false;
    }
    const id = conversationIdFromUrl(url);
    if (!t.conversationId) {
      if (id) {
        t.conversationId = id;
        log(ctx, 'info', `${label(agent)} conversation id: ${id}`);
      }
      return true;
    }
    if (id !== t.conversationId) {
      if (state.status === 'running') {
        pauseWithError(state, ctx, 'navigated',
          `${label(agent)}'s tab navigated to a different conversation. Return to the original conversation and press RESUME.`);
      }
      return false;
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Dispatcher and effects
  // ---------------------------------------------------------------------------

  let chain = Promise.resolve();

  /** Serialised event processing. Resolves with the handler's reply. */
  function dispatch(event) {
    const run = chain.then(async () => {
      const state = await S.loadState();
      const ctx = makeCtx();
      const handler = handlers[event.type];
      if (!handler) return { reply: { ok: false, error: 'Unknown event ' + event.type }, effects: [] };
      handler(state, event, ctx);
      await S.saveState(state);
      S.appendLogs(ctx.logs);
      return { reply: ctx.reply, effects: ctx.effects };
    });
    chain = run.catch((err) => console.error('[AgentBridge] dispatch failed', event.type, err));
    return run.then(
      (r) => {
        runEffects(r.effects); // after the state is persisted; deliberately not part of the chain
        return r.reply;
      },
      (err) => ({ ok: false, error: String((err && err.message) || err) })
    );
  }

  async function runEffects(effects) {
    for (const e of effects) {
      try {
        if (e.kind === 'cmd') await sendCommand(e);
        else if (e.kind === 'cancel') await chrome.tabs.sendMessage(e.tabId, { type: 'AB_CANCEL' }).catch(() => {});
        else if (e.kind === 'alarm') {
          if (e.on) await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
          else await chrome.alarms.clear(ALARM_NAME);
        } else if (e.kind === 'poke') await poke(e);
      } catch (err) {
        console.warn('[AgentBridge] effect failed', e.kind, err);
      }
    }
  }

  async function sendCommand(e) {
    try {
      const r = await chrome.tabs.sendMessage(e.tabId, e.msg);
      if (!r || !r.ok) throw new Error((r && r.error) || 'no acknowledgement');
    } catch (err) {
      dispatch({ type: 'CMD_FAILED', opId: e.msg.opId, agent: e.agent, error: String((err && err.message) || err) });
      // A freshly injected content script announces itself (CS_READY), which re-arms the op.
      await ensureContentScript(e.tabId).catch(() => {});
    }
  }

  async function poke(e) {
    let r = null;
    try {
      r = await chrome.tabs.sendMessage(e.tabId, { type: 'AB_POKE' });
    } catch (_) {
      await ensureContentScript(e.tabId).catch(() => {});
      return;
    }
    if (r && r.opId !== e.opId) dispatch({ type: 'CS_OP_LOST', opId: e.opId });
  }

  async function ping(tabId) {
    try {
      const r = await chrome.tabs.sendMessage(tabId, { type: 'AB_PING' });
      return r && r.ok ? r : null;
    } catch (_) {
      return null;
    }
  }

  /** Make sure our content script runs in the tab (tabs opened before install need injection). */
  async function ensureContentScript(tabId) {
    let r = await ping(tabId);
    if (r) return r;
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/hashing.js', 'src/chatgpt-adapter.js', 'src/content.js'],
    });
    for (let i = 0; i < 15 && !r; i++) {
      await new Promise((res) => setTimeout(res, 200));
      r = await ping(tabId);
    }
    if (!r) throw new Error('content script did not respond');
    return r;
  }

  async function tabHealth(tabId) {
    if (tabId == null) return { exists: false };
    try {
      const t = await chrome.tabs.get(tabId);
      return { exists: true, discarded: !!t.discarded, url: t.url };
    } catch (_) {
      return { exists: false };
    }
  }

  root.AgentBridge = Object.freeze({
    ALARM_NAME, dispatch, ensureContentScript, tabHealth, isChatGptUrl, conversationIdFromUrl,
    // exported for tests
    _handlers: handlers, _buildEnvelope: buildEnvelope,
  });
})(globalThis);
