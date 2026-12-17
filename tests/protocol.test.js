const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseShellCall,
  isPlaceholder,
  signatureOf,
  environmentBlock,
  appendEnvironment,
} = require('../adapters/protocol.js');

test('parseShellCall reads a plain call', () => {
  const call = parseShellCall('<shell_call cwd=".">ls -la</shell_call>');
  assert.deepEqual({ cwd: call.cwd, cmd: call.cmd }, { cwd: '.', cmd: 'ls -la' });
});

test('parseShellCall finds a call inside a fenced block', () => {
  const text = '```xml\n<shell_call cwd="/tmp">pwd</shell_call>\n```';
  const call = parseShellCall(text);
  assert.equal(call.cmd, 'pwd');
  assert.equal(call.cwd, '/tmp');
});

test('parseShellCall tolerates reordered and extra attributes', () => {
  const call = parseShellCall('<shell_call id="7" CWD=\'src\' foo=bar>ls</shell_call>');
  assert.equal(call.cwd, 'src');
  assert.equal(call.cmd, 'ls');
});

test('parseShellCall accepts an uppercase tag', () => {
  const call = parseShellCall('<SHELL_CALL cwd="x">echo hi</SHELL_CALL>');
  assert.equal(call.cwd, 'x');
  assert.equal(call.cmd, 'echo hi');
});

test('parseShellCall treats a missing cwd as the workspace root', () => {
  const call = parseShellCall('<shell_call>ls -la</shell_call>');
  assert.equal(call.cwd, '.');
});

test('parseShellCall treats an empty cwd as the workspace root', () => {
  const call = parseShellCall('<shell_call cwd="">ls -la</shell_call>');
  assert.equal(call.cwd, '.');
  const single = parseShellCall("<shell_call cwd='  '>ls</shell_call>");
  assert.equal(single.cwd, '.');
});

test('parseShellCall keeps multi-line bodies and inner backticks', () => {
  const body = 'for f in *; do\n  echo "`> $f`"\ndone\n';
  const call = parseShellCall(`<shell_call cwd=".">${body}</shell_call>`);
  assert.equal(call.cmd, body.trim());
});

test('parseShellCall trims trailing whitespace', () => {
  const call = parseShellCall('<shell_call cwd=".">ls\n\n</shell_call>');
  assert.equal(call.cmd, 'ls');
});

test('parseShellCall returns null for an incomplete call', () => {
  assert.equal(parseShellCall('<shell_call cwd=".">ls -la'), null);
  assert.equal(parseShellCall('prose only, no tag'), null);
  assert.equal(parseShellCall(''), null);
});

test('isPlaceholder rejects the bootstrap example and accepts a real command', () => {
  assert.equal(isPlaceholder(parseShellCall('<shell_call cwd=".">command here</shell_call>')), true);
  assert.equal(isPlaceholder(parseShellCall('<shell_call cwd=".">ls -la</shell_call>')), false);
  assert.equal(isPlaceholder('command here'), true);
  assert.equal(isPlaceholder({ cmd: 'composer here' }), false);
});

test('signatureOf is stable for identical input', () => {
  const a = signatureOf('https://gemini.google.com/app/1', 2, 0, 'ls -la', '.');
  const b = signatureOf('https://gemini.google.com/app/1', 2, 0, 'ls -la', '.');
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{8}$/);
});

test('signatureOf separates by response index, ordinal and conversation', () => {
  const base = signatureOf('https://gemini.google.com/app/1', 2, 0, 'ls -la', '.');
  assert.notEqual(base, signatureOf('https://gemini.google.com/app/1', 3, 0, 'ls -la', '.'));
  assert.notEqual(base, signatureOf('https://gemini.google.com/app/1', 2, 1, 'ls -la', '.'));
  assert.notEqual(base, signatureOf('https://gemini.google.com/app/2', 2, 0, 'ls -la', '.'));
  assert.notEqual(base, signatureOf('https://gemini.google.com/app/1', 2, 0, 'ls', '.'));
});

const HEALTH = {
  ok: true,
  os: 'windows',
  arch: 'amd64',
  shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  user: 'alice',
  workspace: '/home/alice/project',
};

test('environmentBlock reports the OS, shell, workspace and user', () => {
  const block = environmentBlock(HEALTH);
  assert.match(block, /^<environment>\n/);
  assert.match(block, /\n<\/environment>$/);
  assert.match(block, /- OS: windows \(amd64\)/);
  assert.match(block, /- Shell: C:\\Program Files\\PowerShell\\7\\pwsh\.exe/);
  assert.match(block, /- Working directory: \/home\/alice\/project/);
  assert.match(block, /- User: alice/);
});

test('environmentBlock omits values the daemon did not report', () => {
  const block = environmentBlock({ ok: true, os: 'linux', workspace: '/srv/app' });
  assert.match(block, /- OS: linux\n/);
  assert.doesNotMatch(block, /Shell:|User:|\(undefined\)/);
});

test('environmentBlock is empty when the daemon is unreachable', () => {
  assert.equal(environmentBlock(undefined), '');
  assert.equal(environmentBlock({ ok: false, error: 'unreachable' }), '');
});

test('appendEnvironment adds the block after the prompt', () => {
  const prompt = appendEnvironment('base prompt', HEALTH);
  assert.ok(prompt.startsWith('base prompt\n\n<environment>\n'));
  assert.match(prompt, /- User: alice/);
  assert.match(prompt, /- Working directory: \/home\/alice\/project/);
});

test('appendEnvironment sends the bare prompt without a daemon', () => {
  assert.equal(appendEnvironment('base prompt', null), 'base prompt');
  assert.equal(appendEnvironment('base prompt', { ok: false }), 'base prompt');
});

// Firefox content scripts see `window` and `globalThis` as different objects, and
// base.js reads the protocol from `window`. The browser global must therefore be
// `window`, not `globalThis`.
test('protocol.js publishes on window when window and globalThis differ', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const globalScope = {};
  const windowScope = {};
  const sandbox = { window: windowScope, globalThis: globalScope };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'adapters', 'protocol.js'), 'utf8'), sandbox);
  assert.equal(typeof windowScope.ShellBridgeProtocol, 'object');
  assert.equal(globalScope.ShellBridgeProtocol, undefined);
});
