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

test('an orphaned page reports the lost context once as a warning and logs no error', () => {
  const { lines, warnings, sandbox } = bootOrphaned();
  const notices = warnings.filter((line) => line.includes('The extension context is gone'));
  assert.equal(notices.length, 1, `expected exactly one orphaned-context warning, got: ${JSON.stringify(warnings)}`);
  // The failures that orphaning causes (a missing `storage`, a TypeError on load) are the expected
  // shape of a dead context, not errors for the reader to chase.
  assert.deepEqual(lines, [], `an orphaned page must not log errors, got: ${JSON.stringify(lines)}`);
  assert.equal(sandbox.__shellbridgeContent, undefined, 'a dead instance must not stay registered');
});
