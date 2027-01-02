const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
const CONTENT_JS = read('content.js');
const PROTOCOL_JS = read('adapters', 'protocol.js');
const LOG_JS = read('adapters', 'log.js');

// The panel's markup is never inspected here, so every DOM object is one permissive stand-in: any
// property reads as another stand-in, any call returns one, any write is accepted.
function stub() {
  return new Proxy(function stand() {}, {
    get(_target, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === 'isConnected') return true;
      if (key === 'then') return undefined;
      return stub();
    },
    set: () => true,
    apply: () => stub(),
  });
}

// Boots content.js in a page whose extension context is already orphaned: Chrome removes `storage`
// from the `chrome` object, so init() fails to register listeners and goes straight to markDead().
function bootOrphaned() {
  const lines = [];
  const warnings = [];
  const timers = [];
  const sandbox = {
    console: {
      error: (...args) => lines.push(args.map(String).join(' ')),
      warn: (...args) => warnings.push(args.map(String).join(' ')),
    },
    setInterval: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearInterval() {},
    setTimeout: () => ({}),
    clearTimeout() {},
    chrome: { runtime: {} },
    document: { getElementById: () => null, createElement: () => stub(), documentElement: stub(), visibilityState: 'visible' },
    ShellBridgeAdapter: stub(),
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(LOG_JS, sandbox);
  vm.runInContext(PROTOCOL_JS, sandbox);
  vm.runInContext(CONTENT_JS, sandbox);
  return { lines, warnings, sandbox };
}

// The composer belongs to the stop control while a reply generates, so a first
// prompt (panel Send, popup SEND_PROMPT, handoff) is refused rather than sent.
test('sendFirstPrompt is refused while the model is generating', () => {
  const body = CONTENT_JS.slice(
    CONTENT_JS.indexOf('async function sendFirstPrompt'),
    CONTENT_JS.indexOf("insertButton.addEventListener('click'"),
  );
  assert.ok(body.includes("if (adapter.isStreaming()) return { ok: false, error: 'LLM is still generating' };"));
  assert.ok(body.indexOf('adapter.isStreaming()') < body.indexOf('handoffUrl('), 'the refusal must precede any navigation');
});

// A delivery the adapter refuses because the reply is still generating is a wait:
// the attempt is handed back and the same message is retried later, never failed.
test('a busy delivery is waited out and its attempt handed back', () => {
  const body = CONTENT_JS.slice(
    CONTENT_JS.indexOf('async function deliveryRetryTick'),
    CONTENT_JS.indexOf('async function deliveryRetryTick') + 4000,
  );
  const busy = body.indexOf('if (sent.busy)');
  assert.ok(busy > 0, 'the retry tick must check the busy flag');
  const branch = body.slice(busy, body.indexOf('}', busy));
  assert.ok(branch.includes('entry.attempts -= 1'));
  assert.ok(branch.includes('scheduleDeliveryRetry'));
  assert.ok(body.indexOf('if (sent.busy)') < body.indexOf('pendingDeliveries.splice(index, 1)'), 'busy must be checked before the entry leaves the queue');
});

// Runs the real composer gate and update-check scheduler from content.js against a fake composer.
// Timers are queued and driven by hand so each tick is one deterministic step.
function loadUpdateCheck(replies) {
  const slice = (from, to) => {
    const start = CONTENT_JS.indexOf(from);
    const end = CONTENT_JS.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `content.js is missing the block from ${from}`);
    return CONTENT_JS.slice(start, end);
  };
  const gate = slice('  function composerReady() {', '  // Samples the newest reply');
  const scheduler = slice('  const UPDATE_CHECK_POLL_MS', '  // Stores the day of a sent update check');
  const timers = [];
  const remembered = [];
  const calls = [];
  const adapter = {
    composer: '',
    isStreaming: () => false,
    composerReady: () => true,
    draftText() { return this.composer; },
    getConversationId: () => 'chat-1',
    isFreshChat: () => false,
    getModelResponses: () => [{}, {}],
    // `replies` is consumed in order; a retryable entry is the swallowed submit that leaves the text behind.
    async insertAndSend(text) {
      calls.push(text);
      const reply = replies.shift();
      if (reply.leaveDraft) this.composer = text;
      else this.composer = '';
      return reply.result;
    },
  };
  const sandbox = {
    adapter,
    state: { enabled: true },
    dead: false,
    inFlight: false,
    deliveryBusy: false,
    pendingDeliveries: [],
    log: { error() {} },
    responseSettled: () => true,
    sendToChat: (text) => adapter.insertAndSend(text),
    rememberUpdateCheck: (day) => remembered.push(day),
    setTimeout: (fn) => timers.push(fn),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(gate, sandbox);
  vm.runInContext(scheduler, sandbox);
  const runTick = async () => {
    const tick = timers.shift();
    assert.ok(tick, 'a tick must be queued');
    await tick();
  };
  return { sandbox, adapter, timers, remembered, calls, runTick };
}

const SWALLOWED = { ok: false, error: 'Composer did not submit', retryable: true };
const SENT = { ok: true };

test('a swallowed update check re-sends its own leftover draft and is remembered', async () => {
  const text = 'Check for a newer ShellBridge version';
  const check = loadUpdateCheck([{ leaveDraft: true, result: SWALLOWED }, { result: SENT }]);
  check.sandbox.scheduleUpdateCheck(text, '2026-12-31', 1);
  await check.runTick();
  assert.equal(check.adapter.composer, text, 'the first send leaves its text in the composer');
  await check.runTick();
  assert.deepEqual(check.calls, [text, text], 'the second attempt must run over the leftover draft');
  assert.deepEqual(check.remembered, ['2026-12-31'], 'the check is remembered once it is sent');
});

test('a draft the user typed after a swallowed update check still blocks the send', async () => {
  const text = 'Check for a newer ShellBridge version';
  const check = loadUpdateCheck([{ leaveDraft: true, result: SWALLOWED }, { result: SENT }]);
  check.sandbox.scheduleUpdateCheck(text, '2026-12-31', 1);
  await check.runTick();
  check.adapter.composer = 'a question I am typing';
  await check.runTick();
  await check.runTick();
  assert.deepEqual(check.calls, [text], 'no second attempt may go over the user draft');
  assert.deepEqual(check.remembered, [], 'the check is not remembered while the user draft blocks it');
});

test('a foreign draft from the start blocks the update check', async () => {
  const check = loadUpdateCheck([{ result: SENT }]);
  check.adapter.composer = 'half a message';
  check.sandbox.scheduleUpdateCheck('Check for a newer ShellBridge version', '2026-12-31', 1);
  await check.runTick();
  await check.runTick();
  assert.deepEqual(check.calls, [], 'nothing is sent while the composer holds someone else\'s text');
  assert.deepEqual(check.remembered, []);
});

test('an orphaned page reports the lost context once as a warning and logs no error', () => {
  const { lines, warnings, sandbox } = bootOrphaned();
  const notices = warnings.filter((line) => line.includes('The extension context is gone'));
  assert.equal(notices.length, 1, `expected exactly one orphaned-context warning, got: ${JSON.stringify(warnings)}`);
  // The failures that orphaning causes (a missing `storage`, a TypeError on load) are the expected
  // shape of a dead context, not errors for the reader to chase.
  assert.deepEqual(lines, [], `an orphaned page must not log errors, got: ${JSON.stringify(lines)}`);
  assert.equal(sandbox.__shellbridgeContent, undefined, 'a dead instance must not stay registered');
});
