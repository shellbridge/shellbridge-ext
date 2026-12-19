const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BACKGROUND_JS = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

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

function boot() {
  const ports = [];
  const timers = [];
  let platformInfoCalls = 0;
  let onMessage = null;
  const sandbox = {
    console,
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
      storage: { local: { get: async () => ({}), set: async () => {} } },
      tabs: { get: async () => null, query: async () => [], sendMessage: async () => ({}) },
      scripting: { executeScript: async () => {} },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(BACKGROUND_JS, sandbox);
  // Returns the response promise; the listener answers through sendResponse.
  const send = (message) => new Promise((resolve) => onMessage(message, {}, (response) => resolve(plain(response))));
  return { ports, send, timers, platformInfoCalls: () => platformInfoCalls };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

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
  });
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
