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
  const timers = [];
  const sandbox = {
    console: { error: (...args) => lines.push(args.map(String).join(' ')) },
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
  return { lines, sandbox };
}

test('an orphaned page reports the lost context once and releases without a second failure', () => {
  const { lines, sandbox } = bootOrphaned();
  assert.ok(
    lines.some((line) => line.includes('Registering listeners failed (orphaned context) on load')),
    `expected the orphaned-context line, got: ${JSON.stringify(lines)}`,
  );
  assert.ok(lines.some((line) => line.includes('The extension context is gone')));
  // The missing storage/runtime events are the expected shape of a dead context, not a failure.
  assert.deepEqual(lines.filter((line) => line.includes('Removing listeners during release failed')), []);
  assert.equal(sandbox.__shellbridgeContent, undefined, 'a dead instance must not stay registered');
});
