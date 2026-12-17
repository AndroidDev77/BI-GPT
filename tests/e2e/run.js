/*
 * End-to-end test (dev only; not part of the extension). Loads the unpacked extension in
 * Chromium via Playwright and routes https://chatgpt.com/c/aaa and /c/bbb to mock ChatGPT pages.
 * Variants: "new" (2026 transcript markup, turn-state attribute, no stop button),
 * "turn" (data-turn + ProseMirror), "role" (data-message-author-role + textarea).
 * Usage: npm i playwright && node tests/e2e/run.js
 * Env: VA / VB (variants), MAXTURNS, FINISH (B emits <FINISHED> on that reply), SPEED (ms per
 * streamed chunk), PAUSE_AT (pause+resume at that turn), RELOAD, DIAG.
 */
const { chromium } = require('playwright');
const fs = require('fs'); const path = require('path');
const EXT = path.resolve(__dirname, '..', '..');
const tpl = fs.readFileSync(path.join(__dirname, 'mock-chatgpt.html'), 'utf8');
function page(agent, variant, finish) {
  const comp = variant !== 'role'
    ? (variant === 'new' ? '<div contenteditable="true" role="textbox" class="ProseMirror" aria-label="Work with ChatGPT"><p><br></p></div>' : '<div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>')
    : '<textarea aria-label="Ask ChatGPT" rows="1"></textarea>';
  return tpl.replace('(window.__speed||150)', process.env.SPEED || '150').replace('COMPOSER', comp).replace('MOCK_TITLE', 'Mock ' + agent).replace('MOCK_AGENT', agent)
    .replace('MOCK_VARIANT', variant).replace('MOCK_FINISH', String(finish))
    .replace('MOCK_STALL', (agent === 'AgentB' && process.env.STALL_B) || '-1');
}
(async () => {
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(require('os').tmpdir(), 'agent-bridge-')), {
    channel: 'chromium', headless: true, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  await ctx.route('https://chatgpt.com/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.startsWith('/c/a')) return route.fulfill({ contentType: 'text/html', body: page('AgentA', process.env.VA || 'new', 99) });
    if (u.pathname.startsWith('/c/b')) return route.fulfill({ contentType: 'text/html', body: page('AgentB', process.env.VB || 'turn', +process.env.FINISH || 4) });
    return route.fulfill({ status: 404, body: '' });
  });
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const extId = sw.url().split('/')[2];
  const pa = await ctx.newPage(); await pa.goto('https://chatgpt.com/c/aaa');
  const pb = await ctx.newPage(); await pb.goto('https://chatgpt.com/c/bbb');
  const ui = await ctx.newPage(); await ui.goto(`chrome-extension://${extId}/src/popup/popup.html?full=1`);
  await ui.waitForTimeout(800);
  const opts = await ui.$$eval('#tabA option', os => os.map(o => [o.value, o.textContent]));
  console.log('tabs:', opts);
  const a = opts.find(o => o[1].includes('Mock AgentA'))[0], b = opts.find(o => o[1].includes('Mock AgentB'))[0];
  await ui.selectOption('#tabA', a); await ui.selectOption('#tabB', b);
  await ui.fill('#maxTurns', process.env.MAXTURNS || '10'); await ui.fill('#delayMs', '200'); await ui.click('details summary'); await ui.fill('#stabilizationMs', '600'); if (process.env.NUDGE_SEC) await ui.fill('#nudgeAfterSec', process.env.NUDGE_SEC); if (process.env.TIMEOUT_SEC) await ui.fill('#responseTimeoutSec', process.env.TIMEOUT_SEC); await ui.selectOption('#tabA', a); await ui.selectOption('#tabB', b);
  if (process.env.DIAG) { await ui.click('#diagnose'); await ui.waitForTimeout(1500); }
  await ui.click('#start');
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    await ui.waitForTimeout(1000);
    const st = await ui.textContent('#statusBadge');
    if (process.env.PAUSE_AT && !global.paused && (await ui.textContent('#stTurn')).startsWith(process.env.PAUSE_AT)) {
      global.paused = true; await ui.click('#pause'); await ui.waitForTimeout(3000);
      if (process.env.RELOAD) { await pb.reload(); await pa.reload(); await ui.waitForTimeout(2000); }
      await ui.click('#resume');
    }
    if (process.env.NOTE_AT && !global.noteSent) {
      const turn = await ui.textContent('#stTurn'), phase = await ui.textContent('#stPhase');
      const ready = turn.startsWith(process.env.NOTE_AT + ' ') && (process.env.NOTE_MODE !== 'now' || phase.includes('generating'));
      if (ready) {
        global.noteSent = true;
        await ui.fill('#opText', 'Operator note: keep it short.');
        await ui.click(process.env.NOTE_MODE === 'now' ? '#opNow' : '#opNext');
        console.log(`note sent (${process.env.NOTE_MODE || 'next'}) at turn ${turn}, phase "${phase}"; error: ${JSON.stringify(await ui.textContent('#actionError'))}`);
      }
    }
    if (st === 'paused' && process.env.NUDGE_CLICK && !global.nudged) {
      global.nudged = true; await ui.click('#nudge'); console.log('clicked NUDGE while paused; error: ' + JSON.stringify(await ui.textContent('#actionError'))); continue;
    }
    if (st === 'stopped' || (st === 'paused' && !process.env.PAUSE_AT)) break;
  }
  console.log('STATUS:', await ui.textContent('#stStatus'), '| turn', await ui.textContent('#stTurn'), '| err', await ui.textContent('#stError'));
  console.log('--- LOG ---\n' + (await ui.$$eval('#log div', ds => ds.map(d => d.textContent).join('\n'))));
  const ua = await pa.evaluate(() => window.__userMessages), ub = await pb.evaluate(() => window.__userMessages);
  console.log('A received', ua.length, 'B received', ub.length);
  console.log('B first message:\n' + ub[0]);
  const ids = [...ua, ...ub].map(m => (/(?:id="|redo request )(ab-[a-z0-9]+)/.exec(m) || [])[1]);
  console.log('messages with note: A', ua.filter(m => m.includes('<OPERATOR_MESSAGE')).length, 'B', ub.filter(m => m.includes('<OPERATOR_MESSAGE')).length,
    '| stop clicks A', await pa.evaluate(() => window.__stopped || 0), 'B', await pb.evaluate(() => window.__stopped || 0));
  console.log('unique nonces', new Set(ids).size, 'of', ids.length);
  await ctx.close();
})().catch(e => { console.error(e); process.exit(1); });
