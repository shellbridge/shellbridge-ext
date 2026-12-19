const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const POPUP_HTML = fs.readFileSync(path.join(__dirname, '..', 'popup.html'), 'utf8');
const POPUP_JS = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');

// Every element the popup asks for, and the ids popup.html must therefore carry. popup.js is a module
// that runs on load, so these are checked against the real markup before it is executed.
const REQUIRED_IDS = [
  'toggle', 'toggleLabel', 'test', 'platform', 'sendInstallPrompt', 'status',
  'licenseState', 'licenseForm', 'licenseKey', 'activateLicense', 'cancelKey', 'changeKey',
  'buyLink', 'licenseBox', 'licenseBody', 'toggleLicense', 'installBox', 'connectionBody', 'toggleConnection',
];

function htmlIds(html) {
  return new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
}

function element(id) {
  const classes = new Set();
  return {
    id,
    value: '',
    textContent: '',
    hidden: false,
    className: '',
    href: '',
    listeners: {},
    focusCount: 0,
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name),
    },
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
    focus() {
      this.focusCount += 1;
    },
    async click() {
      await this.listeners.click?.();
    },
  };
}

// A health reply the fake daemon will return; null means "daemon down".
function boot({ health = null, sent = [] } = {}) {
  const ids = new Map(REQUIRED_IDS.map((id) => [id, element(id)]));
  const sandbox = {
    console,
    URL,
    document: {
      getElementById: (id) => ids.get(id) ?? element(id),
    },
    chrome: {
      storage: { local: { get: async () => ({ enabled: false, platform: 'windows' }), set: async () => {} } },
      tabs: {
        query: async () => [{ id: 1, url: 'https://chatgpt.com/' }],
        sendMessage: async (tabId, message) => {
          sent.push(message);
          return { ok: true };
        },
      },
      runtime: {
        sendMessage: async (message) => {
          if (message.type === 'TEST_HEALTH') {
            return health ? { ok: true, health } : { ok: false, error: 'connection refused' };
          }
          if (message.type === 'ACTIVATE_LICENSE') {
            return message.key === 'GOOD'
              ? { ok: true, license: { valid: true, plan: 'pro', exp: 0 } }
              : { ok: false, error: 'invalid key' };
          }
          return { ok: true };
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(POPUP_JS, sandbox);
  return ids;
}

// The storage read that starts refreshLicense is a promise; give it a turn to settle.
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('popup.html declares every element popup.js looks up', () => {
  const present = htmlIds(POPUP_HTML);
  const missing = REQUIRED_IDS.filter((id) => !present.has(id));
  assert.deepEqual(missing, [], `popup.html is missing: ${missing.join(', ')}`);
});

test('popup.html shows the shipped icon and no web-accessible asset', () => {
  assert.match(POPUP_HTML, /<img src="icons\/48\.png"/);
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.equal(manifest.web_accessible_resources, undefined, 'the popup needs no web_accessible_resources');
});

test('a valid license collapses the form to a single Change key button', async () => {
  const ids = boot({ health: { license: { valid: true, plan: 'pro', exp: 0 }, providers: { license_required: [] } } });
  await settle();
  assert.equal(ids.get('licenseState').textContent, 'pro (expires never)');
  assert.match(ids.get('licenseState').className, /\bvalid\b/);
  assert.equal(ids.get('licenseForm').hidden, true, 'key input and Buy link must be hidden');
  assert.equal(ids.get('changeKey').hidden, false, 'Change key must be shown');
  assert.equal(ids.get('cancelKey').hidden, true);
});

test('Change key reveals the form and focuses the input; Cancel returns to the collapsed view', async () => {
  const ids = boot({ health: { license: { valid: true, plan: 'pro', exp: 0 }, providers: { license_required: [] } } });
  await settle();
  const key = ids.get('licenseKey');
  key.value = 'half-typed';

  await ids.get('changeKey').click();
  assert.equal(ids.get('licenseForm').hidden, false);
  assert.equal(ids.get('changeKey').hidden, true);
  assert.equal(ids.get('cancelKey').hidden, false);
  assert.equal(key.focusCount, 1, 'the key input must be focused');
  assert.equal(key.value, 'half-typed', 'revealing the form must not clear a typed key');

  await ids.get('cancelKey').click();
  assert.equal(ids.get('licenseForm').hidden, true);
  assert.equal(ids.get('changeKey').hidden, false);
  assert.equal(key.value, '');
});

test('no license keeps the form visible and Cancel hidden', async () => {
  const ids = boot({ health: { license: { valid: false }, providers: { license_required: ['chatgpt'] } } });
  await settle();
  assert.match(ids.get('licenseState').textContent, /^No active license - locked: chatgpt$/);
  assert.match(ids.get('licenseState').className, /\binvalid\b/);
  assert.equal(ids.get('licenseForm').hidden, false);
  assert.equal(ids.get('changeKey').hidden, true);
  assert.equal(ids.get('cancelKey').hidden, true);
});

test('an unreachable daemon keeps the form visible', async () => {
  const ids = boot({ health: null });
  await settle();
  assert.equal(ids.get('licenseState').textContent, 'Daemon not reachable');
  assert.equal(ids.get('licenseForm').hidden, false);
  assert.equal(ids.get('changeKey').hidden, true);
});

test('a failed activation keeps the form and the entered key', async () => {
  const ids = boot({ health: { license: { valid: false }, providers: {} } });
  await settle();
  const key = ids.get('licenseKey');
  key.value = 'BAD';
  await ids.get('activateLicense').click();
  await settle();
  assert.equal(ids.get('licenseForm').hidden, false);
  assert.equal(key.value, 'BAD');
  assert.match(ids.get('status').textContent, /Activation failed: invalid key/);
});

test('the install section is hidden while the daemon is connected', async () => {
  const ids = boot({ health: { license: { valid: false }, providers: {} } });
  await settle();
  assert.equal(ids.get('installBox').hidden, true);
});

test('the install section stays visible while the daemon is unreachable', async () => {
  const ids = boot({ health: null });
  await settle();
  assert.equal(ids.get('installBox').hidden, false);
});

test('the connection settings are hidden by default while the daemon is connected', async () => {
  const ids = boot({ health: { license: { valid: false }, providers: {} } });
  await settle();
  assert.equal(ids.get('connectionBody').hidden, true);
  assert.equal(ids.get('toggleConnection').attributes['aria-expanded'], 'false');
});

test('the connection settings stay visible while the daemon is unreachable', async () => {
  const ids = boot({ health: null });
  await settle();
  assert.equal(ids.get('connectionBody').hidden, false);
  assert.equal(ids.get('toggleConnection').attributes['aria-expanded'], 'true');
});

test('the connection arrow toggles the settings and reports its state', async () => {
  const ids = boot({ health: { license: { valid: false }, providers: {} } });
  await settle();
  const arrow = ids.get('toggleConnection');
  await arrow.click();
  assert.equal(ids.get('connectionBody').hidden, false);
  assert.equal(arrow.attributes['aria-expanded'], 'true');
  await arrow.click();
  assert.equal(ids.get('connectionBody').hidden, true);
  assert.equal(arrow.attributes['aria-expanded'], 'false');
});

test('the license details are hidden by default while a license is valid', async () => {
  const ids = boot({ health: { license: { valid: true, plan: 'pro', exp: 0 }, providers: {} } });
  await settle();
  assert.equal(ids.get('licenseBody').hidden, true);
  assert.equal(ids.get('toggleLicense').attributes['aria-expanded'], 'false');
});

test('the license details stay visible when there is no license', async () => {
  const ids = boot({ health: { license: { valid: false }, providers: {} } });
  await settle();
  assert.equal(ids.get('licenseBody').hidden, false);
  assert.equal(ids.get('toggleLicense').attributes['aria-expanded'], 'true');
});

test('the license details stay visible while the daemon is unreachable', async () => {
  const ids = boot({ health: null });
  await settle();
  assert.equal(ids.get('licenseBody').hidden, false);
  assert.equal(ids.get('toggleLicense').attributes['aria-expanded'], 'true');
});

test('the license arrow toggles the details and reports its state', async () => {
  const ids = boot({ health: { license: { valid: true, plan: 'pro', exp: 0 }, providers: {} } });
  await settle();
  const arrow = ids.get('toggleLicense');
  await arrow.click();
  assert.equal(ids.get('licenseBody').hidden, false);
  assert.equal(arrow.attributes['aria-expanded'], 'true');
  await arrow.click();
  assert.equal(ids.get('licenseBody').hidden, true);
  assert.equal(arrow.attributes['aria-expanded'], 'false');
});

test('a successful activation hides the license details by default', async () => {
  const ids = boot({ health: { license: { valid: false }, providers: {} } });
  await settle();
  assert.equal(ids.get('licenseBody').hidden, false);
  ids.get('licenseKey').value = 'GOOD';
  await ids.get('activateLicense').click();
  await settle();
  assert.equal(ids.get('licenseBody').hidden, true);
  assert.equal(ids.get('toggleLicense').attributes['aria-expanded'], 'false');
});

test('the header switch reflects and updates the ShellBridge ON/OFF label', async () => {
  const ids = boot({ health: null });
  await settle();
  const toggle = ids.get('toggle');
  assert.equal(toggle.checked, false);
  assert.equal(ids.get('toggleLabel').textContent, 'ShellBridge OFF');

  toggle.checked = true;
  await toggle.listeners.change();
  assert.equal(ids.get('toggleLabel').textContent, 'ShellBridge ON');
  assert.equal(ids.get('status').textContent, 'ShellBridge enabled');
});

test('the install prompt points to the download page on every platform', async () => {
  for (const platform of ['windows', 'linux', 'macos']) {
    const sent = [];
    const ids = boot({ health: null, sent });
    await settle();
    ids.get('platform').value = platform;
    await ids.get('sendInstallPrompt').click();
    assert.equal(sent.length, 1, `${platform}: one prompt must be sent`);
    assert.equal(sent[0].type, 'SEND_PROMPT');
    assert.match(sent[0].prompt, /Site: https:\/\/shellbridge\.dpax\.fr\/#download/, `${platform}: site link missing`);
    assert.doesNotMatch(sent[0].prompt, /download page/, `${platform}: prompt must name the URL, not a page`);
  }
});

test('a successful activation clears the key and collapses the form', async () => {
  const ids = boot({ health: { license: { valid: false }, providers: {} } });
  await settle();
  const key = ids.get('licenseKey');
  key.value = 'GOOD';
  await ids.get('activateLicense').click();
  await settle();
  assert.equal(key.value, '');
  assert.equal(ids.get('licenseForm').hidden, true);
  assert.equal(ids.get('changeKey').hidden, false);
  assert.equal(ids.get('status').textContent, 'License activated');
});

test('the popup has no token, daemon URL or save control', () => {
  assert.doesNotMatch(POPUP_HTML, /id="(daemonUrl|token|save)"/);
  assert.doesNotMatch(POPUP_HTML, /Shared secret token|Save Settings/);
  assert.doesNotMatch(POPUP_JS, /daemonUrl|X-ShellBridge-Token|43110/);
});

test('the Windows install prompt downloads ShellBridge.exe and says to run it once', async () => {
  const sent = [];
  const ids = boot({ health: null, sent });
  await settle();
  ids.get('platform').value = 'windows';
  await ids.get('sendInstallPrompt').click();
  const prompt = sent[0].prompt;
  assert.match(prompt, /ShellBridge\.exe/);
  assert.match(prompt, /runs it once/);
  assert.match(prompt, /Test Connection/);
  assert.doesNotMatch(prompt, /token|43110|0\.0\.3/i);
});

test('the Linux install prompt uses the site package and no pinned version', async () => {
  const sent = [];
  const ids = boot({ health: null, sent });
  await settle();
  ids.get('platform').value = 'linux';
  await ids.get('sendInstallPrompt').click();
  const prompt = sent[0].prompt;
  assert.match(prompt, /shellbridge install/);
  assert.match(prompt, /Download section/);
  assert.doesNotMatch(prompt, /0\.0\.3|token|curl/);
});
