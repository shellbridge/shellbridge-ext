const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BACKGROUND_JS = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
// Firefox loads protocol.js as a background script before background.js; Chrome's importScripts does the same job.
const PROTOCOL_JS = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'protocol.js'), 'utf8');
const LOG_JS = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'log.js'), 'utf8');
const DAY_MS = 24 * 60 * 60 * 1000;

// Objects created inside the vm context have another realm's prototypes, so deepStrictEqual would reject
// them; copying through JSON gives plain objects that compare by value.
const plain = (value) => JSON.parse(JSON.stringify(value));

// A stand-in for the port runtime.connectNative returns. The test plays the host: reply() delivers a
// message from the host, close() ends the connection the way the browser does when the host exits.
function fakePort(name) {
  const port = {
    name,
    sent: [],
    closed: false,
    messageListeners: [],
    disconnectListeners: [],
    postMessage(message) {
      if (port.closed) throw new Error('Attempt to postMessage on disconnected port');
      port.sent.push(plain(message));
    },
    onMessage: { addListener: (fn) => port.messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => port.disconnectListeners.push(fn) },
    reply(message) {
      for (const fn of port.messageListeners) fn(message);
    },
    close(detail) {
      port.closed = true;
      const closed = detail ? { error: { message: detail } } : {};
      for (const fn of port.disconnectListeners) fn(closed);
    },
  };
  return port;
}

// `stored` is the contents of storage.local; `writes` records every set call.
// `tabGet` replaces tabs.get; `logLines`, when given, turns the error channel back on and collects it.
function boot({ stored = {}, writes = [], tabGet = async () => null, logLines = null } = {}) {
  const ports = [];
  const timers = [];
  let platformInfoCalls = 0;
  let onMessage = null;
  const readStored = async (defaults) => {
    const out = {};
    for (const key of Object.keys(defaults)) out[key] = key in stored ? stored[key] : defaults[key];
    return out;
  };
  const sandbox = {
    console: logLines ? { error: (...args) => logLines.push(args.map(String).join(' ')) } : console,
    URL,
    setInterval(fn, ms) {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearInterval(timer) {
      if (timer) timer.cleared = true;
    },
    chrome: {
      runtime: {
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener: (fn) => { onMessage = fn; } },
        getPlatformInfo: async () => { platformInfoCalls += 1; return {}; },
        connectNative(name) {
          const port = fakePort(name);
          ports.push(port);
          return port;
        },
      },
      storage: {
        local: {
          get: readStored,
          set: async (values) => {
            writes.push(plain(values));
            Object.assign(stored, plain(values));
          },
        },
      },
      tabs: { get: tabGet, query: async () => [], sendMessage: async () => ({}) },
      scripting: { executeScript: async () => {} },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(LOG_JS, sandbox);
  // These tests drive failure paths on purpose; the extension's error channel would only add noise.
  sandbox.ShellBridgeLog.setEnabled(Boolean(logLines));
  vm.runInContext(PROTOCOL_JS, sandbox);
  vm.runInContext(BACKGROUND_JS, sandbox);
  // Returns the response promise; the listener answers through sendResponse.
  const send = (message) => new Promise((resolve) => onMessage(message, {}, (response) => resolve(plain(response))));
  return { ports, send, timers, platformInfoCalls: () => platformInfoCalls, stored, writes };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('ENSURE_CONTENT treats a tab with no readable URL as unsupported without logging a failure', async () => {
  for (const url of [undefined, '']) {
    const logLines = [];
    const { send } = boot({ tabGet: async () => ({ id: 7, url }), logLines });
    const response = await send({ type: 'ENSURE_CONTENT', tabId: 7 });
    assert.deepEqual(response, { ok: false, status: 'unsupported' });
    assert.deepEqual(logLines, [], `no failure line expected for url ${JSON.stringify(url)}`);
  }
});

test('ENSURE_CONTENT still logs a URL that is present but malformed', async () => {
  const logLines = [];
  const { send } = boot({ tabGet: async () => ({ id: 7, url: 'not a url' }), logLines });
  const response = await send({ type: 'ENSURE_CONTENT', tabId: 7 });
  assert.deepEqual(response, { ok: false, status: 'unsupported' });
  assert.equal(logLines.length, 1);
  assert.match(logLines[0], /A tab URL could not be parsed/);
});

test('TEST_HEALTH connects to the native host and returns its health reply', async () => {
  const { ports, send } = boot();
  const response = send({ type: 'TEST_HEALTH' });
  assert.equal(ports.length, 1);
  assert.equal(ports[0].name, 'com.shellbridge.host');
  assert.deepEqual(ports[0].sent, [{ req_id: '1', type: 'HEALTH' }]);

  ports[0].reply({ req_id: '1', status: 200, body: { workspace: '/home/me' } });
  assert.deepEqual(await response, { ok: true, health: { workspace: '/home/me' } });
});

test('one port serves every request', async () => {
  const { ports, send } = boot();
  const first = send({ type: 'TEST_HEALTH' });
  const second = send({ type: 'ACTIVATE_LICENSE', key: 'K' });
  assert.equal(ports.length, 1, 'the second request must reuse the open port');
  ports[0].reply({ req_id: '1', status: 200, body: {} });
  ports[0].reply({ req_id: '2', status: 200, body: { license: { valid: true } } });
  await first;
  assert.deepEqual(await second, { ok: true, license: { valid: true } });
});

test('replies are routed by req_id when the host answers out of order', async () => {
  const { ports, send } = boot();
  const exec = send({ type: 'EXEC_SHELL', cmd: 'sleep 20', cwd: '.', provider: 'gemini' });
  const health = send({ type: 'TEST_HEALTH' });
  assert.deepEqual(ports[0].sent.map((m) => m.type), ['EXEC', 'HEALTH']);

  ports[0].reply({ req_id: '2', status: 200, body: { workspace: 'w' } });
  assert.deepEqual(await health, { ok: true, health: { workspace: 'w' } });

  ports[0].reply({ req_id: '1', status: 200, body: { status: 'executed', output: 'done' } });
  assert.deepEqual(await exec, { ok: true, result: { status: 'executed', output: 'done' } });
});

test('EXEC_SHELL sends the command fields the host expects', async () => {
  const { ports, send } = boot();
  send({
    type: 'EXEC_SHELL',
    cmd: 'ls',
    provider: 'chatgpt',
    approval_id: 'a1',
    conversation_id: 'c1',
    whitelist_cwd: true,
  });
  assert.deepEqual(ports[0].sent[0], {
    req_id: '1',
    type: 'EXEC',
    cmd: 'ls',
    cwd: '.',
    provider: 'chatgpt',
    approval_id: 'a1',
    conversation_id: 'c1',
    whitelist_cwd: true,
    whitelist_paths: [],
  });
});

test('the EXEC frame carries the stored whitelist paths', async () => {
  const now = Date.now();
  const { ports, send } = boot({
    stored: { whitelist: [{ path: '/home/me/a', addedAt: now, lastUsedAt: now }] },
  });
  await settle();
  send({ type: 'EXEC_SHELL', cmd: 'ls', cwd: '/home/me/a/src' });
  assert.deepEqual(ports[0].sent[0].whitelist_paths, ['/home/me/a']);
});

test('startup drops whitelist entries unused for more than 15 days and persists the change', async () => {
  const now = Date.now();
  const writes = [];
  const stored = {
    whitelist: [
      { path: '/home/me/recent', addedAt: now, lastUsedAt: now - 14 * DAY_MS },
      { path: '/home/me/stale', addedAt: now, lastUsedAt: now - 16 * DAY_MS },
    ],
  };
  const { send, ports } = boot({ stored, writes });
  await settle();
  assert.deepEqual(plain(stored.whitelist).map((e) => e.path), ['/home/me/recent']);
  assert.equal(writes.length, 1);

  const list = await send({ type: 'WHITELIST_LIST' });
  assert.deepEqual(list.whitelist.map((e) => e.path), ['/home/me/recent']);
  assert.equal(ports.length, 0, 'managing the whitelist never starts the host');
});

test('an EXEC prunes stale entries before sending the paths to the host', async () => {
  const now = Date.now();
  const { ports, send } = boot({
    stored: { whitelist: [{ path: '/home/me/stale', addedAt: now, lastUsedAt: now - 20 * DAY_MS }] },
  });
  await settle();
  send({ type: 'EXEC_SHELL', cmd: 'ls', cwd: '.' });
  assert.deepEqual(ports[0].sent[0].whitelist_paths, []);
});

test('WHITELIST_ADD stores an absolute path with its timestamps', async () => {
  const { send, stored } = boot();
  await settle();
  const before = Date.now();
  const response = await send({ type: 'WHITELIST_ADD', path: ' /home/me/projects ' });
  assert.equal(response.ok, true);
  assert.equal(response.whitelist.length, 1);
  const [entry] = response.whitelist;
  assert.equal(entry.path, '/home/me/projects');
  assert.ok(entry.addedAt >= before && entry.lastUsedAt >= before);
  assert.deepEqual(stored.whitelist, response.whitelist);
});

test('WHITELIST_ADD accepts Windows drive and UNC paths and rejects relative ones', async () => {
  const { send, stored } = boot();
  await settle();
  assert.equal((await send({ type: 'WHITELIST_ADD', path: 'C:\\Projects' })).ok, true);
  assert.equal((await send({ type: 'WHITELIST_ADD', path: '\\\\server\\share' })).ok, true);
  const rejected = await send({ type: 'WHITELIST_ADD', path: 'relative/dir' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /absolute path/);
  assert.deepEqual(stored.whitelist.map((e) => e.path), ['C:\\Projects', '\\\\server\\share']);
});

test('WHITELIST_REMOVE drops the named path and keeps the rest', async () => {
  const now = Date.now();
  const { send, stored } = boot({
    stored: {
      whitelist: [
        { path: '/home/me/a', addedAt: now, lastUsedAt: now },
        { path: '/home/me/b', addedAt: now, lastUsedAt: now },
      ],
    },
  });
  await settle();
  const response = await send({ type: 'WHITELIST_REMOVE', path: '/home/me/a' });
  assert.deepEqual(response.whitelist.map((e) => e.path), ['/home/me/b']);
  assert.deepEqual(stored.whitelist.map((e) => e.path), ['/home/me/b']);
});

test('a whitelist_hit in the reply refreshes that path lastUsedAt', async () => {
  const now = Date.now();
  const stale = now - 5 * DAY_MS;
  const { ports, send, stored } = boot({
    stored: { whitelist: [{ path: '/home/me/a', addedAt: stale, lastUsedAt: stale }] },
  });
  await settle();
  const response = send({ type: 'EXEC_SHELL', cmd: 'ls', cwd: '/home/me/a' });
  ports[0].reply({ req_id: '1', status: 200, body: { status: 'executed', exit_code: 0, whitelist_hit: '/home/me/a' } });
  assert.equal((await response).ok, true);
  assert.ok(stored.whitelist[0].lastUsedAt >= now, 'the hit must count as use');
  assert.equal(stored.whitelist[0].addedAt, stale);
});

test('an older daemon that sends no whitelist_hit leaves lastUsedAt alone', async () => {
  const stale = Date.now() - 5 * DAY_MS;
  const writes = [];
  const { ports, send } = boot({
    stored: { whitelist: [{ path: '/home/me/a', addedAt: stale, lastUsedAt: stale }] },
    writes,
  });
  await settle();
  const writesBefore = writes.length;
  const response = send({ type: 'EXEC_SHELL', cmd: 'ls', cwd: '/home/me/a' });
  ports[0].reply({ req_id: '1', status: 200, body: { status: 'executed', exit_code: 0 } });
  await response;
  assert.equal(writes.length, writesBefore, 'nothing was written');
});

test('approving with whitelist_cwd stores the resolved cwd the daemon reported', async () => {
  const { ports, send, stored } = boot();
  await settle();
  const response = send({
    type: 'EXEC_SHELL',
    cmd: 'ls',
    cwd: 'src',
    approval_id: 'a1',
    whitelist_cwd: true,
    resolved_cwd: '/home/me/project/src',
  });
  ports[0].reply({ req_id: '1', status: 200, body: { status: 'executed', exit_code: 0 } });
  await response;
  assert.deepEqual(stored.whitelist.map((e) => e.path), ['/home/me/project/src']);
});

test('approving once, without whitelisting, stores nothing', async () => {
  const { ports, send, stored } = boot();
  await settle();
  const response = send({
    type: 'EXEC_SHELL',
    cmd: 'ls',
    approval_id: 'a1',
    whitelist_cwd: false,
    resolved_cwd: '/home/me/project',
  });
  ports[0].reply({ req_id: '1', status: 200, body: { status: 'executed', exit_code: 0 } });
  await response;
  assert.equal(stored.whitelist, undefined);
});

test('a failed approval does not whitelist its path', async () => {
  const { ports, send, stored } = boot();
  await settle();
  const response = send({
    type: 'EXEC_SHELL',
    cmd: 'ls',
    whitelist_cwd: true,
    resolved_cwd: '/home/me/project',
  });
  ports[0].reply({ req_id: '1', status: 500, body: { error: 'boom' } });
  await response;
  assert.equal(stored.whitelist, undefined);
});

test('a 402 from the host becomes license_required', async () => {
  const { ports, send } = boot();
  const response = send({ type: 'EXEC_SHELL', cmd: 'ls', provider: 'claude' });
  ports[0].reply({ req_id: '1', status: 402, body: { error: 'license' } });
  const result = await response;
  assert.equal(result.ok, false);
  assert.equal(result.status, 'license_required');
});

test('other host errors surface the error text from the body', async () => {
  const { ports, send } = boot();
  const response = send({ type: 'ACTIVATE_LICENSE', key: 'bad' });
  ports[0].reply({ req_id: '1', status: 400, body: { error: 'invalid license key' } });
  assert.deepEqual(await response, { ok: false, error: 'invalid license key' });
});

test('ACTIVATE_LICENSE trims the key before sending it', async () => {
  const { ports, send } = boot();
  send({ type: 'ACTIVATE_LICENSE', key: '  KEY-1  ' });
  assert.deepEqual(ports[0].sent[0], { req_id: '1', type: 'LICENSE', key: 'KEY-1' });
});

test('a disconnect rejects every request in flight with the reason', async () => {
  const { ports, send } = boot();
  const exec = send({ type: 'EXEC_SHELL', cmd: 'sleep 20' });
  const health = send({ type: 'TEST_HEALTH' });
  ports[0].close('native host has exited');

  const [execResult, healthResult] = await Promise.all([exec, health]);
  assert.equal(execResult.ok, false);
  assert.match(execResult.error, /native host has exited/);
  assert.equal(healthResult.ok, false);
});

test('the next request after a disconnect starts the host again', async () => {
  const { ports, send } = boot();
  const first = send({ type: 'TEST_HEALTH' });
  ports[0].close();
  assert.equal((await first).ok, false);

  const second = send({ type: 'TEST_HEALTH' });
  assert.equal(ports.length, 2, 'a closed port must be replaced on demand');
  ports[1].reply({ req_id: '2', status: 200, body: { workspace: 'w' } });
  assert.deepEqual(await second, { ok: true, health: { workspace: 'w' } });
});

test('a reply for an unknown req_id is ignored', async () => {
  const { ports, send } = boot();
  const response = send({ type: 'TEST_HEALTH' });
  ports[0].reply({ req_id: 'nope', status: 200, body: {} });
  ports[0].reply({ req_id: '1', status: 200, body: { workspace: 'w' } });
  assert.deepEqual(await response, { ok: true, health: { workspace: 'w' } });
});

test('an unknown message type gets an error and opens no port', async () => {
  const { ports, send } = boot();
  assert.deepEqual(await send({ type: 'SET_STATE' }), { ok: false, error: 'Unknown message type' });
  await settle();
  assert.equal(ports.length, 0);
});

test('the background script makes no HTTP requests and carries no token', () => {
  assert.doesNotMatch(BACKGROUND_JS, /\bfetch\(/);
  assert.doesNotMatch(BACKGROUND_JS, /127\.0\.0\.1|43110|X-ShellBridge-Token|daemonUrl/);
});

test('a pending request keeps the event page awake until its reply arrives', async () => {
  const { ports, send, timers, platformInfoCalls } = boot();
  const response = send({ type: 'TEST_HEALTH' });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 20000);
  timers[0].fn();
  await settle();
  assert.equal(platformInfoCalls(), 1);
  ports[0].reply({ req_id: '1', status: 200, body: {} });
  await response;
  assert.equal(timers[0].cleared, true);
});

test('EXEC_SHELL forwards the call id and the per-call timeout', () => {
  const { ports, send } = boot();
  send({ type: 'EXEC_SHELL', id: 'e1', cmd: 'sleep 30', cwd: '.', provider: 'claude', conversation_id: 'c1', timeout: 60 });
  assert.equal(ports[0].sent[0].id, 'e1');
  assert.equal(ports[0].sent[0].timeout, 60);
});

test('GOAL_SET, GOAL_CLEAR and GOAL_GET send goal frames and answer with the host body', async () => {
  const { ports, send } = boot();

  const set = send({ type: 'GOAL_SET', conversation_id: 'c1', goal: 'ship it' });
  assert.deepEqual(ports[0].sent[0], { req_id: '1', type: 'GOAL_SET', conversation_id: 'c1', goal: 'ship it' });
  ports[0].reply({ req_id: '1', status: 200, body: { status: 'goal_set', goal: 'ship it' } });
  assert.deepEqual(await set, { ok: true, goal: 'ship it' });

  const get = send({ type: 'GOAL_GET', conversation_id: 'c1' });
  assert.deepEqual(ports[0].sent[1], { req_id: '2', type: 'GOAL_GET', conversation_id: 'c1' });
  ports[0].reply({ req_id: '2', status: 200, body: { status: 'ok', goal: 'ship it', set: true } });
  assert.deepEqual(await get, { ok: true, goal: 'ship it', set: true });

  const clear = send({ type: 'GOAL_CLEAR', conversation_id: 'c1' });
  assert.deepEqual(ports[0].sent[2], { req_id: '3', type: 'GOAL_CLEAR', conversation_id: 'c1' });
  ports[0].reply({ req_id: '3', status: 200, body: { status: 'goal_cleared' } });
  assert.deepEqual(await clear, { ok: true });
});

test('a goal refused by the host surfaces its error text', async () => {
  const { ports, send } = boot();
  const set = send({ type: 'GOAL_SET', conversation_id: 'c1', goal: '' });
  ports[0].reply({ req_id: '1', status: 400, body: { status: 'error', error: 'goal is required' } });
  assert.deepEqual(await set, { ok: false, error: 'goal is required' });
});
