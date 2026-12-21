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

const CORE = require('../adapters/protocol.js');
const DAY = 24 * 60 * 60 * 1000;

test('resolveCorePrompt returns the stored prompt, or the default when none is usable', () => {
  assert.equal(CORE.resolveCorePrompt('custom <shell_call cwd=".">x</shell_call>'), 'custom <shell_call cwd=".">x</shell_call>');
  assert.equal(CORE.resolveCorePrompt(undefined), CORE.DEFAULT_CORE_PROMPT);
  assert.equal(CORE.resolveCorePrompt(''), CORE.DEFAULT_CORE_PROMPT);
  assert.equal(CORE.resolveCorePrompt('   '), CORE.DEFAULT_CORE_PROMPT);
  assert.equal(CORE.resolveCorePrompt(42), CORE.DEFAULT_CORE_PROMPT);
});

test('composePrompt fills section 9 of the core prompt with the trimmed user instructions', () => {
  const composed = CORE.composePrompt(CORE.DEFAULT_CORE_PROMPT, '  Answer in French.\n');
  assert.ok(composed.includes('## 9. User instructions\n\nAnswer in French.\n\nFor now, just'));
  assert.doesNotMatch(composed, /\{user_instructions\}/);
});

test('composePrompt writes None. in section 9 when the instructions are blank or unusable', () => {
  const none = CORE.DEFAULT_CORE_PROMPT.replace('{user_instructions}', 'None.');
  assert.equal(CORE.composePrompt(CORE.DEFAULT_CORE_PROMPT, ''), none);
  assert.equal(CORE.composePrompt(CORE.DEFAULT_CORE_PROMPT, '   \n'), none);
  assert.equal(CORE.composePrompt(CORE.DEFAULT_CORE_PROMPT, undefined), none);
  assert.equal(CORE.composePrompt(CORE.DEFAULT_CORE_PROMPT, 42), none);
});

test('composePrompt appends a section 9 to a custom core prompt that has no placeholder', () => {
  assert.equal(
    CORE.composePrompt('Custom <shell_call cwd=".">command here</shell_call>', 'Be brief.'),
    'Custom <shell_call cwd=".">command here</shell_call>\n\n## 9. User instructions\n\nBe brief.',
  );
});

test('userInstructionsMarkdown produces a Markdown backup of the trimmed instructions', () => {
  assert.equal(CORE.userInstructionsMarkdown('  Answer in French.\n'), '## 9. User instructions\n\nAnswer in French.\n');
});

test('the default core prompt keeps the shell_call protocol section', () => {
  assert.match(CORE.DEFAULT_CORE_PROMPT, /^# ShellBridge/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /<shell_call cwd="\."\>command here<\/shell_call>/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /## 9\. User instructions\n\n\{user_instructions\}\n/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /await the user's instructions in one consice line\.$/);
});

test('pruneWhitelist keeps an entry unused for 14 days and drops one unused for 16', () => {
  const now = 1_000 * DAY;
  const list = [
    { path: '/kept', addedAt: 0, lastUsedAt: now - 14 * DAY },
    { path: '/dropped', addedAt: 0, lastUsedAt: now - 16 * DAY },
  ];
  assert.deepEqual(CORE.pruneWhitelist(list, now).map((e) => e.path), ['/kept']);
  assert.equal(CORE.WHITELIST_MAX_AGE_MS, 15 * DAY);
});

test('pruneWhitelist keeps an entry at exactly the retention limit and drops one a millisecond past it', () => {
  const now = 1_000 * DAY;
  const list = [
    { path: '/edge', addedAt: 0, lastUsedAt: now - 15 * DAY },
    { path: '/past', addedAt: 0, lastUsedAt: now - 15 * DAY - 1 },
  ];
  assert.deepEqual(CORE.pruneWhitelist(list, now).map((e) => e.path), ['/edge']);
});

test('pruneWhitelist tolerates a missing or corrupt stored value', () => {
  const now = Date.now();
  assert.deepEqual(CORE.pruneWhitelist(undefined, now), []);
  assert.deepEqual(CORE.pruneWhitelist('nope', now), []);
  assert.deepEqual(
    CORE.pruneWhitelist([null, { path: '', lastUsedAt: now }, { path: '/x', lastUsedAt: 'soon' }, { path: '/ok', lastUsedAt: now }], now).map((e) => e.path),
    ['/ok'],
  );
});

test('touchWhitelist refreshes only the matching path', () => {
  const list = [
    { path: '/a', addedAt: 1, lastUsedAt: 1 },
    { path: '/b', addedAt: 2, lastUsedAt: 2 },
  ];
  assert.deepEqual(CORE.touchWhitelist(list, '/b', 99), [
    { path: '/a', addedAt: 1, lastUsedAt: 1 },
    { path: '/b', addedAt: 2, lastUsedAt: 99 },
  ]);
});

test('addWhitelist appends a new path and only refreshes an existing one', () => {
  const added = CORE.addWhitelist([], '/a', 5);
  assert.deepEqual(added, [{ path: '/a', addedAt: 5, lastUsedAt: 5 }]);
  const again = CORE.addWhitelist(added, '/a', 9);
  assert.deepEqual(again, [{ path: '/a', addedAt: 5, lastUsedAt: 9 }]);
});

test('removeWhitelist drops the named path only', () => {
  const list = [
    { path: '/a', addedAt: 1, lastUsedAt: 1 },
    { path: '/b', addedAt: 1, lastUsedAt: 1 },
  ];
  assert.deepEqual(CORE.removeWhitelist(list, '/a').map((e) => e.path), ['/b']);
});

test('isAbsolutePath accepts POSIX, drive-letter and UNC paths only', () => {
  assert.equal(CORE.isAbsolutePath('/home/me'), true);
  assert.equal(CORE.isAbsolutePath('C:\\Projects'), true);
  assert.equal(CORE.isAbsolutePath('d:/work'), true);
  assert.equal(CORE.isAbsolutePath('\\\\server\\share'), true);
  assert.equal(CORE.isAbsolutePath('relative/dir'), false);
  assert.equal(CORE.isAbsolutePath('.'), false);
  assert.equal(CORE.isAbsolutePath(''), false);
  assert.equal(CORE.isAbsolutePath(undefined), false);
});
