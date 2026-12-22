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
  for (const file of ['protocol.js', 'base.js', `${provider}.js`]) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'adapters', file), 'utf8');
    vm.runInContext(source, sandbox, { filename: file });
  }
  return sandbox.ShellBridgeAdapter;
}

function loadAdapterInSandbox(provider, globals = {}) {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.location = { origin: 'https://chatgpt.com', pathname: '/' };
  // The insert path awaits a task beat; the vm has no timers unless a test
  // supplies them. Only the globals a plain browser always has are defaulted.
  Object.assign(sandbox, { setTimeout, Date }, globals);
  vm.createContext(sandbox);
  for (const file of ['protocol.js', 'base.js', `${provider}.js`]) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'adapters', file), 'utf8');
    vm.runInContext(source, sandbox, { filename: file });
  }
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

test('only chatgpt and copilot opt into the fallback and session scoping', () => {
  assert.equal(loadConfig('chatgpt').fallbackResponseSelector, 'pre');
  assert.equal(loadConfig('chatgpt').sessionScopedRoot, true);
  assert.equal(loadConfig('copilot').sessionScopedRoot, true);
  for (const provider of ['gemini', 'claude', 'deepseek']) {
    const config = loadConfig(provider);
    assert.equal(config.fallbackResponseSelector, undefined, `${provider}.fallbackResponseSelector`);
    assert.equal(config.sessionScopedRoot, undefined, `${provider}.sessionScopedRoot`);
  }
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

// The declared send control is the send slot's button, which during streaming
// holds the stop control. base.js must skip any candidate the stop selector
// matches, or a click would interrupt the reply instead of sending; and it must
// still click the real send control in the same slot.
test('copilot skips the stop control in the send slot and clicks the send button', async () => {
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
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.deepEqual(clicked, ['send']);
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
function fakeDom({ editor, buttons }) {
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
        // Stop-icon lookups are live-state probes; the editor lookup must find
        // the composer, not the buttons.
        if (selector.includes('stop-icon')) return [];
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
function editableDom(editor, { handlers = {}, onInsertText = null } = {}) {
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
      selector.includes('data-lexical-editor') ? [editor] : [],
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
          // The first write lands twice (a model replay over the DOM).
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

// A framework can render a healthy single copy and then replay its model over
// the DOM a beat later. Checking only that one copy was visible when the insert
// resolved would let that second copy reach the model, so the count must hold.
test('a copy that doubles after landing is caught before sending', async () => {
  const editor = new EditableElement();
  const dom = editableDom(editor, {
    handlers: {
      paste: (event) => {
        const payload = event.clipboardData.getData('text/plain');
        editor.write(payload);
        // The model replay lands 100ms later, well inside the stable window.
        setTimeout(() => {
          if (copies(editor) === 1) {
            editor.nodes = editor.nodes.concat(payload.split('\n').map((line) => ({ text: line })));
          }
        }, 100);
      },
    },
  });
  // The recovery channel can only write once; the replay is what doubles it, so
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
  const document = {
    ...dom.sandbox.document,
    querySelectorAll: (selector) =>
      selector.includes('[data-composer-send-slot]')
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
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Composer did not submit');
  assert.deepEqual(fake.clicked, ['inert']);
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
      if (selector.includes('stop-icon')) return [];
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
    Date,
  });

  const result = await adapter.insertAndSend('<shell_result exit_code="0">ok</shell_result>');
  assert.equal(result.ok, true);
  assert.deepEqual(clicked, ['submit']);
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
  const fake = fakeDom({ editor, buttons: [disabled, send] });

  const { adapter } = loadAdapterInSandbox('deepseek', {
    document: fake.document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    HTMLTextAreaElement: TextAreaElement,
    HTMLInputElement: InputElement,
    InputEvent: fake.InputEvent,
    setTimeout,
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
  const document = {
    querySelectorAll: (selector) => {
      if (/stop/i.test(selector)) return [];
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

// The signed-out Gemini chat forwards only the newest message to the model, so
// the adapter replays the conversation. Turns are <user-query> and
// <model-response>; the user turn's text sits in <user-query-content>, the
// reply's in <message-content>.
function geminiTurn(tag, text, { textSelector = 'message-content' } = {}) {
  const content = { textContent: text };
  const turn = {
    textContent: `controls ${text}`,
    isConnected: true,
    matches: (selector) => selector === tag,
    getBoundingClientRect: () => ({ width: 600, height: 80 }),
    contains: (node) => node === turn || node === content,
    // The adapter declares its text selectors as lists ("message-content,
    // .markdown"), so the fake matches on membership rather than equality.
    querySelector: (selector) => (selector.split(',').map((part) => part.trim()).includes(textSelector) ? content : null),
    querySelectorAll: () => [],
  };
  return turn;
}

// A page with a signed-in entry point (so replay is on) and the given turns.
function geminiPage({ turns = [], signedOut = true } = {}) {
  const signIn = { aria: 'Sign in', isConnected: true, getBoundingClientRect: () => ({ width: 40, height: 20 }) };
  return {
    querySelectorAll(selector) {
      if (selector === 'user-query, model-response') return turns;
      return [];
    },
    querySelector(selector) {
      if (selector.includes('Sign in')) return signedOut ? signIn : null;
      return null;
    },
  };
}

test('the gemini adapter replays the transcript on the signed-out chat', () => {
  const turns = [
    geminiTurn('user-query', 'set the goal and run it', { textSelector: 'user-query-content' }),
    geminiTurn('model-response', '<shell_call id="1" cwd=".">pwd</shell_call>'),
    geminiTurn('user-query', '<shell_result id="1" exit_code="0">/home/me</shell_result>', {
      textSelector: 'user-query-content',
    }),
  ];
  const { adapter } = loadForDocument('gemini', geminiPage({ turns }));

  const transcript = JSON.parse(JSON.stringify(adapter.getTranscript()));
  assert.deepEqual(transcript, [
    { role: 'user', text: 'set the goal and run it' },
    { role: 'assistant', text: '<shell_call id="1" cwd=".">pwd</shell_call>' },
    { role: 'user', text: '<shell_result id="1" exit_code="0">/home/me</shell_result>' },
  ]);

  const prompt = adapter.buildPrompt('<shell_result id="2" exit_code="0">next</shell_result>');
  assert.match(prompt, /\[shellbridge history\]/);
  assert.match(prompt, /set the goal and run it/);
  assert.match(prompt, /\[shellbridge message\]\n<shell_result id="2" exit_code="0">next<\/shell_result>/);
});

// The signed-in chat keeps the conversation itself; replaying to it would feed
// every earlier turn back to the model as a duplicate.
test('the gemini adapter does not replay while signed in', () => {
  const turns = [geminiTurn('user-query', 'earlier', { textSelector: 'user-query-content' })];
  const { adapter } = loadForDocument('gemini', geminiPage({ turns, signedOut: false }));

  assert.deepEqual(JSON.parse(JSON.stringify(adapter.getTranscript())), []);
  assert.equal(adapter.buildPrompt('hello'), 'hello');
});

// A user turn the extension itself sent carries the fence of that request; it
// must be unwrapped, or every replay would nest the previous one.
test('a replayed user turn is unwrapped before the next replay', () => {
  const sent = [
    '[shellbridge history]',
    '[user]',
    'first',
    '[/user]',
    '[/shellbridge history]',
    '',
    '[shellbridge message]',
    '<shell_result id="1" exit_code="0">ok</shell_result>',
    '[/shellbridge message]',
  ].join('\n');
  const turns = [geminiTurn('user-query', sent, { textSelector: 'user-query-content' })];
  const { adapter } = loadForDocument('gemini', geminiPage({ turns }));

  const transcript = JSON.parse(JSON.stringify(adapter.getTranscript()));
  assert.deepEqual(transcript, [{ role: 'user', text: '<shell_result id="1" exit_code="0">ok</shell_result>' }]);

  const prompt = adapter.buildPrompt('next');
  assert.equal(prompt.match(/\[shellbridge history\]/g).length, 1);
});

// Only Gemini replays: the providers whose backend keeps the conversation must
// receive the message exactly as before.
test('only gemini opts into history replay', () => {
  assert.ok(loadConfig('gemini').replayTurnSelector);
  assert.equal(loadConfig('gemini').replayWhenSelector.includes('Sign in'), true);
  for (const provider of ['chatgpt', 'claude', 'deepseek', 'copilot']) {
    assert.equal(loadConfig(provider).replayTurnSelector, undefined, provider);
    const { adapter } = loadForDocument(provider, documentFor({}));
    assert.equal(adapter.buildPrompt('text'), 'text', provider);
  }
});

// A replayed conversation is tens of kilobytes and a framework paints it later
// than a one-line result. The insert must still report success instead of
// abandoning the paste and falling through to a second write channel.
test('a large replayed prompt that paints late is written once and accepted', async () => {
  const editor = new EditableElement();
  const writes = [];
  const dom = editableDom(editor, {
    handlers: {
      paste: (event) => {
        const payload = event.clipboardData.getData('text/plain');
        writes.push(payload.length);
        // 20 KB of text takes Quill far longer than a one-line result.
        setTimeout(() => editor.write(payload), 1200);
      },
    },
  });

  const turns = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    text: `<shell_result id="${index}" exit_code="0">${'x'.repeat(400)}</shell_result>`,
  }));
  const { adapter, sandbox } = loadAdapterInSandbox('gemini', dom.sandbox);
  // The page is the signed-out chat: the sign-in entry point is present, and
  // the turn query returns the transcript in place of the editor query.
  sandbox.document.querySelector = (selector) =>
    selector.includes('Sign in') ? { isConnected: true, getBoundingClientRect: () => ({ width: 40, height: 20 }) } : null;
  const turnsQuery = sandbox.document.querySelectorAll;
  sandbox.document.querySelectorAll = (selector) =>
    selector === 'user-query, model-response'
      ? turns.map((turn) => ({
          isConnected: true,
          matches: (name) => name === (turn.role === 'user' ? 'user-query' : 'model-response'),
          getBoundingClientRect: () => ({ width: 600, height: 80 }),
          contains: () => false,
          querySelector: () => ({ textContent: turn.text }),
          querySelectorAll: () => [],
        }))
      : selector.includes('ql-editor')
        ? [editor]
        : turnsQuery(selector);

  const prompt = adapter.buildPrompt('next');
  assert.ok(prompt.length > 15000);
  const written = await adapter.insertDraft(prompt);

  assert.equal(written, true);
  assert.equal(writes.length, 1);
  assert.equal(editor.lastText, prompt);
});
