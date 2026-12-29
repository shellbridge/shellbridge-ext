const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ADAPTERS = ['chatgpt', 'gemini', 'claude', 'deepseek', 'copilot'];
const NO_DOM = 'document is not defined';

// Loads protocol.js, base.js and one provider file into a fresh sandbox and
// returns the adapter the provider registered. DOM is only touched by the
// adapter's methods, so loading needs no document.
function loadAdapter(provider, location = { origin: 'https://chatgpt.com', pathname: '/' }) {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.location = location;
  vm.createContext(sandbox);
  for (const file of ['log.js', 'protocol.js', 'base.js', `${provider}.js`]) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'adapters', file), 'utf8');
    vm.runInContext(source, sandbox, { filename: file });
  }
  // These tests drive failure paths on purpose; the extension's error channel would only add noise.
  sandbox.ShellBridgeLog.setEnabled(false);
  return sandbox.ShellBridgeAdapter;
}

function loadAdapterInSandbox(provider, globals = {}) {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.location = { origin: 'https://chatgpt.com', pathname: '/' };
  // The insert path awaits a task beat; the vm has no timers unless a test
  // supplies them. Only the globals a plain browser always has are defaulted.
  Object.assign(sandbox, { setTimeout, clearTimeout, Date }, globals);
  vm.createContext(sandbox);
  for (const file of ['log.js', 'protocol.js', 'base.js', `${provider}.js`]) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'adapters', file), 'utf8');
    vm.runInContext(source, sandbox, { filename: file });
  }
  // These tests drive failure paths on purpose; the extension's error channel would only add noise.
  sandbox.ShellBridgeLog.setEnabled(false);
  return { adapter: sandbox.ShellBridgeAdapter, sandbox };
}

// The adapter's own selector config is captured by patching create before the
// provider file runs.
function loadConfig(provider) {
  let config = null;
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const base = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'base.js'), 'utf8');
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'adapters', 'protocol.js'), 'utf8'), sandbox);
  vm.runInContext(base, sandbox);
  sandbox.ShellBridgeAdapterBase.create = (next) => {
    config = next;
    return next;
  };
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, '..', 'adapters', `${provider}.js`), 'utf8'),
    sandbox,
    { filename: `${provider}.js` },
  );
  return config;
}

test('every provider registers an adapter with a unique name', () => {
  const names = ADAPTERS.map((provider) => loadAdapter(provider).name);
  assert.deepEqual(names, ADAPTERS);
});

test('every adapter declares the selectors the loop needs', () => {
  for (const provider of ADAPTERS) {
    const config = loadConfig(provider);
    for (const key of ['responseSelector', 'editorSelector', 'sendButtonSelector', 'stopButtonSelector']) {
      assert.equal(typeof config[key], 'string', `${provider}.${key}`);
      assert.ok(config[key].length > 0, `${provider}.${key} is empty`);
    }
  }
});

test('chatgpt send and stop selectors cannot match the same button', () => {
  const { sendButtonSelector, stopButtonSelector } = loadConfig('chatgpt');
  const send = new Set(sendButtonSelector.split(',').map((part) => part.trim()));
  const stop = new Set(stopButtonSelector.split(',').map((part) => part.trim()));
  for (const selector of send) {
    assert.ok(!stop.has(selector), `send/stop share ${selector}`);
  }
  assert.ok(sendButtonSelector.includes('[data-testid="send-button"]'));
  assert.ok(stopButtonSelector.includes('[data-testid="stop-button"]'));
});

// The logged-out/mobile "octane" shell serves a plain textarea and a
// data-composer-submit button whose aria-label is localized, so matching by
// English text alone reported "Editor not found" on a live page.
test('chatgpt selectors target the octane shell composer and send button', () => {
  const { editorSelector, sendButtonSelector, stopButtonSelector } = loadConfig('chatgpt');
  assert.ok(editorSelector.includes('textarea#mobile-composer-prompt'));
  assert.ok(editorSelector.includes('textarea[name="prompt"]'));
  assert.ok(sendButtonSelector.includes('button[data-composer-submit]'));
  // The same button acts as stop while generating, so stop must be reachable
  // through the swapped icon rather than through a separate element.
  assert.ok(stopButtonSelector.includes('[data-composer-stop-icon]'));
});

// The octane / codex-web-worker build renders one shared
// <button data-composer-primary-action>: type="submit" while idle and
// type="button" with a stop sprite while generating. The stop state is only
// reachable through the attribute both states carry; no send arm may match it,
// or Stop would become clickable by construction.
test('chatgpt stops the octane build through the primary-action control', () => {
  const { sendButtonSelector, stopButtonSelector, submitViaFormSelector } = loadConfig('chatgpt');
  const octaneStop = 'button[data-composer-primary-action]:has(use[href*="stop" i])';
  assert.ok(stopButtonSelector.includes(octaneStop));
  // Distinct from every send arm, and the submit channel is the same control.
  const arms = sendButtonSelector.split(',').map((part) => part.trim());
  assert.ok(!arms.includes(octaneStop));
  for (const arm of arms) assert.ok(!arm.includes('data-composer-primary-action'), arm);
  assert.equal(submitViaFormSelector, 'button[data-composer-primary-action]');
});

// Only ChatGPT declares the form-submit channel: every other provider's send
// control works through the pointer + click sequence.
test('only chatgpt submits through the composer form', () => {
  for (const provider of ['gemini', 'claude', 'deepseek', 'copilot']) {
    assert.equal(loadConfig(provider).submitViaFormSelector, undefined, provider);
  }
});

// The live composer is `<textarea name="search" placeholder="Message à
// DeepSeek">` — no #chat-input, no .ds-input-wrapper card. Every selector the
// adapter used to declare missed it, which surfaced as "Editor not found".
test('deepseek selectors target the live textarea and div-role send control', () => {
  const { editorSelector, sendButtonSelector, sendDisabledSelector } = loadConfig('deepseek');
  assert.ok(editorSelector.includes('textarea[name="search"]'));
  assert.ok(editorSelector.includes('textarea[placeholder*="DeepSeek" i]'));
  // The send control is a div[role="button"], not a button, and its disabled
  // state exists only as a class.
  assert.ok(sendButtonSelector.includes('div[role="button"].ds-button--primary'));
  assert.equal(sendDisabledSelector, '.ds-button--disabled');
});

test('only deepseek declares a class-based send disabled state', () => {
  assert.equal(loadConfig('deepseek').sendDisabledSelector, '.ds-button--disabled');
  for (const provider of ['chatgpt', 'gemini', 'claude', 'copilot']) {
    assert.equal(loadConfig(provider).sendDisabledSelector, undefined, provider);
  }
});

test('chatgpt recognises the codex-web build turn and composer markup', () => {
  const config = loadConfig('chatgpt');
  // The codex-web build tags turns with data-turn and the rendered text with
  // data-markdown-text-style; both must be recognised as assistant responses.
  assert.ok(config.responseSelector.includes('[data-turn="assistant"]'));
  assert.ok(config.responseSelector.includes('[data-markdown-text-style="assistant-message"]'));
  assert.ok(config.editorSelector.includes('[data-composer-input] [contenteditable="true"]'));
  assert.ok(config.sendButtonSelector.includes('button[aria-label="Send" i]'));
  assert.ok(config.stopButtonSelector.includes('button[aria-label="Stop" i]'));
});

// The marketing site's send button only window.open()s chat.deepseek.com, which
// a scripted click cannot do. The adapter must advertise the chat origin so
// content.js hands the prompt off instead of attempting a send there.
test('deepseek advertises the chat origin for landing-page handoff', () => {
  const { chatUrl } = loadConfig('deepseek');
  assert.equal(chatUrl, 'https://chat.deepseek.com/');
});

test('only the landing origin triggers the handoff, not the chat origin', () => {
  const landing = loadAdapter('deepseek', { origin: 'https://www.deepseek.com', pathname: '/en/' });
  assert.equal(landing.handoffUrl(), 'https://chat.deepseek.com/');

  const chat = loadAdapter('deepseek', { origin: 'https://chat.deepseek.com', pathname: '/' });
  assert.equal(chat.handoffUrl(), null);

  // Providers without a separate chat origin never hand off.
  assert.equal(loadAdapter('chatgpt').handoffUrl(), null);
  assert.equal(loadAdapter('gemini').handoffUrl(), null);
});

test('chatgpt adapter identifies the conversation by URL path', () => {
  const conversation = loadAdapter('chatgpt', {
    origin: 'https://chatgpt.com',
    pathname: '/c/abc-123/',
  });
  assert.equal(conversation.getConversationId(), 'https://chatgpt.com/c/abc-123');

  const freshChat = loadAdapter('chatgpt', { origin: 'https://chatgpt.com', pathname: '/' });
  assert.equal(freshChat.getConversationId(), 'https://chatgpt.com');

  // Scanning consult the document, which the sandbox does not have.
  assert.throws(() => conversation.isStreaming(), new RegExp(NO_DOM));
});

// A claude.ai user turn: <div data-cds="UserMessage"> wrapping the message in
// <div data-testid="user-message">, plus the controls the turn also renders.
function claudeUserTurn(text) {
  const message = { textContent: text };
  const turn = {
    isConnected: true,
    contains: () => false,
    getBoundingClientRect: () => ({ width: 600, height: 80 }),
    textContent: `2 minutes ago${text}`,
    matches: (selector) => selector.includes('data-cds="UserMessage"'),
    querySelector: (selector) => (selector === '[data-testid="user-message"]' ? message : null),
    querySelectorAll: () => [],
  };
  return turn;
}

function claudePage(turns) {
  return {
    querySelectorAll: (selector) => (selector.includes('data-cds="UserMessage"') ? turns : []),
  };
}

// claude.ai keeps the conversation on its side, so every message is sent as
// typed — but the page can still say whether a result became a user turn. That
// is what the retry path needs: a first message moves the chat from /new to
// /chat/<uuid>, so the conversation id changes exactly when the confirmation is
// needed, and "unknown" would give up on a send that actually landed.
test('claude confirms a landed result from the transcript', () => {
  const sent = '<shell_result id="1" exit_code="0">/home/me</shell_result>';
  const { adapter } = loadForDocument(
    'claude',
    claudePage([claudeUserTurn('earlier question'), claudeUserTurn(sent)]),
  );

  assert.equal(adapter.hasUserTurn(sent), true);
  // Whitespace is compared away, as the transcript itself renders it.
  assert.equal(adapter.hasUserTurn('<shell_result id="1" exit_code="0">/home/me\n</shell_result>'), true);
  assert.equal(adapter.hasUserTurn('<shell_result id="9">never sent</shell_result>'), false);
  // The turn's own extras (a timestamp) never have to match: only the message
  // node inside the turn is read.
  assert.equal(adapter.hasUserTurn('2 minutes ago'), false);
});

// A provider that declares no user turn selector cannot tell either way.
test('hasUserTurn stays unknown for a provider with no turn selectors', () => {
  for (const provider of ['deepseek', 'copilot']) {
    const { adapter } = loadForDocument(provider, documentFor({}));
    assert.equal(adapter.hasUserTurn('anything'), null, provider);
  }
});

// The live send control is a type="submit" button inside
// [data-cds-part="send-slot"], reached through the declared slot selector (its
// glyph is a span, so the structural svg-icon arm cannot see it) and scoped to
// the composer card.
test('claude insertAndSend clicks the send-slot control', async () => {
  const editor = new TextAreaElement();
  const clicked = [];
  const submit = {
    id: 'send-slot',
    disabled: false,
    isConnected: true,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    matches: (selector) => selector.includes('[data-cds-part="send-slot"]') && !/Stop/i.test(selector),
    click: () => {
      clicked.push('send-slot');
      editor.value = '';
    },
  };
  const card = {
    matches: (selector) => selector.includes('[data-cds-part="composer-card"]'),
    contains: (node) => node === submit,
    querySelectorAll: () => [],
  };
  Object.defineProperty(editor, 'parentElement', { get: () => card, configurable: true });

  const document = {
    querySelectorAll: (selector) => {
      // The stop probes and the stop arm of the send declaration come first: the
      // send test id also contains the editor's test id as a substring.
      if (selector.includes('data-is-streaming') || /Stop/i.test(selector)) return [];
      if (selector.includes('[data-cds-part="send-slot"]')) return [submit];
      if (selector.includes('data-testid="chat-input"')) return [editor];
      return [];
    },
  };

  const { adapter } = loadAdapterInSandbox('claude', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.deepEqual(clicked, ['send-slot']);
});

// An empty composer disables the send button natively, so a click before Claude
// ingests the draft would be spent on nothing. The control must be skipped while
// disabled — and reported honestly, not as a success, when it never enables.
test('claude skips a disabled send control and reports the draft unsent', async () => {
  const editor = new TextAreaElement();
  const clicked = [];
  const disabled = {
    id: 'send-slot',
    disabled: true,
    isConnected: true,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    matches: (selector) => selector.includes('[data-cds-part="send-slot"]') && !/Stop/i.test(selector),
    click: () => clicked.push('send-slot'),
  };
  const card = {
    matches: (selector) => selector.includes('[data-cds-part="composer-card"]'),
    contains: (node) => node === disabled,
    querySelectorAll: () => [],
  };
  Object.defineProperty(editor, 'parentElement', { get: () => card, configurable: true });

  const document = {
    querySelectorAll: (selector) => {
      if (selector.includes('data-is-streaming') || /Stop/i.test(selector)) return [];
      if (selector.includes('[data-cds-part="send-slot"]')) return [disabled];
      if (selector.includes('data-testid="chat-input"')) return [editor];
      return [];
    },
  };

  const { adapter } = loadAdapterInSandbox('claude', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, false);
  // No control was ever activated, so there is nothing for the transcript to confirm: the error says
  // what to check and is not retryable.
  assert.equal(result.error, 'Send control is disabled or missing');
  assert.equal(result.retryable, undefined);
  assert.deepEqual(clicked, []);
  // The failure carries the facts: the only candidate is a disabled submitting control.
  assert.equal(result.facts.activated, false);
  assert.equal(result.facts.candidates.length, 1);
  assert.equal(result.facts.candidates[0].disabled, true);
  assert.equal(result.facts.candidates[0].visible, true);
});

// A `<pre>` fake for the fallback-response path. `findShellCalls` scans the
// root's descendants, so the `<pre>` must expose its `<code>` child.
function codeBlock(text, { userTurn = false, visible = true } = {}) {
  const code = { textContent: text };
  code.contains = (node) => node === code;
  const pre = {
    textContent: text,
    isConnected: true,
    contains: (node) => node === pre || node === code,
    getBoundingClientRect: () => (visible ? { width: 300, height: 40 } : { width: 0, height: 0 }),
    querySelectorAll: () => [code],
    closest: (selector) =>
      userTurn && selector.includes('data-message-author-role="user"') ? { userTurn: true } : null,
  };
  return pre;
}

// A terminal node whose whole text is one call, as `findShellCalls` sees it: it
// answers both the code selector list and the catch-all `'*'` scan.
function callNode(text, { visible = true } = {}) {
  const node = {
    textContent: text,
    isConnected: true,
    contains: (other) => other === node,
    getBoundingClientRect: () => (visible ? { width: 300, height: 40 } : { width: 0, height: 0 }),
  };
  node.querySelectorAll = (selector) => (selector === '*' ? [] : [node]);
  return node;
}

// Copilot's double render: a hidden plaintext span carrying the raw call and the
// visible rendered block, side by side with neither containing the other.
function copilotResponse(...nodes) {
  return {
    querySelectorAll: (selector) => (selector === '*' ? nodes : []),
  };
}

const PWD_CALL = '<shell_call cwd=".">pwd; ls -la</shell_call>';

// Without collapsing the pair, both siblings survived the containment check,
// got ordinals 0 and 1, hashed to two signatures, and the model received the
// same <shell_result> as two user turns.
test('a hidden plaintext copy and its visible block are one call', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const hidden = callNode(PWD_CALL, { visible: false });
  const visible = callNode(PWD_CALL);
  const calls = adapter.findShellCalls(copilotResponse(hidden, visible));

  assert.equal(calls.length, 1);
  // The visible copy is the one that must survive.
  assert.equal(calls[0].node, visible);
  assert.equal(calls[0].cmd, 'pwd; ls -la');
});

test('two visible blocks with the same command stay two calls', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const first = callNode(PWD_CALL);
  const second = callNode(PWD_CALL);
  const calls = adapter.findShellCalls(copilotResponse(first, second));

  assert.equal(calls.length, 2);
  assert.equal(calls[0].node, first);
  assert.equal(calls[1].node, second);
});

test('hidden-only duplicates collapse to one call', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const first = callNode(PWD_CALL, { visible: false });
  const second = callNode(PWD_CALL, { visible: false });
  const calls = adapter.findShellCalls(copilotResponse(first, second));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].node, first);
});

// The dedupe groups by call text, not by command alone: two different commands
// in one turn are never collapsed into each other.
test('different commands in one turn stay separate calls', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const hidden = callNode('<shell_call>uname -a</shell_call>', { visible: false });
  const visible = callNode(PWD_CALL);
  const calls = adapter.findShellCalls(copilotResponse(hidden, visible));

  assert.equal(calls.length, 2);
  // The array comes from the vm realm, so compare its elements, not its identity.
  assert.equal(calls[0].cmd, 'uname -a');
  assert.equal(calls[1].cmd, 'pwd; ls -la');
});

// A node with no measurable box cannot be proven hidden, so it is treated as
// visible; otherwise a shim (or an odd node) would be dropped from discovery.
test('an unmeasurable node is not mistaken for a hidden duplicate', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const measurable = callNode(PWD_CALL);
  const unmeasurable = {
    textContent: PWD_CALL,
    isConnected: true,
    contains: (other) => other === unmeasurable,
    querySelectorAll: () => [],
  };
  const calls = adapter.findShellCalls(copilotResponse(measurable, unmeasurable));

  // Both count as visible copies, so neither is collapsed away.
  assert.equal(calls.length, 2);
});

// The two selector lists the adapter asks for, dispatched on the selector text.
function documentFor({ primary = [], fallback = [] }) {
  return {
    querySelectorAll(selector) {
      return selector.includes('data-message-author-role="assistant"') ? primary : fallback;
    },
  };
}

function loadForDocument(provider, document, globals = {}) {
  return loadAdapterInSandbox(provider, {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    ...globals,
  });
}

test('anonymous renderer: a call-bearing code block is a response', () => {
  const block = codeBlock('<shell_call cwd=".">pwd && ls -la</shell_call>');
  const { adapter } = loadForDocument('chatgpt', documentFor({ fallback: [block] }));

  const responses = adapter.getModelResponses();
  assert.equal(responses.length, 1);
  assert.equal(responses[0], block);

  const calls = adapter.findShellCalls(responses[0]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'pwd && ls -la');
  assert.equal(calls[0].cwd, '.');
});

test('signed-in turns win: the fallback is never a union', () => {
  const turn = codeBlock('a reply with no call');
  const block = codeBlock('<shell_call>pwd</shell_call>');
  const { adapter } = loadForDocument(
    'chatgpt',
    documentFor({ primary: [turn], fallback: [block] }),
  );

  const responses = adapter.getModelResponses();
  assert.equal(responses.length, 1);
  assert.equal(responses[0], turn);
});

test('fallback keeps only call-bearing assistant blocks', () => {
  const prose = codeBlock('just some code, no call');
  const resultOnly = codeBlock('<shell_result exit_code="0">ok</shell_result>');
  const userCall = codeBlock('<shell_call>pwd</shell_call>', { userTurn: true });
  const call = codeBlock('<shell_call>pwd</shell_call>');
  // Fenced without a language label: the selector must still match.
  const unlabelled = codeBlock('<shell_call>ls</shell_call>');
  const { adapter } = loadForDocument(
    'chatgpt',
    documentFor({ fallback: [prose, resultOnly, userCall, call, unlabelled] }),
  );

  const responses = adapter.getModelResponses();
  assert.equal(responses.length, 2);
  assert.equal(responses[0], call);
  assert.equal(responses[1], unlabelled);
});

// Some builds nest a <pre> inside another element that also matches. Keeping
// both would duplicate the call and shift the response indices signatures use.
test('overlapping fallback matches collapse to the outermost block', () => {
  const call = codeBlock('<shell_call>pwd</shell_call>');
  const outer = {
    textContent: '<shell_call>pwd</shell_call>',
    isConnected: true,
    contains: (node) => node === outer || node === call,
    getBoundingClientRect: () => ({ width: 300, height: 40 }),
    querySelectorAll: () => [call],
    closest: () => null,
  };
  const { adapter } = loadForDocument('chatgpt', documentFor({ fallback: [call, outer] }));

  const responses = adapter.getModelResponses();
  assert.equal(responses.length, 1);
  assert.equal(responses[0], outer);
});

test('the bootstrap placeholder block is a response but yields no call', () => {
  const block = codeBlock('<shell_call cwd=".">command here</shell_call>');
  const { adapter } = loadForDocument('chatgpt', documentFor({ fallback: [block] }));

  const responses = adapter.getModelResponses();
  assert.equal(responses.length, 1);
  // The array comes from the vm realm, so compare its length, not its identity.
  assert.equal(adapter.findShellCalls(responses[0]).length, 0);
});

// A fallback response is only declared where the host tags no turns when signed
// out; a per-tab session is declared wherever a fresh chat keeps a bare path.
test('only chatgpt falls back to code blocks; new chats are tab-scoped', () => {
  assert.equal(loadConfig('chatgpt').fallbackResponseSelector, 'pre');
  for (const provider of ['gemini', 'claude', 'deepseek', 'copilot']) {
    assert.equal(loadConfig(provider).fallbackResponseSelector, undefined, `${provider}.fallbackResponseSelector`);
  }
  assert.equal(loadConfig('chatgpt').sessionScopedRoot, true);
  assert.equal(loadConfig('copilot').sessionScopedRoot, true);
  // Gemini's fresh signed-in chat lives at /app and moves to /app/<id> on the
  // first send, so the whole /app subtree is one tab session — a prefix, not a
  // single path, because scoping only "/app" would change the id on that move.
  assert.deepEqual(Array.from(loadConfig('gemini').sessionScopedPaths), ['']);
  assert.deepEqual(Array.from(loadConfig('gemini').sessionScopedPrefixes), ['/app']);
  // claude.ai gets its own path once the first message creates the chat, so the
  // id taken from that path is the real conversation. The fresh-path window is
  // left unscoped until it is confirmed against the live app; if it turns out to
  // outlast the send, claude.js switches to the copilot pattern
  // (sessionScopedRoot plus sessionScopedPaths ['', '/new']).
  for (const provider of ['claude', 'deepseek']) {
    assert.equal(loadConfig(provider).sessionScopedRoot, undefined, `${provider}.sessionScopedRoot`);
  }
  assert.equal(loadConfig('copilot').sessionScopedPrefixes, undefined, 'copilot.sessionScopedPrefixes');
  assert.equal(loadConfig('chatgpt').sessionScopedPrefixes, undefined, 'chatgpt.sessionScopedPrefixes');
});

// The copilot.com composer is a Lexical editor inside
// [data-test-id="chat-input-wrapper"]; the reply text carries data-message-id,
// and user turns are tagged data-testid="chatQuestion".
test('copilot selectors target the live lexical composer and reply turns', () => {
  const config = loadConfig('copilot');
  assert.ok(config.editorSelector.includes('#m365-chat-editor-target-element'));
  assert.ok(config.editorSelector.includes('[data-lexical-editor="true"]'));
  assert.equal(config.responseSelector, '[data-testid="copilot-message-reply-div"]');
  assert.ok(config.composerScopeSelector.includes('[data-test-id="chat-input-wrapper"]'));
});

// copilot.cloud.microsoft renders the same chat with a different composer:
// its Lexical span has no id, the wrapper is [data-chat-input-root], and the
// send/stop control is a localized type="button" inside [data-composer-send-slot]
// rather than a type="submit", so it must be declared structurally.
test('copilot selectors target the copilot.cloud.microsoft composer', () => {
  const config = loadConfig('copilot');
  assert.ok(config.editorSelector.includes('[data-chat-input-root] [data-lexical-editor="true"]'));
  assert.ok(config.sendButtonSelector.includes('[data-composer-send-slot] button'));
  assert.ok(config.stopButtonSelector.includes('[data-composer-send-slot] button[aria-label*="Arrêter" i]'));
  assert.ok(config.composerScopeSelector.includes('[data-chat-input-root]'));
});

// The send slot's button holds the stop control while a reply generates. A stop
// in the slot means the composer is busy, so the send is refused before anything
// is touched: neither the stop nor the send control is clicked.
test('copilot refuses to send while the send slot holds the stop control', async () => {
  const editor = new TextAreaElement();
  const clicked = [];
  const stop = {
    id: 'stop',
    disabled: false,
    isConnected: true,
    matches: (selector) => selector.includes('Arrêter'),
    getAttribute: () => 'Arrêter la génération',
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    click: () => clicked.push('stop'),
  };
  const send = {
    id: 'send',
    disabled: false,
    isConnected: true,
    matches: (selector) => selector.includes('[data-composer-send-slot]') && !selector.includes('Arrêter'),
    getAttribute: () => 'Envoyer',
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    click: () => {
      clicked.push('send');
      editor.value = '';
    },
  };
  const scope = {
    matches: (selector) => selector.includes('[data-chat-input-root]'),
    contains: (node) => node === stop || node === send,
    querySelectorAll: () => [],
  };
  Object.defineProperty(editor, 'parentElement', { get: () => scope, configurable: true });

  const InputEvent = class {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  const document = {
    querySelectorAll: (selector) => {
      // Both send and stop live in the same slot and match the declared send
      // selector; the stop one additionally matches the stop selector.
      if (selector.includes('[data-composer-send-slot]')) return [stop, send];
      if (selector.includes('data-lexical-editor')) return [editor];
      return [];
    },
  };

  const { adapter } = loadAdapterInSandbox('copilot', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent,
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'LLM is still generating');
  assert.deepEqual(clicked, []);
  assert.equal(editor.value, '');
});

// A fresh Copilot chat stays on /chat, so the path cannot separate two new
// chats; the id must be per-tab for both "/" and "/chat".
test('copilot scopes a fresh chat to a per-tab session on / and /chat', () => {
  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => map.set(key, String(value)),
    };
  };

  const storage = makeStorage();
  const chat = loadAdapterInSandbox('copilot', {
    location: { origin: 'https://copilot.com', pathname: '/chat' },
    sessionStorage: storage,
  }).adapter;
  assert.match(chat.getConversationId(), /^https:\/\/copilot\.com\/chat#session=[a-z0-9]+$/);
  // Stable across scans and reloads in the same tab.
  assert.equal(chat.getConversationId(), chat.getConversationId());

  // A created conversation path identifies itself and writes nothing.
  const writes = [];
  const conversation = loadAdapterInSandbox('copilot', {
    location: { origin: 'https://copilot.com', pathname: '/chat/conversation/8c47/' },
    sessionStorage: { getItem: () => null, setItem: (k, v) => writes.push([k, v]) },
  }).adapter;
  assert.equal(conversation.getConversationId(), 'https://copilot.com/chat/conversation/8c47');
  assert.deepEqual(writes, []);
});

// A virtualized message list unmounts old turns, so the array index shifts.
// Signatures must key on the stable data-message-id instead.
test('copilot keys a response signature on its stable message id', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  // The id sits on the turn itself...
  const own = { getAttribute: (name) => (name === 'data-message-id' ? 'msg-40a5' : null) };
  assert.equal(adapter.responseKey(own), 'msg-40a5');
  // ...or, in builds that render markdown, on a descendant of the turn.
  const nested = {
    getAttribute: () => null,
    querySelector: () => ({ getAttribute: () => 'msg-inner' }),
  };
  assert.equal(adapter.responseKey(nested), 'msg-inner');
  // A turn with no id falls back to the array index in content.js.
  assert.equal(adapter.responseKey({ getAttribute: () => null, querySelector: () => null }), null);
});

// The live claude.ai DOM: a tiptap/ProseMirror composer at
// [data-testid="chat-input"], a send control inside [data-cds-part="send-slot"]
// whose glyph is a span (so base.js's primary-action icon search misses it), and
// assistant turns carrying data-turn-key and data-is-streaming.
test('claude selectors target the live composer, send slot and assistant turns', () => {
  const config = loadConfig('claude');
  assert.ok(config.editorSelector.includes('div[data-testid="chat-input"][contenteditable="true"]'));
  assert.ok(config.responseSelector.includes('[data-testid="assistant-message"]'));
  assert.ok(config.sendButtonSelector.includes('[data-cds-part="send-slot"] button'));
  assert.ok(config.sendButtonSelector.includes('button[type="submit"]'));
  assert.ok(config.stopButtonSelector.includes('[data-is-streaming="true"]'));
  assert.ok(config.composerScopeSelector.includes('[data-cds-part="composer-card"]'));
  // #box is the same node's id but far too generic to select on.
  assert.equal(config.editorSelector.includes('#box'), false);
  // The React profiling wrapper must never become the response root: it is the
  // turn's ancestor, so the outermost dedupe would pick it and pull the copy /
  // read-aloud / retry toolbar into every response's text.
  assert.equal(config.responseSelector.includes('data-perf-row'), false);
});

// claude.ai's transcript is virtualized, so the array position stops identifying
// a turn once old rows unmount. The turn carries data-turn-key itself.
test('claude keys a response signature on its stable turn key', () => {
  const { adapter } = loadForDocument('claude', documentFor({}));
  const own = { getAttribute: (name) => (name === 'data-turn-key' ? '01a2-hub-reply' : null) };
  assert.equal(adapter.responseKey(own), '01a2-hub-reply');
  // A build that wraps the message still resolves through the descendant.
  const nested = {
    getAttribute: () => null,
    querySelector: (selector) => (selector === '[data-turn-key]' ? { getAttribute: () => '01a3-hub-reply' } : null),
  };
  assert.equal(adapter.responseKey(nested), '01a3-hub-reply');
  // A turn with no key falls back to the array index in content.js.
  assert.equal(adapter.responseKey({ getAttribute: () => null, querySelector: () => null }), null);
});

test('only claude renames the response key attribute', () => {
  assert.equal(loadConfig('claude').responseKeyAttribute, 'data-turn-key');
  for (const provider of ['chatgpt', 'gemini', 'deepseek', 'copilot']) {
    assert.equal(loadConfig(provider).responseKeyAttribute, undefined, provider);
  }
});

// The streaming flag lives on the assistant turn, so isStreaming never depends on
// a localized label. A finished turn carries "false" and must not read as live.
test('claude reports streaming from the assistant turn flag alone', () => {
  const streaming = {
    isConnected: true,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 600, height: 80 }),
  };
  const live = loadForDocument('claude', {
    querySelectorAll: (selector) => (selector.includes('data-is-streaming="true"') ? [streaming] : []),
  });
  assert.equal(live.adapter.isStreaming(), true);

  // A completed turn carries data-is-streaming="false", so the selector does not
  // match it and history never reads as a live reply.
  const idle = loadForDocument('claude', { querySelectorAll: () => [] });
  assert.equal(idle.adapter.isStreaming(), false);

  // A hidden one (an unmounted turn kept in the DOM) is not a live reply either.
  const hidden = loadForDocument('claude', {
    querySelectorAll: (selector) =>
      selector.includes('data-is-streaming="true"')
        ? [{ isConnected: true, getAttribute: () => null, getBoundingClientRect: () => ({ width: 0, height: 0 }) }]
        : [],
  });
  assert.equal(hidden.adapter.isStreaming(), false);
});

// A created chat lives at /chat/<uuid>, so the path identifies it and the id is
// taken straight from the URL.
test('claude scopes a created chat to its own path', () => {
  const writes = [];
  const conversation = loadAdapterInSandbox('claude', {
    location: { origin: 'https://claude.ai', pathname: '/chat/01a29f6b-3aff/' },
    sessionStorage: { getItem: () => null, setItem: (key, value) => writes.push([key, value]) },
  }).adapter;
  assert.equal(conversation.getConversationId(), 'https://claude.ai/chat/01a29f6b-3aff');
  assert.deepEqual(writes, []);
});

// Anonymous chats never leave "/", so the id must be scoped per tab; storage
// must survive a reload but not be shared across tabs.
test('chatgpt scopes a root-path chat to a per-tab session', () => {
  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => map.set(key, String(value)),
    };
  };

  const storage = makeStorage();
  const first = loadForDocument('chatgpt', documentFor({}), { sessionStorage: storage });
  const id = first.adapter.getConversationId();
  assert.match(id, /^https:\/\/chatgpt\.com#session=[a-z0-9]+$/);
  // Stable across scans.
  assert.equal(first.adapter.getConversationId(), id);
  // A reload shares the same tab storage.
  const reloaded = loadForDocument('chatgpt', documentFor({}), { sessionStorage: storage });
  assert.equal(reloaded.adapter.getConversationId(), id);
  // A fresh tab gets its own id.
  const otherTab = loadForDocument('chatgpt', documentFor({}), { sessionStorage: makeStorage() });
  assert.notEqual(otherTab.adapter.getConversationId(), id);
  // The chat is fresh either way.
  assert.equal(first.adapter.isFreshChat(), true);

  // With storage blocked the id has no nonce, but the chat is still the fresh one, not a conversation.
  const blocked = loadForDocument('chatgpt', documentFor({}), {
    sessionStorage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } },
  });
  assert.equal(blocked.adapter.getConversationId(), 'https://chatgpt.com');
  assert.equal(blocked.adapter.isFreshChat(), true);

  // A real conversation path identifies itself and writes nothing.
  const writes = [];
  const conversationStorage = {
    getItem: () => null,
    setItem: (key, value) => writes.push([key, value]),
  };
  const conversation = loadForDocument('chatgpt', documentFor({}), {
    sessionStorage: conversationStorage,
  });
  conversation.sandbox.location.pathname = '/c/abc-123';
  assert.equal(conversation.adapter.getConversationId(), 'https://chatgpt.com/c/abc-123');
  assert.deepEqual(writes, []);
});

// Minimal DOM shim: enough for insertAndSend to query, measure and click.
// A button may supply its own click to model a real submit (which clears the
// composer); otherwise the shared recorder is used.
function fakeDom({ editor, buttons, stopSelector }) {
  const clicked = [];
  const button = (el) => ({
    matches: () => false,
    getAttribute: () => null,
    ...el,
    click: () => {
      clicked.push(el.id);
      el.click?.();
    },
  });
  const buttons_ = buttons.map(button);
  const InputEvent = class {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  return {
    clicked,
    InputEvent,
    document: {
      querySelector: () => editor,
      querySelectorAll: (selector) => {
        // A stop lookup is a live-state probe; the editor lookup must find the
        // composer, not the buttons. Matched on /stop/i, not on one arm's
        // spelling, so the full stop selector — sprite arms included — is answered
        // with "nothing is streaming" instead of being handed a send button.
        if (selector === stopSelector || /stop/i.test(selector)) return [];
        if (selector.includes('textarea') || selector.includes('ProseMirror')) return [editor];
        return buttons_;
      },
    },
  };
}

class TextAreaElement {
  focus() {}
  dispatchEvent() {}
  get isConnected() {
    return true;
  }
  getBoundingClientRect() {
    return { width: 200, height: 40 };
  }
}

class InputElement extends TextAreaElement {}

// Mirrors the native textarea: `value` is a prototype accessor, so the adapter
// must reach it through getOwnPropertyDescriptor(...).set.
Object.defineProperty(TextAreaElement.prototype, 'value', {
  configurable: true,
  get() {
    return this._value ?? '';
  },
  set(next) {
    this._value = String(next);
  },
});

// A contenteditable composer whose lines are block elements, the way Lexical
// and ProseMirror render them: its textContent carries no newlines. Only the
// handler a test installs writes into it, so an unhandled write leaves it empty
// exactly as a real framework would.
class EditableElement {
  constructor() {
    this.nodes = [];
  }

  get isConnected() {
    return true;
  }

  // The adapter measures the editor and selects its contents; `getSelection`
  // supplies the throwaway selection.
  focus() {}
  getBoundingClientRect() {
    return { width: 600, height: 40 };
  }
  get lastText() {
    return this.nodes.map((line) => line.text).join('\n');
  }
  get textContent() {
    return this.nodes.map((line) => line.text).join('');
  }

  write(text) {
    this.nodes = String(text).split('\n').map((line) => ({ text: line }));
  }

  dispatchEvent(event) {
    this.handlers?.[event.type]?.(event);
    return true;
  }

  // Installs the in-page handlers for every event type the adapter dispatches.
  on(handlers) {
    this.handlers = handlers;
  }

  // The DOM fallback writes paragraphs; lines are read back from them.
  replaceChildren(...nodes) {
    const textOf = (node) =>
      node.textContent ||
      (node.children || []).map((child) => child.textContent || '').join('');
    this.nodes = nodes.map((node) => ({ text: textOf(node) }));
  }
}

// Globals for a real contenteditable composer. `handlers` maps the event type
// whose handler performs the insert to the code that writes it, and
// `onInsertText` models a build whose editing command does the same; recording
// both is how a test proves which path wrote the draft, and how many times.
// `editorSelector` is the fragment the provider's editor selector carries, so
// the same shim serves any contenteditable provider.
function editableDom(editor, { handlers = {}, onInsertText = null, editorSelector = 'data-lexical-editor' } = {}) {
  const commands = [];
  const created = [];
  editor.on(handlers);

  const InputEvent = class {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  const DataTransfer = class {
    constructor() {
      this.data = {};
    }
    setData(type, value) {
      this.data[type] = String(value);
    }
    getData(type) {
      return this.data[type] || '';
    }
  };
  const ClipboardEvent = class {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  const document = {
    querySelectorAll: (selector) =>
      selector.includes(editorSelector) ? [editor] : [],
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    createElement: (tag) => {
      created.push(tag);
      return { tagName: tag.toUpperCase(), textContent: '', children: [], appendChild(node) { this.children.push(node); } };
    },
    execCommand: (command, _showUI, value) => {
      commands.push(command);
      if (command === 'insertText') onInsertText?.(value);
      return command === 'insertText' ? Boolean(onInsertText) : false;
    },
  };
  return {
    commands,
    created,
    sandbox: {
      document,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      DataTransfer,
      ClipboardEvent,
      InputEvent,
      // The editor is a contenteditable, so the instanceof checks must miss.
      HTMLTextAreaElement: class {},
      HTMLInputElement: class {},
    },
  };
}

const COPIED_RESULT = [
  '<shell_result exit_code="0">',
  '````text',
  'think',
  '````',
  '</shell_result>',
].join('\n');

const copies = (editor) => (editor.textContent.match(/<shell_result/g) || []).length;

// Copilot's Lexical composer ingests a paste and renders each line as its own
// block, so the written text never carries newlines in textContent. The old
// check counted them, called the successful insert a failure, and laid the
// paragraphs down on top of the same <shell_result> — the model received the
// tool result twice. The paste alone must write the draft, exactly once.
test('a multi-line result is pasted into a framework composer exactly once', async () => {
  const editor = new EditableElement();
  const writes = [];
  // A framework handler writes the whole payload in the model; textContent then
  // exposes every line with no separators between them.
  const dom = editableDom(editor, {
    handlers: {
      paste: (event) => {
        writes.push('paste');
        editor.write(event.clipboardData.getData('text/plain'));
      },
    },
  });

  const { adapter } = loadAdapterInSandbox('copilot', dom.sandbox);
  const written = await adapter.insertDraft(COPIED_RESULT);

  assert.equal(written, true);
  assert.deepEqual(writes, ['paste']);
  // Neither fallback was needed, so neither could add a second copy.
  assert.deepEqual(dom.commands, []);
  assert.deepEqual(dom.created, []);
  assert.equal(editor.lastText, COPIED_RESULT);
  assert.equal(copies(editor), 1);
});

// A build that ignores the synthetic paste still has to get the draft written,
// so the editing command is tried next — once. When that command lands but the
// model collapses the newlines (the live copilot.cloud.microsoft behaviour),
// the composer is read back without them; the write must still count as done.
// Treating it as a failure is what laid the paragraphs down on top of it.
test('a command insert that collapses newlines is not repeated through the DOM', async () => {
  const editor = new EditableElement();
  const inserts = [];

  const dom = editableDom(editor, {
    handlers: {},
    onInsertText: (value) => {
      inserts.push(value);
      editor.write(value);
    },
  });

  const { adapter } = loadAdapterInSandbox('copilot', dom.sandbox);
  const written = await adapter.insertDraft(COPIED_RESULT);

  assert.equal(written, true);
  assert.deepEqual(dom.commands, ['insertText']);
  assert.equal(inserts.length, 1);
  // textContent carries no separators between the lines...
  assert.equal(editor.textContent.includes('\n'), false);
  // ...and the paragraph layout was never reached, so only one copy exists.
  assert.deepEqual(dom.created, []);
  assert.equal(copies(editor), 1);
});

// Builds that handle neither event still get their lines through the paragraph
// layout, and only there — the fallback is the single write, not an addition.
test('a composer that handlers ignore is filled through the paragraph layout', async () => {
  const editor = new EditableElement();
  const dom = editableDom(editor, { handlers: {} });

  const { adapter } = loadAdapterInSandbox('copilot', dom.sandbox);
  const written = await adapter.insertDraft(COPIED_RESULT);

  assert.equal(written, true);
  // Five lines become five paragraphs.
  assert.equal(dom.created.filter((tag) => tag === 'p').length, 5);
  assert.equal(editor.lastText, COPIED_RESULT);
  assert.equal(copies(editor), 1);
});

// The shape of the live bug: the paste is accepted but the composer paints it
// after a delay. Reading the DOM straight after the dispatch sees an empty box,
// so the next channel runs and the model receives the same <shell_result> twice
// — once collapsed, once as paragraphs. Waiting for the write to appear instead
// of sampling it once is what makes the second channel unreachable.
test('a paste painted after the dispatch is not written a second time', async () => {
  const editor = new EditableElement();
  const written_ = [];

  const dom = editableDom(editor, {
    handlers: {
      paste: (event) => {
        // The framework accepts the paste now and renders it a moment later.
        setTimeout(() => editor.write(event.clipboardData.getData('text/plain')), 60);
        written_.push('paste');
      },
    },
    onInsertText: (value) => {
      written_.push('insertText');
      editor.write(value);
    },
  });

  const { adapter } = loadAdapterInSandbox('copilot', dom.sandbox);
  const written = await adapter.insertDraft(COPIED_RESULT);

  assert.equal(written, true);
  // The command never ran: the composer was not provably empty-and-still-empty.
  assert.deepEqual(written_, ['paste']);
  assert.deepEqual(dom.created, []);
  assert.equal(copies(editor), 1);
});

// If a build ends up holding two copies anyway, the duplicate is removed before
// the turn is sent rather than being sent to the model. The clear follows the
// editing command (the path a real framework observes), so this models a build
// whose delete lands while its paste doubles.
test('a doubled composer is reduced to one copy before sending', async () => {
  const editor = new EditableElement();
  let doubled = false;
  const dom = editableDom(editor, {
    handlers: {
      paste: (event) => {
        const payload = event.clipboardData.getData('text/plain');
        if (!doubled) {
          doubled = true;
          // The first write lands twice (a model re-render over the DOM).
          const lines = payload.split('\n').map((line) => ({ text: line }));
          editor.nodes = lines.concat(lines);
          return;
        }
        editor.write(payload);
      },
    },
  });
  // The clear path is the editing command, which empties the model.
  dom.sandbox.document.execCommand = (command, _ui, value) => {
    dom.commands.push(command);
    if (command === 'delete') editor.nodes = [];
    if (command === 'insertText') editor.write(value);
    return true;
  };

  const { adapter } = loadAdapterInSandbox('copilot', dom.sandbox);
  const written = await adapter.insertDraft(COPIED_RESULT);

  assert.equal(written, true);
  assert.equal(copies(editor), 1);
  assert.equal(editor.lastText, COPIED_RESULT);
});

// A framework can render a healthy single copy and then re-render its model over
// the DOM a beat later. Checking only that one copy was visible when the insert
// resolved would let that second copy reach the model, so the count must hold.
test('a copy that doubles after landing is caught before sending', async () => {
  const editor = new EditableElement();
  const dom = editableDom(editor, {
    handlers: {
      paste: (event) => {
        const payload = event.clipboardData.getData('text/plain');
        editor.write(payload);
        // The model re-render lands 100ms later, well inside the stable window.
        setTimeout(() => {
          if (copies(editor) === 1) {
            editor.nodes = editor.nodes.concat(payload.split('\n').map((line) => ({ text: line })));
          }
        }, 100);
      },
    },
  });
  // The recovery channel can only write once; the re-render is what doubles it, so
  // it must be detected and the composer emptied rather than sent doubled.
  dom.sandbox.document.execCommand = (command, _ui, value) => {
    dom.commands.push(command);
    if (command === 'delete') editor.nodes = [];
    if (command === 'insertText') editor.write(value);
    return true;
  };

  const { adapter } = loadAdapterInSandbox('copilot', dom.sandbox);
  const written = await adapter.insertDraft(COPIED_RESULT);

  // Whatever the adapter decided, the composer must never hold two copies.
  assert.notEqual(copies(editor), 2);
  if (written !== true) assert.equal(copies(editor), 0);
});

// A build that cannot be brought to a single copy must not be sent at all: the
// panel reports it instead of letting the model read the result twice.
test('a composer stuck on two copies refuses to send', async () => {
  const editor = new EditableElement();
  const clicks = [];
  const send = {
    id: 'send',
    disabled: false,
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    click: () => clicks.push('send'),
  };
  const scope = {
    matches: (selector) => selector.includes('[data-chat-input-root]'),
    contains: () => false,
    querySelectorAll: () => [],
  };
  Object.defineProperty(editor, 'parentElement', { get: () => scope, configurable: true });

  const dom = editableDom(editor, {
    handlers: {
      paste: (event) => {
        const payload = event.clipboardData.getData('text/plain');
        // Every write lands twice, and the clear never sticks.
        const lines = payload.split('\n').map((line) => ({ text: line }));
        editor.nodes = lines.concat(lines);
      },
    },
  });
  const stopSelector = loadConfig('copilot').stopButtonSelector;
  const document = {
    ...dom.sandbox.document,
    querySelectorAll: (selector) =>
      selector === stopSelector
        ? []
        : selector.includes('[data-composer-send-slot]')
          ? [send]
        : selector.includes('data-lexical-editor')
          ? [editor]
          : [],
  };

  const { adapter } = loadAdapterInSandbox('copilot', { ...dom.sandbox, document });
  const result = await adapter.insertAndSend(COPIED_RESULT);

  assert.equal(result.ok, false);
  assert.match(result.error, /more than once/);
  // The doubled draft was never submitted.
  assert.deepEqual(clicks, []);
});

test('insertAndSend clicks a visible send button even when an earlier one is hidden', async () => {
  const editor = new TextAreaElement();
  // A sent message empties the composer; the adapter uses that as proof of a
  // real submit, so the shim must model it.
  const hidden = {
    id: 'hidden',
    disabled: false,
    isConnected: true,
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  };
  const visible = {
    id: 'visible',
    disabled: false,
    isConnected: true,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    click: () => {
      editor.value = '';
    },
  };
  const fake = fakeDom({ editor, buttons: [hidden, visible] });

  const { adapter } = loadAdapterInSandbox('chatgpt', {
    document: fake.document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: fake.InputEvent,
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  // The adapter builds its result inside the vm realm, so compare fields.
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.deepEqual(fake.clicked, ['visible']);
});

test('insertAndSend reports a composer that never submits instead of claiming success', async () => {
  const editor = new TextAreaElement();
  // The click lands but nothing clears the draft — the exact failure on the
  // composer-rows build, where the React form ignored the activation.
  const inert = {
    id: 'inert',
    disabled: false,
    isConnected: true,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
  };
  const fake = fakeDom({ editor, buttons: [inert] });

  const { adapter } = loadAdapterInSandbox('chatgpt', {
    document: fake.document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: fake.InputEvent,
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Composer did not submit');
  assert.deepEqual(fake.clicked, ['inert']);
  // The facts say the control was reachable and enabled, so the failure is the
  // send itself rather than the discovery of a control.
  assert.equal(result.facts.activated, true);
  assert.equal(result.facts.candidates[0].disabled, false);
  assert.equal(result.facts.candidates[0].visible, true);
  assert.equal(result.facts.editor.tag, '');
});

// The failure describes the octane control it could not submit through, so a
// live run explains itself: which attribute, whether the form was reachable.
test('a failed send reports the octane control facts', async () => {
  const editor = new TextAreaElement();
  const clicked = [];
  const submitted = [];
  const control = octaneControl({
    editor,
    // The form accepts the submit and starts nothing, so the draft stays: the
    // draft is the only evidence, and it says failure.
    onClick: () => clicked.push('click'),
    // Its requestSubmit runs but never empties the composer.
    onSubmit: (submitter) => submitted.push(submitter),
  });
  control.form = { requestSubmit: (submitter) => submitted.push(submitter) };
  const { adapter } = octaneSandbox(octaneDocument(editor, control));

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Composer did not submit');
  // The channel was the form, never a click, and it ran once.
  assert.deepEqual(clicked, []);
  assert.deepEqual(submitted, [control]);
  const [facts] = result.facts.candidates;
  assert.equal(facts.tag, 'BUTTON');
  assert.equal(facts.type, 'submit');
  assert.equal(facts.aria, 'Envoyer');
  assert.equal(facts.hasForm, true);
  assert.equal(facts.canRequestSubmit, true);
  assert.equal(result.facts.activated, true);
  assert.equal(result.facts.wasStreaming, false);
});

// A send that remounts the composer (a first message moves the chat to its own
// URL) leaves the node captured before the click holding the old draft. The
// submit did happen, so reading that detached node must not report a failure.
test('insertAndSend reads the live composer after a send remounts it', async () => {
  const oldEditor = new TextAreaElement();
  const newEditor = new TextAreaElement();
  let mounted = oldEditor;
  const button = {
    id: 'send',
    disabled: false,
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    click: () => {
      mounted = newEditor;
    },
  };
  const document = {
    querySelector: () => mounted,
    querySelectorAll: (selector) => {
      if (/stop/i.test(selector)) return [];
      if (selector.includes('textarea') || selector.includes('ProseMirror')) return [mounted];
      return [button];
    },
  };

  const { adapter } = loadAdapterInSandbox('chatgpt', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.equal(oldEditor.value, '<shell_result exit_code="0">ok</shell_result>');
  assert.equal(newEditor.value, '');
});

// The composer-rows build has no data-composer-submit, no test id, and a
// localized aria-label ("Envoyer"), so every declared send selector misses and
// the panel reported "Send button not found".
test('insertAndSend finds the composer submit button without a declared selector', async () => {
  const editor = new TextAreaElement();
  const clicked = [];
  const submit = {
    id: 'submit',
    disabled: false,
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    click: () => {
      clicked.push('submit');
      editor.value = '';
    },
  };
  const scope = {
    matches: (selector) => selector.includes('data-composer-footer-responsive'),
    querySelectorAll: () => [submit],
  };
  Object.defineProperty(editor, 'parentElement', { get: () => scope, configurable: true });

  const InputEvent = class {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  const document = {
    querySelectorAll: (selector) => {
      if (/stop/i.test(selector)) return [];
      if (selector.includes('textarea') || selector.includes('ProseMirror')) return [editor];
      // No declared send selector matches this build.
      return [];
    },
  };

  const { adapter } = loadAdapterInSandbox('chatgpt', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent,
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.deepEqual(clicked, ['submit']);
});

// A build with no discoverable send control at all is exactly what Enter is
// for. The gating that keeps Enter off a disabled button must not also silence
// it here, or a send the old path completed would be reported as failed.
test('Enter submits a composer whose send control cannot be found', async () => {
  const editor = new TextAreaElement();
  const entered = [];
  editor.dispatchEvent = (event) => {
    entered.push(event.type);
    if (event.type === 'keydown') editor.value = '';
    return true;
  };
  editor.focus = () => {};
  const document = {
    querySelector: () => editor,
    querySelectorAll: (selector) => {
      if (selector.includes('textarea') || selector.includes('ProseMirror')) return [editor];
      // No stop control and no send control: nothing to click, nothing to wait on.
      return [];
    },
  };

  const { adapter } = loadAdapterInSandbox('chatgpt', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    KeyboardEvent: class KeyboardEvent {
      constructor(type) {
        this.type = type;
      }
    },
    InputEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  // The key sequence reached the composer (the draft write dispatches an input).
  assert.deepEqual(entered.filter((type) => type !== 'input'), ['keydown', 'keypress', 'keyup']);
});

// The octane build's submit handler reads the SubmitEvent's own `submitter` and
// requires `target` to be the form, so a synthetic click is ignored. Its
// data-composer-primary-action control must therefore be submitted through the
// form: `requestSubmit(button)` is the gesture that produces exactly that shape.
const OCTANE_STOP = 'button[data-composer-primary-action]:has(use[href*="stop" i])';

// An octane send control: the form's submit button, stopped by nothing. `onClick`
// and `requestSubmit` record which channel ran, so a test can prove a control is
// never sent through both. The idle control matches no stop arm — the real one
// only reaches the stop state through a sprite the arms look for — and `stopping`
// models the same element after it swapped in that sprite.
function octaneControl({ editor, onClick, onSubmit, type = 'submit', form, stopping = false }) {
  const control = {
    tagName: 'BUTTON',
    type,
    disabled: false,
    isConnected: true,
    // While stopping, only the stop arm of the full selector matches — which is
    // what the send loop, composerReady and isStreaming each ask about.
    matches: (selector) =>
      stopping
        ? selector.includes(OCTANE_STOP)
        : selector.includes('data-composer-primary-action') && !/stop/i.test(selector),
    getAttribute: (name) => (name === 'aria-label' ? (stopping ? 'Arrêter' : 'Envoyer') : null),
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
  };
  control.click = () => {
    onClick?.();
    // A click reaches the button's own React handler, which this build ignores.
  };
  if (form !== null) {
    control.form = form ?? {
      requestSubmit: (submitter) => {
        onSubmit?.(submitter);
        editor.value = '';
      },
    };
  }
  return control;
}

function octaneDocument(editor, control) {
  return {
    querySelector: () => editor,
    querySelectorAll: (selector) => {
      // The stop probe and the stop arm of the declared send selector both look
      // for the sprite; an idle page has none.
      if (/stop/i.test(selector)) return [];
      if (selector.includes('textarea') || selector.includes('ProseMirror')) return [editor];
      return [control];
    },
  };
}

function octaneSandbox(document) {
  return loadAdapterInSandbox('chatgpt', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    KeyboardEvent: class KeyboardEvent {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    setTimeout,
    clearTimeout,
    Date,
  });
}

test('an octane send control is submitted through the composer form', async () => {
  const editor = new TextAreaElement();
  const clicked = [];
  const submitted = [];
  const control = octaneControl({
    editor,
    onClick: () => clicked.push('click'),
    onSubmit: (submitter) => submitted.push(submitter),
  });
  const { adapter } = octaneSandbox(octaneDocument(editor, control));

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.deepEqual(clicked, []);
  assert.deepEqual(submitted, [control]);
});

// A requestSubmit that throws synchronously dispatched nothing, so exactly one
// click must follow — never a click after a submit that may have worked.
test('a requestSubmit that throws falls back to exactly one click', async () => {
  const editor = new TextAreaElement();
  let clicks = 0;
  const control = octaneControl({ editor, onClick: () => { clicks += 1; editor.value = ''; } });
  control.form = {
    requestSubmit: () => {
      throw new Error('not a submit button');
    },
  };
  const { adapter } = octaneSandbox(octaneDocument(editor, control));

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.equal(clicks, 1);
});

// A control outside the declared channel (or a form without requestSubmit) keeps
// the pointer + click path the other builds rely on.
test('a send control outside the form channel still takes the click path', async () => {
  for (const shape of ['no-form', 'type-button']) {
    const editor = new TextAreaElement();
    const clicked = [];
    const submitted = [];
    const control = octaneControl({
      editor,
      onClick: () => {
        clicked.push('click');
        editor.value = '';
      },
      onSubmit: () => submitted.push('submit'),
      type: shape === 'type-button' ? 'button' : 'submit',
      form: shape === 'no-form' ? null : undefined,
    });
    const { adapter } = octaneSandbox(octaneDocument(editor, control));

    const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
    assert.equal(result.ok, true, shape);
    assert.deepEqual(clicked, ['click'], shape);
    assert.deepEqual(submitted, [], shape);
  }
});

// The stop state of that control is type="button", so the send arms can never
// match it; the stop arm must, or a streaming page would be clicked as send.
test('the octane control reads as stop only through its stop arm', () => {
  const editor = new TextAreaElement();
  // While generating the same element is type="button" with the stop sprite: it
  // matches no send arm, and only the primary-action stop arm sees it.
  const stopping = octaneControl({ editor, stopping: true, type: 'button' });
  const document = {
    querySelector: () => editor,
    querySelectorAll: (selector) => {
      if (selector === OCTANE_STOP) return [stopping];
      if (selector.includes('textarea') || selector.includes('ProseMirror')) return [editor];
      return [stopping];
    },
  };
  const { adapter } = octaneSandbox(document);
  assert.equal(adapter.isStreaming(), true);
  // A stream holds the composer, so no result may be pasted over it.
  assert.equal(adapter.composerReady(), false);
});

// The pasted stop control is the primary-action button with a localized label and
// an inline square (<path>, no <use>). The label and the square path identify it;
// the idle send button carries neither.
test('chatgpt recognises the localized Arrêter stop button', () => {
  const { sendButtonSelector, stopButtonSelector } = loadConfig('chatgpt');
  assert.ok(stopButtonSelector.includes('button[data-composer-primary-action][aria-label*="Arrêter" i]'));
  assert.ok(stopButtonSelector.includes('button[data-composer-primary-action]:has(svg path[d^="M4.5 5.75C4.5"])'));
  assert.ok(!sendButtonSelector.includes('data-composer-primary-action'));
});

// While generating, the composer is held by the stop control. insertAndSend must
// not focus, clear or write the editor, and must not click or press Enter: it
// reports a retryable busy result so the caller waits for the stream to end.
test('a generating chatgpt page holds the composer: insertAndSend writes nothing and asks for a retry', async () => {
  const editor = new TextAreaElement();
  let focused = 0;
  editor.focus = () => {
    focused += 1;
  };
  let clicks = 0;
  let submits = 0;
  const control = octaneControl({
    editor,
    stopping: true,
    type: 'button',
    onClick: () => {
      clicks += 1;
    },
    onSubmit: () => {
      submits += 1;
    },
  });
  const document = {
    querySelector: () => editor,
    querySelectorAll: (selector) =>
      selector.includes('textarea') || selector.includes('ProseMirror') ? [editor] : [control],
  };
  const { adapter } = octaneSandbox(document);
  assert.equal(adapter.isStreaming(), true);

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'LLM is still generating');
  assert.equal(result.retryable, true);
  assert.equal(result.busy, true);
  assert.equal(focused, 0);
  assert.equal(editor.value, '');
  assert.equal(clicks, 0);
  assert.equal(submits, 0);
});

// A build whose only control is disabled but whose composer can still be
// keyed: Enter is tried, is ignored, and the error must say so rather than
// "did not submit", which would send the caller looking for a submit handler
// that ran.
test('a composer that ignores Enter says so', async () => {
  const editor = new TextAreaElement();
  // Enter reaches the composer and changes nothing.
  editor.dispatchEvent = () => true;
  const disabled = {
    tagName: 'BUTTON',
    type: 'submit',
    disabled: true,
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
  };
  const document = {
    querySelector: () => editor,
    querySelectorAll: (selector) => {
      if (/stop/i.test(selector)) return [];
      if (selector.includes('textarea') || selector.includes('ProseMirror')) return [editor];
      return [disabled];
    },
  };
  const { adapter } = octaneSandbox(document);

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, false);
  // Enter is never spent while every control is disabled, and nothing else is
  // reachable: that is a control problem, not an ignored key.
  assert.equal(result.error, 'Send control is disabled or missing');
  assert.equal(result.retryable, undefined);
  assert.equal(result.facts.activated, false);
  assert.equal(result.facts.enterTried, false);
  assert.equal(result.facts.candidates.length, 1);
  assert.equal(result.facts.candidates[0].disabled, true);
});

// The same, with the control simply absent: with nothing to click, Enter is the
// composer's own gesture and gets its turn — and when it is ignored, the error
// names the key instead of the control.
test('Enter is tried when no control exists and reports when it was ignored', async () => {
  const editor = new TextAreaElement();
  editor.dispatchEvent = () => true;
  const document = {
    querySelector: () => editor,
    querySelectorAll: (selector) => (selector.includes('textarea') || selector.includes('ProseMirror') ? [editor] : []),
  };
  const { adapter } = octaneSandbox(document);

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Composer ignored Enter');
  assert.equal(result.retryable, undefined);
  assert.equal(result.facts.activated, false);
  assert.equal(result.facts.enterTried, true);
  assert.equal(result.facts.candidates.length, 0);
});

// A composer that empties only after the 1.5 s floor is a large paste, not a
// failure: the confirmation window scales with the payload so a paste of tens
// of kilobytes is not reported as unsent.
test('a large paste is given a longer confirmation window than a small result', async () => {
  const editor = new TextAreaElement();
  let clearsAt = 0;
  const send = {
    id: 'send',
    disabled: false,
    isConnected: true,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    click: () => {
      clearsAt = Date.now() + 2500;
    },
  };
  // The draft is consumed 2.5 s after the click: longer than the 1.5 s floor,
  // short of the ~4 s window a 24 KB paste earns.
  Object.defineProperty(editor, 'value', {
    configurable: true,
    get() {
      return clearsAt && Date.now() >= clearsAt ? '' : this._value ?? '';
    },
    set(next) {
      this._value = String(next);
    },
  });
  const fake = fakeDom({ editor, buttons: [send] });

  const { adapter } = loadAdapterInSandbox('chatgpt', {
    document: fake.document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: fake.InputEvent,
    setTimeout,
    clearTimeout,
    Date,
  });

  // 24 KB: the window scales to ~4 s, past the late clear.
  const result = await adapter.insertAndSend('x'.repeat(24000));
  assert.equal(result.ok, true);
  assert.deepEqual(fake.clicked, ['send']);
});

// "Generation started" is proof the draft was accepted even while the composer
// still shows it: Quill can paint the reply before it repaints the empty box.
// The stop control appears as a result of the click, which is the transition
// that counts.
test('a send is confirmed when the provider starts generating', async () => {
  const editor = new TextAreaElement();
  let stopVisible = false;
  const stop = {
    id: 'stop',
    disabled: false,
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
  };
  const send = {
    id: 'send',
    disabled: false,
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    // The submit starts generation and leaves the draft in the box.
    click: () => {
      stopVisible = true;
    },
  };
  const document = {
    querySelector: () => editor,
    querySelectorAll: (selector) => {
      if (selector.includes('stop-button')) return stopVisible ? [stop] : [];
      if (selector.includes('textarea') || selector.includes('ProseMirror')) return [editor];
      return [send];
    },
  };

  const { adapter } = loadAdapterInSandbox('gemini', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
});

// A stream that is already running holds the composer: the send is refused
// before the draft is written, so it can neither be read as a successful send
// nor leave a draft behind.
test('a stop control that was already there refuses the send', async () => {
  const editor = new TextAreaElement();
  const stop = {
    id: 'stop',
    disabled: false,
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
  };
  const send = {
    id: 'send',
    disabled: false,
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    click: () => {},
  };
  const document = {
    querySelector: () => editor,
    querySelectorAll: (selector) => {
      if (selector.includes('stop-button')) return [stop];
      if (selector.includes('textarea') || selector.includes('ProseMirror')) return [editor];
      return [send];
    },
  };

  const { adapter } = loadAdapterInSandbox('gemini', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'LLM is still generating');
  assert.equal(result.retryable, true);
  assert.equal(editor.value, '');
});

// Quill disables its send control while it ingests a large paste. Burning the
// single Enter attempt then would submit nothing, and the button — by now
// enabled — would find Enter already marked tried. Enter must wait for an
// enabled control, and the control must be the one that sends.
test('Enter is not spent while the send control is still disabled', async () => {
  const editor = new TextAreaElement();
  const entered = [];
  let enabledAt = Date.now() + 300;
  const send = {
    id: 'send',
    isConnected: true,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    get disabled() {
      return Date.now() < enabledAt;
    },
    matches: () => false,
    click: () => {
      // A click before the button is enabled does not send anything.
      if (Date.now() >= enabledAt) editor.value = '';
    },
  };
  // The control is present the whole time and merely disabled — the state
  // Quill is in while it ingests a large paste.
  const document = {
    querySelector: () => editor,
    querySelectorAll: (selector) => {
      if (/stop/i.test(selector)) return [];
      if (selector.includes('textarea') || selector.includes('ProseMirror')) return [editor];
      return [send];
    },
  };
  const fake = {
    entered,
    InputEvent: class {
      constructor(type, init) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    document,
  };

  const { adapter } = loadAdapterInSandbox('chatgpt', {
    document: fake.document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    // Only the presence of the constructor is required for Enter to be offered.
    KeyboardEvent: class KeyboardEvent {
      constructor(type) {
        this.type = type;
        entered.push(type);
      }
    },
    InputEvent: fake.InputEvent,
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  // Enter never fired: the enabled button did the job on its own.
  assert.deepEqual(entered, []);
  // The control existed the whole time; only its enabled state changed.
  assert.ok(Date.now() >= enabledAt);
});

// The retry path needs the transcript to say whether a result landed. Providers
// that declare user turns answer; the rest return "unknown", never "absent".
test('hasUserTurn reports whether the message is already a user turn', () => {
  const turns = [
    geminiTurn('user-query', 'set the goal and run it', { textSelector: 'user-query-content' }),
    geminiTurn('model-response', '<shell_call id="1" cwd=".">pwd</shell_call>'),
  ];
  const { adapter } = loadForDocument('gemini', geminiPage({ turns }));

  assert.equal(adapter.hasUserTurn('set the goal and run it'), true);
  // Whitespace is compared away, as the transcript itself renders it.
  assert.equal(adapter.hasUserTurn('set  the goal\nand run it'), true);
  assert.equal(adapter.hasUserTurn('<shell_result id="9">never sent</shell_result>'), false);

  // The sent result itself is read back from the page as it was pasted, so a
  // landed result cannot look absent and be sent a second time.
  const landed = loadForDocument(
    'gemini',
    geminiPage({
      turns: [geminiTurn('user-query', 'the result body', { textSelector: 'user-query-content' })],
    }),
  );
  assert.equal(landed.adapter.hasUserTurn('the result body'), true);

  // A provider that declares no user turns cannot tell either way.
  for (const provider of ['deepseek', 'copilot']) {
    assert.equal(loadForDocument(provider, documentFor({})).adapter.hasUserTurn('anything'), null, provider);
  }
});

// A markdown renderer that turns <shell_call …> into its own element removes
// the markup from the shown turn. Comparing raw text would read every landed
// message as absent, which with a retry in place is a duplicate send.
test('hasUserTurn matches a turn whose markup was consumed by the renderer', () => {
  const prompt = 'You are an autonomous agent. <shell_call id="2" cwd=".">command here</shell_call> Then wait.';
  // The renderer kept the bodies and dropped the tags.
  const turn = geminiTurn('user-query', 'You are an autonomous agent. command here Then wait.', {
    textSelector: 'user-query-content',
  });
  const { adapter } = loadForDocument('gemini', geminiPage({ turns: [turn] }));
  assert.equal(adapter.hasUserTurn(prompt), true);

  // A needle that is nothing but tags has no text to compare: never "absent".
  assert.equal(adapter.hasUserTurn('<shell_goal id="1" action="clear"></shell_goal>'), null);
});

// A ChatGPT user turn as the octane build renders it: <div data-user-message-bubble>
// wrapping the sent text. The message is passed whole, so the same helper serves
// the raw paste and the case where a renderer consumed the tags.
function chatgptUserTurn(text) {
  return {
    isConnected: true,
    textContent: text,
    matches: (selector) => selector.includes('data-user-message-bubble'),
    getBoundingClientRect: () => ({ width: 600, height: 80 }),
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

// ChatGPT confirms a delivery from the transcript too, which is what lets a
// failed send be retried once instead of dropped. The octane build marks the
// user turn with data-user-message-bubble; the classic app keeps
// data-message-author-role="user".
test('chatgpt declares its user turns and confirms a landed result', () => {
  const config = loadConfig('chatgpt');
  assert.equal(config.userTurnSelector, '[data-message-author-role="user"], [data-user-message-bubble]');
  // Delivery re-pastes a sent result and reads its own tail back: a renderer
  // that consumes the <shell_result> tag into an element must not make a landed
  // result look absent, which would send it twice.
  const sent = '<shell_result id="1" exit_code="0">/home/me</shell_result>';
  const turn = chatgptUserTurn('/home/me');
  const { adapter } = loadForDocument('chatgpt', {
    querySelectorAll: (selector) => (selector.includes('data-user-message-bubble') ? [turn] : []),
  });
  assert.equal(adapter.hasUserTurn(sent), true);
  assert.equal(adapter.hasUserTurn('<shell_result id="9">never sent</shell_result>'), false);
});

// Whether the conversation already carries its core prompt is what keeps Stop on
// the panel after a reload the URL map cannot explain (the chat moved to
// /uc/<uuid>). The marker is a <shell_call>, which every core prompt has and a
// delivered result never does.
test('hasCorePrompt reads the core prompt from the transcript', () => {
  const corePrompt = chatgptUserTurn(
    'You are an autonomous coding agent... <shell_call id="2" cwd="." timeout="120">command here</shell_call> ...',
  );
  const page = (turns) => ({ querySelectorAll: (selector) => (selector.includes('data-user-message-bubble') ? turns : []) });

  const prompted = loadForDocument('chatgpt', page([corePrompt]));
  assert.equal(prompted.adapter.hasCorePrompt(), true);

  // Only results are user turns: the prompt was not sent in this conversation.
  const delivered = loadForDocument('chatgpt', page([chatgptUserTurn('<shell_result id="1" exit_code="0">ok</shell_result>')]));
  assert.equal(delivered.adapter.hasCorePrompt(), false);

  const empty = loadForDocument('chatgpt', page([]));
  assert.equal(empty.adapter.hasCorePrompt(), false);

  // A provider that declares no user turns cannot tell, and must never be read as "no prompt".
  for (const provider of ['deepseek', 'copilot']) {
    assert.equal(loadForDocument(provider, documentFor({})).adapter.hasCorePrompt(), null, provider);
  }
});

// The core prompt sent through a fresh route lands under its own id, so the
// transcript and not the URL decides. Gemini declares its turns the same way.
test('hasCorePrompt answers for a provider that declares user turns', () => {
  const turns = [geminiTurn('user-query', '<shell_call id="1">pwd</shell_call>', { textSelector: 'user-query-content' })];
  assert.equal(loadForDocument('gemini', geminiPage({ turns })).adapter.hasCorePrompt(), true);
});

// Gemini confirms a delivery the same way Claude does: the page declares its
// user turns so the retry path can read them. Without these keys hasUserTurn
// would return null on Gemini, and a first message — which moves a fresh chat
// from /app to /app/<id> — could be sent twice.
test('gemini declares the signed-in user turn selectors', () => {
  const config = loadConfig('gemini');
  assert.equal(config.userTurnSelector, 'user-query');
  assert.equal(config.userTurnTextSelector, 'user-query-content, .query-text');
});

// The live deepseek composer ships as `<textarea name="search"
// placeholder="Message à DeepSeek">` with a div[role="button"] send control.
// Its disabled state is only the ds-button--disabled class, so the adapter must
// both find that control and skip it while it is disabled.
test('deepseek insertAndSend finds the live textarea and div-role send control', async () => {
  const editor = new TextAreaElement();
  const disabled = {
    id: 'disabled',
    disabled: false,
    isConnected: true,
    getBoundingClientRect: () => ({ width: 34, height: 34 }),
    matches: (selector) => selector === '.ds-button--disabled',
    getAttribute: () => null,
  };
  const send = {
    id: 'send',
    disabled: false,
    isConnected: true,
    getBoundingClientRect: () => ({ width: 34, height: 34 }),
    matches: (selector) => selector === 'div[role="button"].ds-button--primary',
    getAttribute: () => null,
    click: () => {
      editor.value = '';
    },
  };
  const fake = fakeDom({ editor, buttons: [disabled, send], stopSelector: loadConfig('deepseek').stopButtonSelector });

  const { adapter } = loadAdapterInSandbox('deepseek', {
    document: fake.document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: fake.InputEvent,
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.deepEqual(fake.clicked, ['send']);
});

// Copilot's composer is a Lexical contenteditable inside
// [data-test-id="chat-input-wrapper"]. The send control carries no stable id
// and a localized label, so it is only reachable through the structural search
// scoped to that wrapper.
test('copilot insertAndSend finds the submit control inside the composer wrapper', async () => {
  const editor = new TextAreaElement();
  const clicked = [];
  const submit = {
    id: 'submit',
    disabled: false,
    isConnected: true,
    matches: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    click: () => {
      clicked.push('submit');
      editor.value = '';
    },
  };
  const scope = {
    matches: (selector) => selector.includes('[data-test-id="chat-input-wrapper"]'),
    querySelectorAll: () => [submit],
  };
  Object.defineProperty(editor, 'parentElement', { get: () => scope, configurable: true });

  const InputEvent = class {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  const document = {
    querySelectorAll: (selector) => {
      if (/stop/i.test(selector)) return [];
      if (selector.includes('m365-chat-editor-target-element')) return [editor];
      // No declared send selector matches this build (localized label).
      return [];
    },
  };

  const { adapter } = loadAdapterInSandbox('copilot', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent,
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.deepEqual(clicked, ['submit']);
});

// copilot.cloud.microsoft: the send control is a localized type="button" in
// [data-composer-send-slot] (which base.js's structural type="submit" search
// would never reach). The declared slot selector must find it.
test('copilot insertAndSend clicks the localized send-slot control', async () => {
  const editor = new TextAreaElement();
  const clicked = [];
  const send = {
    id: 'send-slot',
    disabled: false,
    isConnected: true,
    // The declared selector matches; it is not a type="submit".
    matches: (selector) =>
      selector.includes('[data-composer-send-slot]') && !selector.includes('Arrêter'),
    getAttribute: () => 'Envoyer',
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    click: () => {
      clicked.push('send-slot');
      editor.value = '';
    },
  };
  // Scope is the composer root; it exposes no structural submit control.
  const scope = {
    matches: (selector) => selector.includes('[data-chat-input-root]'),
    contains: (node) => node === send,
    querySelectorAll: () => [],
  };
  Object.defineProperty(editor, 'parentElement', { get: () => scope, configurable: true });

  const InputEvent = class {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  const document = {
    querySelectorAll: (selector) => {
      if (/stop/i.test(selector)) return [];
      if (selector.includes('[data-composer-send-slot]')) return [send];
      if (selector.includes('data-lexical-editor')) return [editor];
      return [];
    },
  };

  const { adapter } = loadAdapterInSandbox('copilot', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent,
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.deepEqual(clicked, ['send-slot']);
});

// The div-role selector is page-global, so a primary control elsewhere (a
// sidebar "New chat", a CTA) also matches. Clicking one would wipe the draft,
// so only a control inside the editor's own container may be activated.
test('deepseek never clicks a primary control outside the composer', async () => {
  const editor = new TextAreaElement();
  const sendable = () => ({
    disabled: false,
    isConnected: true,
    getBoundingClientRect: () => ({ width: 34, height: 34 }),
    matches: () => false,
    getAttribute: () => null,
    click: () => {
      editor.value = '';
    },
  });
  const stray = { ...sendable(), id: 'stray', click: () => {} };
  const inside = { ...sendable(), id: 'inside', click: () => { editor.value = ''; } };
  const clicked = [];
  for (const button of [stray, inside]) {
    const base = button.click;
    button.click = () => {
      clicked.push(button.id);
      base();
    };
  }

  // textarea -> gutter/wrapper -> the input card that also holds the button.
  const card = {
    matches: () => false,
    contains: (node) => node === inside,
    querySelectorAll: () => [],
  };
  const wrapper = { parentElement: card, matches: () => false, contains: () => false };
  Object.defineProperty(editor, 'parentElement', { get: () => wrapper, configurable: true });

  const InputEvent = class {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  const stopSelector = loadConfig('deepseek').stopButtonSelector;
  const document = {
    querySelectorAll: (selector) => {
      if (selector === stopSelector || /stop/i.test(selector)) return [];
      if (selector.includes('textarea')) return [editor];
      // Both the page CTA and the composer's control match the declaration.
      return [stray, inside];
    },
  };

  const { adapter } = loadAdapterInSandbox('deepseek', {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent,
    setTimeout,
    clearTimeout,
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.deepEqual(clicked, ['inside']);
});

// A goal is a candidate like a call: it carries its kind, id and action, and dedupes the same way.
const GOAL_BLOCK = '<shell_goal id="3" action="set">ship the parser</shell_goal>';

test('a shell_goal block is a candidate carrying its kind, id and action', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const calls = adapter.findShellCalls(copilotResponse(callNode(GOAL_BLOCK)));
  assert.equal(calls.length, 1);
  assert.deepEqual(
    { kind: calls[0].kind, id: calls[0].id, action: calls[0].action, cmd: calls[0].cmd },
    { kind: 'goal', id: '3', action: 'set', cmd: 'ship the parser' },
  );
});

test('a hidden copy and a visible copy of one goal are one call', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const calls = adapter.findShellCalls(copilotResponse(callNode(GOAL_BLOCK, { visible: false }), callNode(GOAL_BLOCK)));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'goal');
});

test('an exec call and a goal with the same id and text stay separate calls', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const exec = callNode('<shell_call id="3" cwd=".">ship the parser</shell_call>');
  const calls = adapter.findShellCalls(copilotResponse(exec, callNode(GOAL_BLOCK)));
  // The adapter runs in a vm realm, so copy the array before comparing it.
  assert.deepEqual(JSON.parse(JSON.stringify(calls.map((c) => c.kind))), ['exec', 'goal']);
});

test('a goal quoting the placeholder body is not a call', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const calls = adapter.findShellCalls(copilotResponse(callNode('<shell_goal id="1" action="set">goal text</shell_goal>')));
  assert.equal(calls.length, 0);
});

// The bug a user hit: one clear rendered as two copies in two turns reached a
// scan together — the executed set is only written once a call has run — and the
// model was sent two "Goal cleared" results for the one call it made. Two
// visible copies stay two adapter candidates, so the collapse happens where a
// batch is assembled, and the id is what proves they are the same call.
test('one goal rendered in two turns is one call to run, not two', () => {
  const CLEAR = '<shell_goal id="5" action="clear"></shell_goal>';
  const { adapter, sandbox } = loadForDocument('copilot', documentFor({}));

  // The scan's own shape: each turn's calls, keyed and ordinated as content.js
  // does, so two turns produce two different signatures for one call.
  const pending = [];
  for (const [index, key] of [['0', 'turn-a'], ['1', 'turn-b']]) {
    const calls = adapter.findShellCalls(copilotResponse(callNode(CLEAR)));
    calls.forEach((call, ordinal) => {
      pending.push({
        ...call,
        signature: sandbox.ShellBridgeProtocol.signatureOf('conv', key, ordinal, call.cmd, call.cwd),
      });
    });
  }
  assert.equal(pending.length, 2, 'both copies are candidates before the batch is assembled');

  const calls = sandbox.ShellBridgeProtocol.uniqueCalls(pending);
  assert.equal(calls.length, 1);
  assert.deepEqual({ kind: calls[0].kind, id: calls[0].id, action: calls[0].action }, { kind: 'goal', id: '5', action: 'clear' });
});

// --- batched calls ------------------------------------------------------------

// A block with several calls is one code block, so every call of it is a
// candidate that shares that block node. Document order and ordinals must stay
// stable: content.js hashes the ordinal into each call's signature.
const BATCH_TEXT = [
  '<shell_call id="1" cwd=".">git status</shell_call>',
  '<shell_call id="2" cwd=".">git log --oneline -5</shell_call>',
].join('\n');

test('two calls in one block yield two candidates sharing that node', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const block = callNode(BATCH_TEXT);
  const calls = adapter.findShellCalls(copilotResponse(block));

  assert.equal(calls.length, 2);
  assert.equal(calls[0].node, block);
  assert.equal(calls[1].node, block);
  assert.deepEqual(
    { cmds: [calls[0].cmd, calls[1].cmd], ids: [calls[0].id, calls[1].id] },
    { cmds: ['git status', 'git log --oneline -5'], ids: ['1', '2'] },
  );
});

test('batched calls keep document order across blocks', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const first = callNode('<shell_call id="1">pwd</shell_call>');
  const second = callNode('<shell_call id="2">ls</shell_call>\n<shell_call id="3">uname -a</shell_call>');
  const calls = adapter.findShellCalls(copilotResponse(first, second));

  assert.deepEqual(JSON.parse(JSON.stringify(calls.map((c) => c.cmd))), ['pwd', 'ls', 'uname -a']);
  // The ordinals content.js hashes are the positions in this same array.
  assert.deepEqual(JSON.parse(JSON.stringify(calls.map((c) => c.id))), ['1', '2', '3']);
});

test('a code block with a call in prose runs that call', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const prose = callNode('Run <shell_call id="1">pwd</shell_call> to see where you are.');
  const calls = adapter.findShellCalls(copilotResponse(prose));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'pwd');
});

test('a batch quoted twice by a hidden copy and its visible block is four calls, not two', () => {
  const { adapter } = loadForDocument('copilot', documentFor({}));
  const hidden = callNode(BATCH_TEXT, { visible: false });
  const visible = callNode(BATCH_TEXT);
  const calls = adapter.findShellCalls(copilotResponse(hidden, visible));

  // The hidden render is dropped; the visible one still carries both calls.
  assert.equal(calls.length, 2);
  assert.equal(calls[0].node, visible);
  assert.equal(calls[1].node, visible);
});

// A Gemini turn is <user-query> or <model-response>; the user turn's text sits
// in <user-query-content>, the reply's in <message-content>.
function geminiTurn(tag, text, { textSelector = 'message-content' } = {}) {
  const content = { textContent: text };
  const turn = {
    textContent: `controls ${text}`,
    isConnected: true,
    matches: (selector) => selector === tag,
    getBoundingClientRect: () => ({ width: 600, height: 80 }),
    contains: (node) => node === turn || node === content,
    // The adapter declares its text selectors as lists ("user-query-content,
    // .query-text"), so the fake matches on membership rather than equality.
    querySelector: (selector) => (selector.split(',').map((part) => part.trim()).includes(textSelector) ? content : null),
    querySelectorAll: () => [],
  };
  return turn;
}

// The signed-in Gemini chat, showing the given turns.
function geminiPage({ turns = [] } = {}) {
  return {
    querySelectorAll(selector) {
      if (selector === 'user-query') return turns.filter((turn) => turn.matches('user-query'));
      return [];
    },
    querySelector: () => null,
  };
}

// Every provider keeps its own conversation now, so no adapter declares the
// keys of the removed history-replay path, and no module exports its helpers.
test('no adapter declares a replay key', () => {
  for (const provider of ADAPTERS) {
    const config = loadConfig(provider);
    for (const key of Object.keys(config)) {
      assert.ok(!key.startsWith('replay'), `${provider}.${key}`);
    }
  }
  const { adapter } = loadForDocument('gemini', geminiPage({}));
  assert.equal(typeof adapter.buildPrompt, 'undefined');
  assert.equal(typeof adapter.getTranscript, 'undefined');
});

// A fresh signed-in Gemini chat lives at /app and moves to /app/<id> on the
// first send — the id segment appears after the page is loaded. Every path in
// that window must resolve to the same conversation id in the tab, or the goal
// is orphaned and a delivered result reads as "Conversation changed" exactly
// when confirmation is needed.
test('gemini keeps one conversation id across /app and /app/<id>', () => {
  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => map.set(key, String(value)),
    };
  };
  const sessionStorage = makeStorage();
  const load = (pathname) => loadAdapterInSandbox('gemini', {
    location: { origin: 'https://gemini.google.com', pathname },
    sessionStorage,
  }).adapter;

  const fresh = load('/app').getConversationId();
  assert.match(fresh, /#session=[a-z0-9]+$/);
  // The same tab renders its nonce again after the URL moves, before and after
  // the id segment exists.
  const nonce = fresh.split('#session=')[1];
  assert.equal(load('/app/abc123').getConversationId(), `https://gemini.google.com/app/abc123#session=${nonce}`);
  assert.equal(load('/app').getConversationId(), `https://gemini.google.com/app#session=${nonce}`);
  // Another tab starts its own chat and gets its own nonce.
  const otherTab = loadAdapterInSandbox('gemini', {
    location: { origin: 'https://gemini.google.com', pathname: '/app' },
    sessionStorage: makeStorage(),
  }).adapter;
  assert.notEqual(otherTab.getConversationId().split('#session=')[1], nonce);
  // A sibling path that only shares the characters is not part of the chat.
  const elsewhere = loadAdapterInSandbox('gemini', {
    location: { origin: 'https://gemini.google.com', pathname: '/apples' },
    sessionStorage,
  }).adapter;
  assert.equal(elsewhere.getConversationId(), 'https://gemini.google.com/apples');
});

// A large paste is painted later than a one-line result. The insert must still
// report success instead of abandoning the write and trying a second channel.
test('a large paste that paints late is written once and accepted', async () => {
  const editor = new EditableElement();
  const writes = [];
  const dom = editableDom(editor, {
    // Gemini's composer is the Quill node of <rich-textarea>.
    editorSelector: 'ql-editor',
    handlers: {
      paste: (event) => {
        const payload = event.clipboardData.getData('text/plain');
        writes.push(payload.length);
        // 20 KB of text takes Quill far longer than a one-line result.
        setTimeout(() => editor.write(payload), 1200);
      },
    },
  });
  const { adapter } = loadAdapterInSandbox('gemini', dom.sandbox);

  const payload = `<shell_result id="1" exit_code="0">${'x'.repeat(20000)}</shell_result>`;
  const written = await adapter.insertDraft(payload);

  assert.equal(written, true);
  assert.equal(writes.length, 1);
  assert.equal(editor.lastText, payload);
});

// --- the goal loop's DOM primitives ------------------------------------------

// One assistant turn with a key, as Claude stamps data-turn-key on the turn.
function keyedTurn(text, key) {
  return {
    textContent: text,
    isConnected: true,
    contains: () => false,
    getAttribute: (name) => (name === 'data-turn-key' ? key : null),
    getBoundingClientRect: () => ({ width: 600, height: 80 }),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function claudeAssistantPage(turns) {
  return {
    querySelectorAll: (selector) =>
      selector.includes('data-testid="assistant-message"') || selector.includes('data-cds="AssistantMessage"')
        ? turns
        : [],
  };
}

test('newestResponseSample reports the last turn count, key and length', () => {
  const { adapter } = loadForDocument(
    'claude',
    claudeAssistantPage([keyedTurn('first', 't1'), keyedTurn('second reply', 't2')]),
  );
  // Plain fields, not a cross-realm object, so the comparison is field by field.
  const sample = adapter.newestResponseSample();
  assert.equal(sample.count, 2);
  assert.equal(sample.key, 't2');
  assert.equal(sample.length, 12);
});

test('newestResponseSample is null with no reply and keys on data-turn-key', () => {
  const empty = loadForDocument('claude', claudeAssistantPage([])).adapter;
  assert.equal(empty.newestResponseSample(), null);

  const { adapter } = loadForDocument('claude', claudeAssistantPage([keyedTurn('only', 'abc-hub-reply')]));
  assert.equal(adapter.newestResponseSample().key, 'abc-hub-reply');
});

test('draftText reads a textarea value and a contenteditable text', () => {
  const textarea = new TextAreaElement();
  textarea.value = 'half a message';
  const withTextarea = loadAdapterInSandbox('deepseek', {
    document: { querySelectorAll: (selector) => (selector.includes('textarea') ? [textarea] : []) },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
  }).adapter;
  assert.equal(withTextarea.draftText(), 'half a message');

  const editable = new EditableElement();
  editable.write('a draft');
  const withEditable = loadAdapterInSandbox('copilot', {
    document: { querySelectorAll: (selector) => (selector.includes('lexical') ? [editable] : []) },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
  }).adapter;
  assert.equal(withEditable.draftText(), 'a draft');
});

test('draftText is empty when the page has no editor', () => {
  const { adapter } = loadForDocument('claude', documentFor({}));
  assert.equal(adapter.draftText(), '');
});

// DeepSeek declares both the send control and the stop state on the same
// div[role="button"].ds-button--primary, which is exactly the swap composerReady
// must notice. `editor` is the live textarea, `control` the primary control.
function declaredControlDocument(editor, control) {
  const STOP = 'ds-button--primary:has(svg rect)';
  const SEND = 'div[role="button"].ds-button--primary';
  return {
    querySelectorAll: (selector) => {
      if (selector === STOP) return control.stop ? [control] : [];
      if (selector === SEND) return [control];
      if (selector.includes('textarea')) return [editor];
      return [];
    },
  };
}

test('composerReady is false when the only control is acting as stop', () => {
  const editor = new TextAreaElement();
  Object.defineProperty(editor, 'parentElement', { get: () => null, configurable: true });
  const control = {
    stop: true,
    disabled: false,
    isConnected: true,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    matches: (selector) => selector === 'div[role="button"].ds-button--primary:has(svg rect)',
  };
  const { adapter } = loadForDocument('deepseek', declaredControlDocument(editor, control), {
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
  });
  assert.equal(adapter.composerReady(), false);
});

test('composerReady is true for an enabled send control and false when it is disabled', () => {
  const editor = new TextAreaElement();
  Object.defineProperty(editor, 'parentElement', { get: () => null, configurable: true });
  let disabled = false;
  const control = {
    stop: false,
    get disabled() {
      return disabled;
    },
    isConnected: true,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    // The exact send selector only: the stop selector is a `:has(svg rect)`
    // variant of it, and a prefix match would report this idle control as stop.
    matches: (selector) => selector === 'div[role="button"].ds-button--primary',
  };
  const { adapter } = loadForDocument('deepseek', declaredControlDocument(editor, control), {
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
  });
  assert.equal(adapter.composerReady(), true);
  disabled = true;
  assert.equal(adapter.composerReady(), false);
});

test('composerReady is null with no editor', () => {
  const { adapter } = loadForDocument('claude', documentFor({}));
  assert.equal(adapter.composerReady(), null);
});
