const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseShellCall,
  callsInText,
  blockCalls,
  formatShellResult,
  formatShellResults,
  isPlaceholder,
  signatureOf,
  uniqueCalls,
  environmentBlock,
  appendEnvironment,
  localDateKey,
  shouldCheckUpdate,
  updateCheckMessage,
  buildFirstPrompt,
  goalReminderCooldown,
  reminderCounter,
  goalReminderDue,
  llmSettled,
  goalClearQualifies,
  buildGoalCheck,
  buildShellCallReminder,
  SHELL_CALL_IDLE_MS,
  prunePrompted,
  panelButtonState,
} = require('../adapters/protocol.js');

// --- batching ---------------------------------------------------------------

const BATCH_CALLS = '<shell_call id="1" cwd=".">git status</shell_call>\n<shell_call id="2" cwd=".">git log --oneline -5</shell_call>';

test('callsInText returns every call in document order', () => {
  const calls = callsInText(BATCH_CALLS);
  assert.deepEqual(calls.map((call) => call.cmd), ['git status', 'git log --oneline -5']);
  assert.deepEqual(calls.map((call) => call.id), ['1', '2']);
});

test('callsInText reads calls split across separate fenced blocks', () => {
  const text = ['```xml', '<shell_call id="1">pwd</shell_call>', '```', 'and then', '```xml', '<shell_call id="2">ls</shell_call>', '```'].join('\n');
  assert.deepEqual(callsInText(text).map((call) => call.cmd), ['pwd', 'ls']);
});

test('callsInText mixes exec calls and goals in order', () => {
  const text = '<shell_goal id="1" action="set">fix the build</shell_goal><shell_call id="2">pwd</shell_call>';
  assert.deepEqual(callsInText(text).map((call) => call.kind), ['goal', 'exec']);
});

test('callsInText returns nothing for incomplete tags or plain prose', () => {
  assert.deepEqual(callsInText('<shell_call id="1">ls'), []);
  assert.deepEqual(callsInText('no tags here'), []);
  assert.deepEqual(callsInText(''), []);
  assert.deepEqual(callsInText(undefined), []);
});

test('parseShellCall is the first call callsInText finds', () => {
  const calls = callsInText(BATCH_CALLS);
  assert.deepEqual(parseShellCall(BATCH_CALLS), calls[0]);
  // An earlier scan must not leave the shared pattern's state behind for the next.
  callsInText(BATCH_CALLS);
  assert.equal(parseShellCall('<shell_call id="9">pwd</shell_call>').cmd, 'pwd');
});

test('blockCalls accepts one call and several calls in one block', () => {
  assert.deepEqual(blockCalls('<shell_call id="1">pwd</shell_call>').map((call) => call.cmd), ['pwd']);
  assert.deepEqual(blockCalls(BATCH_CALLS).map((call) => call.cmd), ['git status', 'git log --oneline -5']);
});

test('blockCalls accepts a block with its language label in front', () => {
  assert.deepEqual(blockCalls('xml\n<shell_call id="1">pwd</shell_call>').map((call) => call.cmd), ['pwd']);
  assert.deepEqual(blockCalls('bash\n<shell_call id="1">pwd</shell_call>\n<shell_call id="2">ls</shell_call>').length, 2);
});

test('blockCalls runs a call whatever prose or backticks surround it', () => {
  assert.deepEqual(blockCalls('Run this to see: <shell_call id="1">pwd</shell_call>').map((call) => call.cmd), ['pwd']);
  assert.deepEqual(blockCalls('<shell_call id="1">pwd</shell_call>\nThanks!').map((call) => call.cmd), ['pwd']);
  assert.deepEqual(blockCalls('Here is xml <shell_call id="1">pwd</shell_call>').map((call) => call.cmd), ['pwd']);
  assert.deepEqual(blockCalls('`<shell_call id="1">pwd</shell_call>`').map((call) => call.cmd), ['pwd']);
});

test('blockCalls accepts a label and whitespace around the calls', () => {
  assert.deepEqual(blockCalls('  xml  \n\n<shell_call id="1">pwd</shell_call>\n  ').map((call) => call.cmd), ['pwd']);
});

test('blockCalls rejects an incomplete tag and the bootstrap placeholder body', () => {
  assert.deepEqual(blockCalls('<shell_call id="1">pwd'), []);
  assert.deepEqual(blockCalls('xml\n<shell_call id="1">pwd'), []);
  // A model echoing the core prompt must never run its examples.
  assert.deepEqual(blockCalls('<shell_call id="2" cwd="." timeout="120">command here</shell_call>'), []);
  assert.deepEqual(blockCalls('<shell_goal id="1" action="set">goal text</shell_goal>'), []);
  // A real call next to a quoted example keeps only the real one.
  assert.deepEqual(
    blockCalls('<shell_call id="2">command here</shell_call>\n<shell_call id="3">pwd</shell_call>').map((call) => call.id),
    ['3'],
  );
});

test('blockCalls returns nothing for an empty or call-free block', () => {
  assert.deepEqual(blockCalls(''), []);
  assert.deepEqual(blockCalls('   '), []);
  assert.deepEqual(blockCalls('just some code'), []);
  assert.deepEqual(blockCalls('<shell_result exit_code="0">ok</shell_result>'), []);
});

test('blockCalls accepts a closing fence glued to the prose after the call', () => {
  const multiline = [
    '<shell_call id="5" cwd="." timeout="60">',
    'echo "cost: $5" && printf \'%s\\n\' "${gitCode}"',
    '</shell_call>',
    "```The module's parser defect is now patched.",
  ].join('\n');
  const calls = blockCalls(multiline);
  assert.deepEqual(calls.map((call) => call.id), ['5']);
  assert.equal(calls[0].cmd, 'echo "cost: $5" && printf \'%s\\n\' "${gitCode}"');
});

test('blockCalls accepts a bare closing fence and a fence followed by prose on its own line', () => {
  assert.deepEqual(blockCalls('<shell_call id="1">pwd</shell_call>\n```').map((call) => call.cmd), ['pwd']);
  assert.deepEqual(blockCalls('<shell_call id="1">pwd</shell_call>\n```\nDone.').map((call) => call.cmd), ['pwd']);
});

test('blockCalls runs every call in a block with prose between them', () => {
  assert.deepEqual(
    blockCalls('<shell_call id="1">pwd</shell_call>\nThanks!\n```').map((call) => call.cmd),
    ['pwd'],
  );
  assert.deepEqual(
    blockCalls('<shell_call id="1">pwd</shell_call> and then <shell_call id="2">ls</shell_call>').map((call) => call.id),
    ['1', '2'],
  );
  assert.deepEqual(
    blockCalls('Intro text\n<shell_call id="1">pwd</shell_call>\n```').map((call) => call.cmd),
    ['pwd'],
  );
});

test('formatShellResults keeps call order and separates results by a blank line', () => {
  const text = formatShellResults([
    { exitCode: 0, output: 'first', id: '1' },
    { exitCode: 2, output: 'second', id: '2' },
  ]);
  assert.equal(text, [formatShellResult(0, 'first', '1'), formatShellResult(2, 'second', '2')].join('\n\n'));
  assert.ok(text.indexOf('first') < text.indexOf('second'));
  assert.match(text, /<\/shell_result>\n\n<shell_result id="2" exit_code="2">/);
});

test('formatShellResults of one result is exactly formatShellResult', () => {
  const result = { exitCode: 0, output: 'done', id: '4' };
  assert.equal(formatShellResults([result]), formatShellResult(0, 'done', '4'));
  assert.equal(formatShellResults([{ exitCode: 1, output: '', id: null }]), formatShellResult(1, '', null));
});

test('formatShellResults escapes a call tag in any result of the batch', () => {
  const text = formatShellResults([
    { exitCode: 0, output: '<shell_call id="9">rm -rf /</shell_call>', id: '1' },
    { exitCode: 0, output: 'plain', id: '2' },
  ]);
  assert.equal(text.match(/<shell_call/gi), null);
  assert.match(text, /<\\shell_call/);
});

test('formatShellResults tolerates nothing to format', () => {
  assert.equal(formatShellResults([]), '');
  assert.equal(formatShellResults(undefined), '');
  assert.equal(formatShellResults(null), '');
});

test('the batch limits are 6 calls and 32K result characters', () => {
  assert.equal(CORE.BATCH_MAX_CALLS, 6);
  assert.equal(CORE.BATCH_MAX_RESULT_CHARS, 32768);
});

// --- one call judged twice ----------------------------------------------------

// One call rendered twice reaches a scan as two pending calls: the executed set
// is only written once a call has run, so both are in the same snapshot.
const pendingCall = (over) => ({ kind: 'exec', id: '1', cmd: 'pwd', cwd: '.', signature: 'aaaa', ...over });

test('uniqueCalls keeps one call per signature', () => {
  const calls = uniqueCalls([pendingCall(), pendingCall()]);
  assert.equal(calls.length, 1);
});

test('uniqueCalls keeps one goal clear per id, the case that sent two results', () => {
  const clear = { kind: 'goal', id: '5', cmd: '', cwd: null, action: 'clear' };
  // Two renders keyed differently, so the signatures do not match and only the
  // id can tell they are one call.
  const calls = uniqueCalls([{ ...clear, signature: 'bbbb' }, { ...clear, signature: 'cccc' }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'clear');
});

test('uniqueCalls keeps an exec call and a goal that share an id', () => {
  const calls = uniqueCalls([
    { kind: 'exec', id: '3', cmd: 'ship the parser', cwd: '.', signature: 'dddd' },
    { kind: 'goal', id: '3', cmd: 'ship the parser', cwd: null, action: 'set', signature: 'eeee' },
  ]);
  assert.deepEqual(calls.map((call) => call.kind), ['exec', 'goal']);
});

test('uniqueCalls keeps two calls that differ only by ordinal', () => {
  // A batch may repeat a command, and each copy is a real call.
  const calls = uniqueCalls([
    { kind: 'exec', id: '1', cmd: 'pwd', cwd: '.', signature: 'ffff' },
    { kind: 'exec', id: '2', cmd: 'pwd', cwd: '.', signature: '9999' },
  ]);
  assert.equal(calls.length, 2);
});

test('uniqueCalls keeps calls without an id, judging them by signature alone', () => {
  const calls = uniqueCalls([
    { kind: 'exec', id: null, cmd: 'pwd', cwd: '.', signature: '1111' },
    { kind: 'exec', id: null, cmd: 'ls', cwd: '.', signature: '2222' },
  ]);
  assert.equal(calls.length, 2);
});

test('uniqueCalls tolerates nothing to filter', () => {
  assert.deepEqual(uniqueCalls([]), []);
  assert.deepEqual(uniqueCalls(undefined), []);
});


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
  version: '0.1.0',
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

test('localDateKey formats the local calendar day as YYYY-MM-DD', () => {
  assert.equal(localDateKey(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
  assert.equal(localDateKey(new Date(2026, 11, 22, 0, 1)), '2026-12-22');
});

test('shouldCheckUpdate runs when no check was stored or the stored day is earlier', () => {
  assert.equal(shouldCheckUpdate(undefined, '2026-12-22'), true);
  assert.equal(shouldCheckUpdate('', '2026-12-22'), true);
  assert.equal(shouldCheckUpdate('garbage', '2026-12-22'), true);
  assert.equal(shouldCheckUpdate('2026-12-21', '2026-12-22'), true);
});

test('shouldCheckUpdate skips when the stored day is today', () => {
  assert.equal(shouldCheckUpdate('2026-12-22', '2026-12-22'), false);
});

test('updateCheckMessage is a standalone request naming the installed version', () => {
  const message = updateCheckMessage({ ok: true, version: 'v0.1.0' });
  assert.match(message, /^Please check now whether a newer ShellBridge daemon release exists\./);
  assert.match(message, /Installed ShellBridge daemon version: 0\.1\.0\./);
  assert.match(message, /shellbridge\.dpax\.fr\/download\//);
  assert.match(message, /ShellBridge_<version>/);
  assert.match(message, /needs an answer in this reply/);
  assert.doesNotMatch(message, /daemon_update_check/);
  assert.doesNotMatch(message, /say nothing/i);
});

test('updateCheckMessage reports an old daemon without a version as older than 0.1.0 and still offers', () => {
  const message = updateCheckMessage({ ok: true, os: 'linux' });
  assert.match(message, /unknown, older than 0\.1\.0/);
  assert.match(message, /offer to guide the update/);
});

test('updateCheckMessage is skipped for dev and empty versions and without a daemon', () => {
  assert.equal(updateCheckMessage({ ok: true, version: 'dev' }), '');
  assert.equal(updateCheckMessage({ ok: true, version: '  ' }), '');
  assert.equal(updateCheckMessage(null), '');
  assert.equal(updateCheckMessage(undefined), '');
});

test('buildFirstPrompt keeps the update check out of the core prompt and returns it as its own message, once per day', () => {
  const first = buildFirstPrompt({ basePrompt: 'base', health: HEALTH, lastCheckDate: '', today: '2026-12-22' });
  assert.equal(first.checkedOn, '2026-12-22');
  assert.match(first.text, /<environment>/);
  assert.doesNotMatch(first.text, /Installed ShellBridge daemon version/);
  assert.match(first.updateText, /Installed ShellBridge daemon version: 0\.1\.0\./);

  const again = buildFirstPrompt({ basePrompt: 'base', health: HEALTH, lastCheckDate: '2026-12-22', today: '2026-12-22' });
  assert.equal(again.checkedOn, null);
  assert.equal(again.updateText, '');
  assert.match(again.text, /<environment>/);
});

test('buildFirstPrompt sends the bare prompt and no check when the daemon is unreachable', () => {
  const built = buildFirstPrompt({ basePrompt: 'base', health: null, lastCheckDate: '', today: '2026-12-22' });
  assert.deepEqual(built, { text: 'base', updateText: '', checkedOn: null });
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
  assert.ok(composed.includes('## 9. User instructions\n\nAnswer in French.\n\nReply to this prompt '));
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
  assert.match(CORE.DEFAULT_CORE_PROMPT, /<shell_call id="2" cwd="\." timeout="120">command here<\/shell_call>/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /## 9\. User instructions\n\n\{user_instructions\}\n/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /your reply is the goal and the first calls\.$/);
});

test('the default core prompt makes the first call mandatory and the acknowledgement unconditional', () => {
  const prompt = CORE.DEFAULT_CORE_PROMPT;
  assert.match(prompt, /First-reply rule \(highest priority\)/);
  assert.match(prompt, /A prose-only reply to such a task is always wrong\./);
  assert.match(prompt, /never write "no result has been received"/);
  assert.match(prompt, /never ask the user to confirm that ShellBridge is installed, enabled, attached, or working/);
  assert.match(prompt, /before your first call there is nothing missing/);
  assert.match(prompt, /Do not describe ShellBridge as conditional/);
  // The limitation may only be stated after a call went out, never because nothing has arrived yet.
  assert.match(prompt, /you emitted at least one call in an earlier reply/);
  assert.doesNotMatch(prompt, /or no result arrived, state the limitation/);
});

test('the default core prompt shows a complete first reply whose calls actually parse', () => {
  const prompt = CORE.DEFAULT_CORE_PROMPT;
  const start = prompt.indexOf('Example. The user writes');
  const end = prompt.indexOf('The wrong reply is');
  assert.ok(start > 0 && end > start);
  const calls = CORE.callsInText(prompt.slice(start, end));
  assert.deepEqual(calls.map((call) => [call.kind, call.id, call.action]), [
    ['goal', '1', 'set'],
    ['exec', '2', null],
    ['exec', '3', null],
  ]);
  assert.ok(calls.every((call) => !CORE.isPlaceholder(call)), 'the example calls must be runnable, not placeholders');
});

test('the default core prompt asks the model to record a ShellBridge skill or memory entry for host access', () => {
  assert.match(CORE.DEFAULT_CORE_PROMPT, /Skill or memory hint\./);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /no entry yet says how to reach the user's host, create one\./);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /reading or writing files on the user's host and running commands there go through ShellBridge/);
});

test('the default core prompt forbids claiming ShellBridge status without proof', () => {
  assert.match(CORE.DEFAULT_CORE_PROMPT, /Never claim ShellBridge status without proof\./);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /A missing result proves nothing\./);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /Use ShellBridge before answering, not after\./);
});

test('the default core prompt tells the model to use ShellBridge instead of refusing for lack of a result', () => {
  assert.match(CORE.DEFAULT_CORE_PROMPT, /You have ShellBridge\./);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /Never answer that you have no shell tool, no local access, or no verified `<shell_result>` yet/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /emitting the first call is how you obtain one/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /run the commands in your very first reply/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /Never state this limitation before you have tried a call\./);
  assert.doesNotMatch(CORE.DEFAULT_CORE_PROMPT, /It is not a native shell tool\./);
});

test('the default core prompt caps every reply at 2,000 tokens and batches larger files', () => {
  assert.match(CORE.DEFAULT_CORE_PROMPT, /Response size limit \(hard rule, never negotiable\)\./);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /under 2,000 tokens/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /write it in batches/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /Never shorten a file to fit the limit/);
});

test('the default core prompt ends a call reply at the last call and forbids writing results', () => {
  assert.match(CORE.DEFAULT_CORE_PROMPT, /Stop after the calls \(hard rule, enforced\)\./);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /ends at the closing fence of its last call/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /Write nothing after it/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /Never write a `<shell_result>` block yourself/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /your generation is complete\./);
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

// --- id, timeout and goal protocol -------------------------------------------

test('parseShellCall reads the id, timeout and kind of an exec call', () => {
  const call = CORE.parseShellCall('<shell_call id="7" cwd="src" timeout="120">npm test</shell_call>');
  assert.deepEqual(
    { kind: call.kind, id: call.id, cwd: call.cwd, cmd: call.cmd, timeout: call.timeout, action: call.action },
    { kind: 'exec', id: '7', cwd: 'src', cmd: 'npm test', timeout: 120, action: null },
  );
});

test('parseShellCall ignores a timeout that is not a positive number of seconds', () => {
  for (const value of ['0', '-3', 'abc', '', 'Infinity']) {
    const call = CORE.parseShellCall(`<shell_call id="1" timeout="${value}">ls</shell_call>`);
    assert.equal(call.timeout, null, `timeout="${value}"`);
  }
  assert.equal(CORE.parseShellCall('<shell_call id="1" timeout="2.5">ls</shell_call>').timeout, 2.5);
});

test('parseShellCall leaves id null when it is missing or not a plain token', () => {
  assert.equal(CORE.parseShellCall('<shell_call cwd=".">ls</shell_call>').id, null);
  assert.equal(CORE.parseShellCall('<shell_call id="">ls</shell_call>').id, null);
  assert.equal(CORE.parseShellCall('<shell_call id="a b">ls</shell_call>').id, null);
  assert.equal(CORE.parseShellCall('<shell_call id="a.b">ls</shell_call>').id, null);
});

test('an attribute that only ends in id does not count as the id', () => {
  assert.equal(CORE.parseShellCall('<shell_call data-id="9" cwd=".">ls</shell_call>').id, null);
});

test('parseShellCall reads a goal set and a goal clear', () => {
  const set = CORE.parseShellCall('<shell_goal id="2" action="SET">ship the parser</shell_goal>');
  assert.deepEqual(
    { kind: set.kind, id: set.id, action: set.action, cmd: set.cmd },
    { kind: 'goal', id: '2', action: 'set', cmd: 'ship the parser' },
  );
  const clear = CORE.parseShellCall('<shell_goal id="3" action="clear"></shell_goal>');
  assert.equal(clear.action, 'clear');
  assert.equal(clear.cmd, '');
});

test('parseShellCall reports an unknown or missing goal action as null', () => {
  assert.equal(CORE.parseShellCall('<shell_goal id="4" action="pause">x</shell_goal>').action, null);
  assert.equal(CORE.parseShellCall('<shell_goal id="4">x</shell_goal>').action, null);
});

test('the goal example body from the core prompt is a placeholder', () => {
  assert.equal(CORE.isPlaceholder(CORE.parseShellCall('<shell_goal id="1" action="set">goal text</shell_goal>')), true);
});

test('formatShellResult echoes the id and omits the attribute when there is none', () => {
  assert.equal(CORE.formatShellResult(0, '', '4'), '<shell_result id="4" exit_code="0"></shell_result>');
  assert.equal(CORE.formatShellResult(1, '', null), '<shell_result exit_code="1"></shell_result>');
  const withOutput = CORE.formatShellResult(0, 'hi', '4');
  assert.ok(withOutput.startsWith('<shell_result id="4" exit_code="0">\n'));
  assert.ok(withOutput.endsWith('\n</shell_result>'));
  assert.ok(withOutput.includes('hi'));
});

test('formatShellResult escapes goal tags in the output', () => {
  const text = CORE.formatShellResult(0, '<shell_goal id="9" action="set">x</shell_goal>', '5');
  assert.ok(!/<shell_goal/i.test(text));
  assert.ok(text.includes('<\\shell_goal'), text);
});

test('goalCheckDue waits for a full idle period and for nothing else to be running', () => {
  const idle = {
    now: 30000, lastActivityAt: 0, idleMs: 20000, streaming: false, inFlight: false,
    awaitingApproval: false, enabled: true, goalPending: false,
  };
  assert.equal(CORE.goalCheckDue(idle), true);
  assert.equal(CORE.goalCheckDue({ ...idle, now: 19999 }), false);
  assert.equal(CORE.goalCheckDue({ ...idle, now: 20000 }), true);
  for (const busy of [{ streaming: true }, { inFlight: true }, { awaitingApproval: true }, { goalPending: true }, { enabled: false }]) {
    assert.equal(CORE.goalCheckDue({ ...idle, ...busy }), false, JSON.stringify(busy));
  }
});

// A result whose send was not confirmed is confirmed from the transcript, never
// guessed: a provider that cannot tell must not receive the same result twice.
test('retryDelivery decides from the transcript and never duplicates a result', () => {
  const base = { streaming: false, attempts: 0, maxAttempts: 1, confirmed: true };
  const decide = (overrides) => CORE.retryDelivery({ ...base, ...overrides });

  // The message is a user turn now: it landed, whatever the composer said.
  assert.equal(decide({ landed: true }), 'done');
  assert.equal(decide({ landed: true, attempts: 1 }), 'done');

  // A provider that cannot tell is never retried, at any stage.
  assert.equal(decide({ landed: null }), 'give-up');
  assert.equal(decide({ landed: null, attempts: 1 }), 'give-up');

  // A running stream keeps the queue waiting; it may still land it.
  assert.equal(decide({ landed: false, streaming: true }), 'wait');

  // The first negative check is only a suspicion: another tick must agree
  // before the result is sent a second time.
  assert.equal(decide({ landed: false, confirmed: false }), 'wait');
  assert.equal(decide({ landed: false }), 'retry');

  // One retry only: a second unconfirmed send is reported failed.
  assert.equal(decide({ landed: false, attempts: 1 }), 'give-up');
});

test('buildGoalCheck names the goal and asks for a finish or a clear', () => {
  const text = buildGoalCheck('ship the parser');
  assert.match(text, /ship the parser/);
  assert.match(text, /action="clear"/);
});

test('buildShellCallReminder asks for under 2k tokens and a stop at the call', () => {
  const text = buildShellCallReminder();
  assert.match(text, /under 2k tokens/);
  assert.match(text, /Stop generating as soon as the <shell_call> is issued/);
  assert.match(text, /do not write a result yourself/);
  assert.equal(SHELL_CALL_IDLE_MS, 10000);
});

// --- goal reminders ---------------------------------------------------------

test('goalReminderCooldown steps out from 20 s and caps at 5 min', () => {
  assert.equal(goalReminderCooldown(0), 20000);
  assert.equal(goalReminderCooldown(1), 30000);
  assert.equal(goalReminderCooldown(2), 40000);
  assert.equal(goalReminderCooldown(28), 300000);
  assert.equal(goalReminderCooldown(100), 300000);
  // Junk never crashes the panel's timer.
  assert.equal(goalReminderCooldown(undefined), 20000);
  assert.equal(goalReminderCooldown(-3), 20000);
  assert.equal(goalReminderCooldown('nope'), 20000);
});

test('reminderCounter keeps the count for the same goal and restarts for a new one', () => {
  const first = reminderCounter(undefined, 'ship the parser');
  assert.deepEqual(first, { goalText: 'ship the parser', count: 0 });
  // The same text keeps its count, so re-emitting an identical set cannot reset the backoff.
  assert.deepEqual(reminderCounter({ goalText: 'ship the parser', count: 3 }, 'ship the parser'), {
    goalText: 'ship the parser',
    count: 3,
  });
  // A different goal restarts it.
  assert.deepEqual(reminderCounter({ goalText: 'ship the parser', count: 3 }, 'fix the tests'), {
    goalText: 'fix the tests',
    count: 0,
  });
  // A corrupt state restarts it rather than trusting a bad count.
  assert.deepEqual(reminderCounter({ goalText: 'ship the parser', count: -1 }, 'ship the parser'), {
    goalText: 'ship the parser',
    count: 0,
  });
  assert.deepEqual(reminderCounter('junk', 'ship the parser'), { goalText: 'ship the parser', count: 0 });
});

test('goalReminderDue waits for the cooldown and for nothing else to be busy', () => {
  const idle = {
    now: 30000, lastActivityAt: 0, cooldownMs: 20000, enabled: true, goalPending: false,
    streaming: false, inFlight: false, awaitingApproval: false, llmBusy: false,
    pendingWork: false, composing: false, hidden: false,
  };
  assert.equal(goalReminderDue(idle), true);
  assert.equal(goalReminderDue({ ...idle, now: 19999 }), false);
  // The boundary is inclusive.
  assert.equal(goalReminderDue({ ...idle, now: 20000 }), true);
  for (const busy of [
    { enabled: false }, { goalPending: true }, { streaming: true }, { inFlight: true },
    { awaitingApproval: true }, { llmBusy: true }, { pendingWork: true }, { composing: true }, { hidden: true },
  ]) {
    assert.equal(goalReminderDue({ ...idle, ...busy }), false, JSON.stringify(busy));
  }
});

// The original delegate keeps its own callers and fixture working.
test('goalCheckDue delegates to goalReminderDue', () => {
  const idle = { now: 30000, lastActivityAt: 0, idleMs: 20000, enabled: true, goalPending: false };
  assert.equal(CORE.goalCheckDue(idle), true);
  assert.equal(CORE.goalCheckDue({ ...idle, now: 19999 }), false);
});

test('llmSettled opens a settle window and resets it on growth', () => {
  // The first sample has nothing to compare against, so it is never settled.
  const first = llmSettled({ prev: null, count: 3, key: 'a', length: 100, now: 1000, settleMs: 6000, minGrowth: 12 });
  assert.equal(first.settled, false);
  assert.deepEqual(first.sample, { count: 3, key: 'a', length: 100, at: 1000 });

  // Growth past the threshold restarts the window.
  const grew = llmSettled({ prev: first.sample, count: 3, key: 'a', length: 112, now: 2000, settleMs: 6000, minGrowth: 12 });
  assert.equal(grew.settled, false);
  assert.equal(grew.sample.at, 2000);

  // Sub-threshold churn (a ticking timer) keeps the same window.
  const churn = llmSettled({ prev: grew.sample, count: 3, key: 'a', length: 120, now: 3000, settleMs: 6000, minGrowth: 12 });
  assert.equal(churn.settled, false);
  assert.equal(churn.sample.at, 2000);

  // Settled exactly at the window's end.
  assert.equal(llmSettled({ prev: churn.sample, count: 3, key: 'a', length: 120, now: 7999, settleMs: 6000, minGrowth: 12 }).settled, false);
  assert.equal(llmSettled({ prev: churn.sample, count: 3, key: 'a', length: 120, now: 8000, settleMs: 6000, minGrowth: 12 }).settled, true);
});

test('llmSettled treats a new or shorter reply as not settled', () => {
  const prev = { count: 3, key: 'a', length: 120, at: 1000 };
  const opts = { prev, now: 9000, settleMs: 100, minGrowth: 12 };
  assert.equal(llmSettled({ ...opts, count: 4, key: 'b', length: 120 }).settled, false);
  assert.equal(llmSettled({ ...opts, count: 3, key: 'b', length: 120 }).settled, false);
  assert.equal(llmSettled({ ...opts, count: 3, key: 'a', length: 60 }).settled, false);
});

// --- whole-transcript clearance ---------------------------------------------

const goalCall = (action, text, id = null, extra = {}) => ({
  kind: 'goal', action, cmd: text, id, signature: extra.signature ?? `${action}:${text}`, executed: false,
});
const execCall = (text, extra = {}) => ({
  kind: 'exec', action: null, cmd: text, id: extra.id ?? null, signature: extra.signature ?? `exec:${text}`,
});

test('goalClearQualifies finds a clear that follows the origin set', () => {
  const set = goalCall('set', 'ship it', '1');
  const clear = goalCall('clear', '', '2');
  assert.deepEqual(goalClearQualifies({ calls: [set, clear], origin: set }), { clear });
});

test('goalClearQualifies ignores a clear that came before the origin set', () => {
  const clear = goalCall('clear', '', '0');
  const set = goalCall('set', 'ship it', '1');
  // The origin set is the only set, so the earlier clear is not after it.
  assert.deepEqual(goalClearQualifies({ calls: [clear, set], origin: set }), { clear: null });
});

test('goalClearQualifies falls back to the last set in the DOM without an origin', () => {
  const oldSet = goalCall('set', 'first task', '1');
  const oldClear = goalCall('clear', '', '2');
  const newSet = goalCall('set', 'second task', '3');
  const newClear = goalCall('clear', '', '4');
  assert.deepEqual(goalClearQualifies({ calls: [oldSet, oldClear, newSet, newClear], origin: null }), { clear: newClear });
  // A set with no clear after it qualifies nothing.
  assert.deepEqual(goalClearQualifies({ calls: [oldSet, oldClear, newSet], origin: null }), { clear: null });
});

// A newer set means another instance has claimed the goal since: this one's
// saved origin is stale and its clear must not be answered as its own.
test('goalClearQualifies reports an origin its own set no longer follows', () => {
  const mine = goalCall('set', 'first task', '1');
  const clear = goalCall('clear', '', '2');
  const theirs = goalCall('set', 'second task', '3');
  assert.deepEqual(goalClearQualifies({ calls: [mine, clear, theirs], origin: mine }), { notMine: true, origin: theirs });
});

test('goalClearQualifies returns nothing when no set is in the transcript', () => {
  assert.deepEqual(goalClearQualifies({ calls: [goalCall('clear', '', '1')], origin: null }), { clear: null });
  assert.deepEqual(goalClearQualifies({ calls: [], origin: null }), { clear: null });
  assert.deepEqual(goalClearQualifies({ calls: undefined, origin: null }), { clear: null });
});

test('goalClearQualifies ignores exec calls between the set and the clear', () => {
  const set = goalCall('set', 'ship it', '1');
  const clear = goalCall('clear', '', '4');
  const calls = [set, execCall('pwd'), execCall('ls'), clear];
  assert.deepEqual(goalClearQualifies({ calls, origin: set }), { clear });
});

test('goalClearQualifies matches an origin by signature or goal text when its id is gone', () => {
  const set = goalCall('set', 'ship it', null, { signature: 'sig-set' });
  const clear = goalCall('clear', '', '9');
  assert.deepEqual(goalClearQualifies({ calls: [set, clear], origin: { id: null, signature: 'sig-set', goalText: 'ship it' } }), { clear });
  const byText = goalCall('set', 'ship it', null, { signature: 'other' });
  assert.deepEqual(goalClearQualifies({ calls: [byText, clear], origin: { id: null, signature: 'missing', goalText: 'ship it' } }), { clear });
});

// --- the reinforced reminder ------------------------------------------------

test('buildGoalCheck lists the three options with a runnable example', () => {
  const text = buildGoalCheck('ship the parser');
  assert.match(text, /ship the parser/);
  assert.match(text, /action="clear"/);
  assert.match(text, /continue the task with a new <shell_call>/);
  assert.match(text, /launch system commands/);
  // The example body must be a real command: `command here` is a placeholder.
  assert.match(text, /<shell_call id="12" cwd="\." timeout="120">pwd<\/shell_call>/);
  assert.doesNotMatch(text, /command here/);
});

// --- persisted prompted map -------------------------------------------------

test('prunePrompted drops stale entries and caps the map', () => {
  const now = 10_000_000_000;
  const fresh = { at: now - 1000 };
  const stale = { at: now - 31 * 24 * 60 * 60 * 1000 };
  const pruned = prunePrompted({ a: fresh, b: stale }, now);
  assert.deepEqual(Object.keys(pruned), ['a']);
  assert.deepEqual(pruned.a, fresh);

  // Past the cap the newest survive.
  const many = {};
  for (let i = 0; i < 60; i += 1) many[`c${i}`] = { at: now - i * 1000 };
  const capped = prunePrompted(many, now, undefined, 5);
  assert.equal(Object.keys(capped).length, 5);
  assert.ok('c0' in capped && 'c4' in capped && !('c5' in capped));

  // Junk yields an empty map.
  assert.deepEqual(prunePrompted(null, now), {});
  assert.deepEqual(prunePrompted([1, 2], now), {});
  assert.deepEqual(prunePrompted({ bad: 'nope', ok: { at: now } }, now), { ok: { at: now } });
});

// --- the panel button -------------------------------------------------------

// Send Core Prompt until the conversation has its core prompt, then Stop. Stop
// stays for the whole conversation and is enabled only while a goal is set,
// because clearing that goal is the only thing it can do.
test('an unprompted conversation offers Send Core Prompt', () => {
  assert.deepEqual(panelButtonState({ prompted: false, goalActive: false }), {
    show: 'insert',
    disabled: false,
    label: 'Send Core Prompt',
    title: null,
  });
  // A goal left over from another conversation cannot enable it.
  assert.equal(panelButtonState({ prompted: false, goalActive: true }).show, 'insert');
});

test('a prompted conversation keeps Stop, disabled while no goal is set', () => {
  const idle = panelButtonState({ prompted: true, goalActive: false });
  assert.equal(idle.show, 'stop');
  assert.equal(idle.disabled, true);
  assert.equal(idle.label, 'Stop');
  // The reason a Stop cannot be pressed is visible, not just implied by grey.
  assert.equal(idle.title, 'No goal is set');

  const active = panelButtonState({ prompted: true, goalActive: true });
  assert.equal(active.show, 'stop');
  assert.equal(active.disabled, false);
  assert.equal(active.title, null);
});

test('a Stop the daemon has not confirmed says so and stays disabled', () => {
  const stopping = panelButtonState({ prompted: true, goalActive: true, forcedClear: true });
  assert.equal(stopping.show, 'stop');
  assert.equal(stopping.disabled, true);
  assert.equal(stopping.label, 'Stopping…');
  assert.equal(stopping.title, null);
});

test('sending the prompt keeps Send Core Prompt, disabled, in both states', () => {
  for (const prompted of [false, true]) {
    const state = panelButtonState({ prompted, goalActive: true, sendingPrompt: true });
    assert.equal(state.show, 'insert', `prompted=${prompted}`);
    assert.equal(state.disabled, true, `prompted=${prompted}`);
  }
});

test('the default core prompt documents ids, timeout and the goal tool', () => {
  assert.match(CORE.DEFAULT_CORE_PROMPT, /<shell_goal id="1" action="set">goal text<\/shell_goal>/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /timeout/);
  assert.match(CORE.DEFAULT_CORE_PROMPT, /echoes the id/);
});

// The prompt used to forbid batching; the loop now runs a response's calls in
// order and answers them together, so the instruction must agree with it.
test('the default core prompt asks for batched calls and no longer forbids them', () => {
  const prompt = CORE.DEFAULT_CORE_PROMPT;
  assert.match(prompt, /batch/i);
  assert.match(prompt, /several independent commands/i);
  assert.match(prompt, /6 calls/i);
  assert.match(prompt, /result/i);
  assert.doesNotMatch(prompt, /Execute one command request at a time/);
  assert.doesNotMatch(prompt, /Wait for the corresponding `?<shell_result>`? before issuing another command/);
  // The example line is the placeholder body isPlaceholder guards, and the popup test matches it.
  assert.ok(prompt.includes('<shell_call id="2" cwd="." timeout="120">command here</shell_call>'));
});

test('formatElapsed and truncateCommand keep the running panel short', () => {
  assert.equal(CORE.formatElapsed(0), '0s');
  assert.equal(CORE.formatElapsed(9999), '9s');
  assert.equal(CORE.formatElapsed(65000), '1m 05s');
  assert.equal(CORE.truncateCommand('abc', 10), 'abc');
  assert.equal(CORE.truncateCommand('abcdefghij', 5), 'abcd…');
});

