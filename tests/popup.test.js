const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Objects created inside the vm context have another realm's prototypes; JSON gives plain values that
// deepStrictEqual compares by content.
const plain = (value) => JSON.parse(JSON.stringify(value));

const POPUP_HTML = fs.readFileSync(path.join(__dirname, '..', 'popup.html'), 'utf8');
const POPUP_JS = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
// popup.html loads this before popup.js; it provides the default core prompt and resolver.
const PROTOCOL_JS = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'protocol.js'), 'utf8');
const LOG_JS = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'log.js'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));

// The site's release list, as served from DOWNLOAD_BASE/manifest.json.
const DOWNLOAD_BASE = 'https://shellbridge.dpax.fr/downloads/';
const RELEASE = {
  version: '0.3.1',
  tag: 'v0.3.1',
  files: [
    { platform: 'windows', name: 'ShellBridge_0.3.1.exe', size: 1, sha256: 'WIN_HASH' },
    { platform: 'macos', name: 'shellbridge_0.3.1_darwin_all.tar.gz', size: 1, sha256: 'MAC_HASH' },
    { platform: 'linux', name: 'shellbridge_0.3.1_linux_amd64.deb', size: 1, sha256: 'AMD_HASH' },
    { platform: 'linux', name: 'shellbridge_0.3.1_linux_arm64.deb', size: 1, sha256: 'ARM_HASH' },
    { platform: 'linux', name: 'shellbridge-0.3.1-1.x86_64.rpm', size: 1, sha256: 'RPM_HASH' },
  ],
};
const WINDOWS_PATH = 'C:\\Users\\me\\Downloads\\ShellBridge_0.3.1.exe';
const DOWNLOAD_ID = 7;

// Every element the popup asks for, and the ids popup.html must therefore carry. popup.js is a module
// that runs on load, so these are checked against the real markup before it is executed.
const REQUIRED_IDS = [
  'toggle', 'toggleLabel', 'test', 'getDaemon', 'status', 'version',
  'licenseState', 'licenseForm', 'licenseKey', 'activateLicense', 'cancelKey', 'changeKey',
  'buyLink', 'licenseBox', 'licenseBody', 'toggleLicense', 'installBox', 'connectionBody', 'toggleConnection',
  'corePromptBody', 'toggleCorePrompt', 'corePromptText', 'saveCorePrompt', 'resetCorePrompt',
  'userInstructionsBody', 'toggleUserInstructions', 'userInstructionsText', 'saveUserInstructions', 'exportUserInstructions',
  'whitelistBox', 'whitelistBody', 'toggleWhitelist', 'whitelistList', 'whitelistEmpty', 'whitelistPath', 'whitelistAdd',
];

function htmlIds(html) {
  return new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
}

// Concatenated text of a node and everything under it, for asserting on rendered rows.
function textOf(node) {
  return [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(' ');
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
    type: '',
    children: [],
    listeners: {},
    focusCount: 0,
    attributes: {},
    append(...nodes) {
      this.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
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
// `stored` is what storage.local holds; `writes` records every set/remove; `whitelist` is what the
// background script reports for WHITELIST_LIST and returns after an add or remove.
// The Get daemon flow: `platformInfo` is what the browser reports; `release` is the site's manifest.json
// (`fetchStatus` other than 200 makes it fail); `downloadOutcome` is how the browser finishes the file;
// `downloads` and `shown` record the download requests and the ids shown to the user; `tabUrl` is the active tab.
function boot({
  health = null, sent = [], stored = {}, writes = [], whitelist = [], messages = [],
  platformInfo = { os: 'win', arch: 'x86-64' }, release = RELEASE, fetchStatus = 200,
  downloadOutcome = 'complete', downloadPath = WINDOWS_PATH, downloads = [], shown = [],
  tabUrl = 'https://chatgpt.com/', exported = [],
} = {}) {
  const ids = new Map(REQUIRED_IDS.map((id) => [id, element(id)]));
  let entries = whitelist;
  // Export: each Blob the popup creates is recorded as { type, text } for the test to read.
  class RecordingBlob {
    constructor(parts, options = {}) {
      this.type = options.type;
      this.text = parts.join('');
      exported.push(this);
    }
  }
  class ExportableURL extends URL {
    static createObjectURL() {
      return 'blob:shellbridge-test';
    }

    static revokeObjectURL() {}
  }
  const sandbox = {
    console,
    Blob: RecordingBlob,
    URL: ExportableURL,
    document: {
      getElementById: (id) => ids.get(id) ?? element(id),
      createElement: (tag) => Object.assign(element(''), { tagName: tag }),
    },
    chrome: {
      storage: {
        local: {
          get: async () => ({ enabled: false, ...stored }),
          set: async (values) => {
            writes.push(plain({ op: 'set', values }));
          },
          remove: async (key) => {
            writes.push(plain({ op: 'remove', key }));
          },
        },
      },
      tabs: {
        query: async () => [{ id: 1, url: tabUrl }],
        sendMessage: async (tabId, message) => {
          sent.push(message);
          return { ok: true };
        },
      },
      runtime: {
        getManifest: () => ({ version: MANIFEST.version }),
        sendMessage: async (message) => {
          if (message.type === 'TEST_HEALTH') {
            return health ? { ok: true, health } : { ok: false, error: 'connection refused' };
          }
          if (message.type === 'ACTIVATE_LICENSE') {
            return message.key === 'GOOD'
              ? { ok: true, license: { valid: true, plan: 'pro', exp: 0 } }
              : { ok: false, error: 'invalid key' };
          }
          messages.push(plain(message));
          if (message.type === 'WHITELIST_LIST') return { ok: true, whitelist: entries };
          if (message.type === 'WHITELIST_ADD') {
            if (!message.path.startsWith('/')) return { ok: false, error: 'Enter an absolute path' };
            entries = [...entries, { path: message.path, addedAt: 0, lastUsedAt: 0 }];
            return { ok: true, whitelist: entries };
          }
          if (message.type === 'WHITELIST_REMOVE') {
            entries = entries.filter((entry) => entry.path !== message.path);
            return { ok: true, whitelist: entries };
          }
          return { ok: true };
        },
      },
    },
  };
  // Browser APIs for Get daemon. A download reports "in_progress" until its change event fires.
  let downloadState = 'in_progress';
  const downloadListeners = new Set();
  sandbox.chrome.runtime.getPlatformInfo = async () => platformInfo;
  sandbox.chrome.downloads = {
    download: async (options) => {
      downloads.push(plain(options));
      setTimeout(() => {
        downloadState = downloadOutcome;
        for (const listener of downloadListeners) listener({ id: DOWNLOAD_ID, state: { current: downloadOutcome } });
      }, 0);
      return DOWNLOAD_ID;
    },
    onChanged: {
      addListener: (listener) => downloadListeners.add(listener),
      removeListener: (listener) => downloadListeners.delete(listener),
    },
    search: async ({ id }) => [{ id, filename: downloadPath, state: downloadState }],
    show: (id) => {
      shown.push(id);
    },
  };
  sandbox.fetch = async () => (fetchStatus === 200
    ? { ok: true, status: 200, json: async () => plain(release) }
    : { ok: false, status: fetchStatus });

  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(LOG_JS, sandbox);
  // These tests drive failure paths on purpose; the extension's error channel would only add noise.
  sandbox.ShellBridgeLog.setEnabled(false);
  vm.runInContext(PROTOCOL_JS, sandbox);
  vm.runInContext(POPUP_JS, sandbox);
  // Top-level functions of popup.js, for the pure helpers.
  ids.popup = (expression) => vm.runInContext(expression, sandbox);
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
  assert.equal(MANIFEST.web_accessible_resources, undefined, 'the popup needs no web_accessible_resources');
});

test('the footer shows the version of the installed extension', async () => {
  const ids = boot();
  assert.equal(ids.get('version').textContent, MANIFEST.version, 'the footer must show the loaded manifest version');
  await settle();
  assert.equal(ids.get('version').textContent, MANIFEST.version, 'the version must not change after the daemon answers');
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

test('pickAsset chooses the Windows build, the macOS archive, the Linux .deb for the CPU, and nothing for an unknown CPU', () => {
  const pickAsset = boot({ health: null }).popup('pickAsset');
  assert.equal(plain(pickAsset(RELEASE, { os: 'win', arch: 'amd64' })).name, 'ShellBridge_0.3.1.exe');
  assert.equal(plain(pickAsset(RELEASE, { os: 'mac', arch: 'arm64' })).name, 'shellbridge_0.3.1_darwin_all.tar.gz');
  assert.equal(plain(pickAsset(RELEASE, { os: 'mac', arch: 'amd64' })).name, 'shellbridge_0.3.1_darwin_all.tar.gz');
  assert.equal(plain(pickAsset(RELEASE, { os: 'linux', arch: 'amd64' })).name, 'shellbridge_0.3.1_linux_amd64.deb');
  assert.equal(plain(pickAsset(RELEASE, { os: 'linux', arch: 'arm64' })).name, 'shellbridge_0.3.1_linux_arm64.deb');
  assert.equal(pickAsset(RELEASE, { os: 'linux', arch: 'riscv64' }), null);
  assert.equal(pickAsset({ ...RELEASE, files: RELEASE.files.filter((f) => f.platform !== 'macos') }, { os: 'mac', arch: 'arm64' }), null);
});

test('the browser CPU names map onto the release names', () => {
  const normalizeArch = boot({ health: null }).popup('normalizeArch');
  assert.equal(normalizeArch('x86-64'), 'amd64');
  assert.equal(normalizeArch('aarch64'), 'arm64');
  assert.equal(normalizeArch('arm64'), 'arm64');
});

test('Get daemon downloads the Windows build with a save dialog, shows it and puts the install steps in the chat', async () => {
  const sent = [];
  const downloads = [];
  const shown = [];
  const ids = boot({ health: null, sent, downloads, shown });
  await settle();
  await ids.get('getDaemon').click();
  assert.deepEqual(downloads, [{ url: `${DOWNLOAD_BASE}ShellBridge_0.3.1.exe`, conflictAction: 'uniquify', saveAs: true }]);
  assert.deepEqual(shown, [DOWNLOAD_ID]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'SEND_PROMPT');
  const prompt = sent[0].prompt;
  assert.ok(prompt.includes(WINDOWS_PATH), 'the prompt names the downloaded file');
  assert.ok(
    prompt.includes(`Use this exact full path, file name included, in every command and every step below: ${WINDOWS_PATH}`),
    'the model is told to use the exact saved path',
  );
  assert.match(prompt, /beginner/);
  assert.match(prompt, /ShellBridge 0\.3\.1/);
  assert.match(prompt, /SHA-256 published on the site is WIN_HASH/);
  assert.match(prompt, /Get-FileHash/);
  assert.match(prompt, /Unblock-File/);
  assert.match(prompt, /Test Connection/);
  assert.match(prompt, /chatgpt needs a ShellBridge license key/);
  assert.doesNotMatch(prompt, /dpkg|token|43110/i);
  assert.equal(ids.get('status').textContent, `Saved ${WINDOWS_PATH}. The install steps are in the chat.`);
});

test('Get daemon on Linux downloads the .deb for the CPU and installs it with dpkg', async () => {
  const sent = [];
  const downloads = [];
  const path = '/home/me/Downloads/shellbridge_0.3.1_linux_arm64.deb';
  const ids = boot({
    health: null, sent, downloads, platformInfo: { os: 'linux', arch: 'aarch64' },
    downloadPath: path, tabUrl: 'https://gemini.google.com/app',
  });
  await settle();
  await ids.get('getDaemon').click();
  assert.equal(downloads[0].url, `${DOWNLOAD_BASE}shellbridge_0.3.1_linux_arm64.deb`);
  const prompt = sent[0].prompt;
  assert.ok(prompt.includes(`sudo dpkg -i "${path}"`), 'the prompt installs the downloaded package');
  assert.match(prompt, /sha256sum/);
  assert.match(prompt, /ARM_HASH/);
  assert.match(prompt, /sudo rpm -i/, 'Fedora and RHEL get the .rpm');
  assert.match(prompt, /shellbridge install/);
  assert.match(prompt, /gemini is free: it needs no license/);
  assert.doesNotMatch(prompt, /Get-FileHash|Unblock-File/);
});

test('an interrupted download reports the failure and sends no prompt', async () => {
  const sent = [];
  const ids = boot({ health: null, sent, downloadOutcome: 'interrupted' });
  await settle();
  await ids.get('getDaemon').click();
  assert.deepEqual(sent, []);
  assert.equal(ids.get('status').textContent, 'Get daemon failed: the download was cancelled or interrupted');
});

test('Get daemon still downloads on a page that is not a chat, and asks for a chat', async () => {
  const sent = [];
  const downloads = [];
  const shown = [];
  const ids = boot({ health: null, sent, downloads, shown, tabUrl: 'https://example.com/' });
  await settle();
  await ids.get('getDaemon').click();
  assert.equal(downloads.length, 1);
  assert.deepEqual(shown, [DOWNLOAD_ID]);
  assert.deepEqual(sent, []);
  assert.match(
    ids.get('status').textContent,
    /^Saved .*ShellBridge_0\.3\.1\.exe\. example\.com is not a supported chat\. Open one of: .*Open a supported chat and click Get daemon again/,
  );
});

test('Get daemon on macOS downloads the universal archive and puts the extract and install steps in the chat', async () => {
  const sent = [];
  const downloads = [];
  const path = '/Users/me/Downloads/shellbridge_0.3.1_darwin_all.tar.gz';
  const ids = boot({
    health: null, sent, downloads, platformInfo: { os: 'mac', arch: 'arm64' },
    downloadPath: path, tabUrl: 'https://gemini.google.com/app',
  });
  await settle();
  await ids.get('getDaemon').click();
  assert.deepEqual(downloads, [{ url: `${DOWNLOAD_BASE}shellbridge_0.3.1_darwin_all.tar.gz`, conflictAction: 'uniquify', saveAs: true }]);
  assert.equal(sent.length, 1);
  const prompt = sent[0].prompt;
  assert.match(prompt, /install ShellBridge on macOS/);
  assert.ok(prompt.includes(path), 'the prompt names the downloaded archive');
  assert.match(prompt, /SHA-256 published on the site is MAC_HASH/);
  assert.ok(prompt.includes(`shasum -a 256 "${path}"`), 'the prompt checks the hash with shasum');
  assert.ok(prompt.includes(`tar -xzf "${path}" -C "/Users/me/Downloads" shellbridge`), 'the prompt extracts the binary next to the download');
  assert.ok(prompt.includes(`"/Users/me/Downloads/shellbridge" install`), 'the prompt runs the extracted binary to install');
  assert.match(prompt, /Test Connection/);
  assert.doesNotMatch(prompt, /sha256sum|dpkg|rpm|Get-FileHash|Unblock-File|sudo/);
  assert.equal(ids.get('status').textContent, `Saved ${path}. The install steps are in the chat.`);
});

test('Get daemon reports a site that cannot serve the release list and downloads nothing', async () => {
  const downloads = [];
  const ids = boot({ health: null, downloads, fetchStatus: 503 });
  await settle();
  await ids.get('getDaemon').click();
  assert.deepEqual(downloads, []);
  assert.equal(ids.get('status').textContent, 'Get daemon failed: the site answered 503');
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

const DAY_MS = 24 * 60 * 60 * 1000;
const { DEFAULT_CORE_PROMPT } = require('../adapters/protocol.js');

test('the core prompt shows the shipped default until the user saves one', async () => {
  const ids = boot({ health: null });
  await settle();
  assert.equal(ids.get('corePromptText').value, DEFAULT_CORE_PROMPT);
  assert.match(DEFAULT_CORE_PROMPT, /<shell_call id="2" cwd="\." timeout="120">command here<\/shell_call>/);
});

test('a saved core prompt is shown in the editor', async () => {
  const ids = boot({ health: null, stored: { corePrompt: 'My prompt <shell_call cwd=".">x</shell_call>' } });
  await settle();
  assert.equal(ids.get('corePromptText').value, 'My prompt <shell_call cwd=".">x</shell_call>');
});

test('Save stores the edited prompt under corePrompt', async () => {
  const writes = [];
  const ids = boot({ health: null, writes });
  await settle();
  ids.get('corePromptText').value = 'Edited <shell_call cwd=".">command here</shell_call>';
  await ids.get('saveCorePrompt').click();
  assert.deepEqual(writes, [{ op: 'set', values: { corePrompt: 'Edited <shell_call cwd=".">command here</shell_call>' } }]);
  assert.equal(ids.get('status').textContent, 'Core prompt saved');
});

test('Save refuses an empty prompt and writes nothing', async () => {
  const writes = [];
  const ids = boot({ health: null, writes });
  await settle();
  ids.get('corePromptText').value = '   ';
  await ids.get('saveCorePrompt').click();
  assert.deepEqual(writes, []);
  assert.match(ids.get('status').textContent, /cannot be empty/);
});

test('Save warns when the prompt drops the shell_call protocol section', async () => {
  const writes = [];
  const ids = boot({ health: null, writes });
  await settle();
  ids.get('corePromptText').value = 'Just be helpful.';
  await ids.get('saveCorePrompt').click();
  assert.equal(writes.length, 1, 'the edit is still saved');
  assert.match(ids.get('status').textContent, /no <shell_call> section/);
});

test('Reset to default removes the stored prompt and restores the default text', async () => {
  const writes = [];
  const ids = boot({ health: null, writes, stored: { corePrompt: 'custom' } });
  await settle();
  assert.equal(ids.get('corePromptText').value, 'custom');
  await ids.get('resetCorePrompt').click();
  assert.deepEqual(writes, [{ op: 'remove', key: 'corePrompt' }]);
  assert.equal(ids.get('corePromptText').value, DEFAULT_CORE_PROMPT);
});

test('the core prompt arrow toggles the editor and reports its state', async () => {
  const ids = boot({ health: null });
  await settle();
  const arrow = ids.get('toggleCorePrompt');
  assert.equal(ids.get('corePromptBody').hidden, true, 'collapsed by default');
  await arrow.click();
  assert.equal(ids.get('corePromptBody').hidden, false);
  assert.equal(arrow.attributes['aria-expanded'], 'true');
});

test('the user instructions arrow hides and shows the editor, collapsed by default', async () => {
  const ids = boot({ health: null });
  await settle();
  const arrow = ids.get('toggleUserInstructions');
  assert.equal(ids.get('userInstructionsBody').hidden, true, 'collapsed by default');
  assert.equal(arrow.attributes['aria-expanded'], 'false');
  await arrow.click();
  assert.equal(ids.get('userInstructionsBody').hidden, false);
  assert.equal(arrow.attributes['aria-expanded'], 'true');
  await arrow.click();
  assert.equal(ids.get('userInstructionsBody').hidden, true);
});

test('the user instructions arrow leaves the core prompt arrow alone', async () => {
  const ids = boot({ health: null });
  await settle();
  await ids.get('toggleUserInstructions').click();
  assert.equal(ids.get('corePromptBody').hidden, true);
  assert.equal(ids.get('toggleCorePrompt').attributes['aria-expanded'], 'false');
});

test('the saved user instructions are shown in their editor, empty by default', async () => {
  const empty = boot({ health: null });
  await settle();
  assert.equal(empty.get('userInstructionsText').value, '');
  const saved = boot({ health: null, stored: { userInstructions: 'Answer in French.' } });
  await settle();
  assert.equal(saved.get('userInstructionsText').value, 'Answer in French.');
});

test('Save stores the user instructions under userInstructions and leaves the core prompt untouched', async () => {
  const writes = [];
  const ids = boot({ health: null, writes });
  await settle();
  ids.get('userInstructionsText').value = 'Answer in French.';
  await ids.get('saveUserInstructions').click();
  assert.deepEqual(writes, [{ op: 'set', values: { userInstructions: 'Answer in French.' } }]);
  assert.equal(ids.get('status').textContent, 'User instructions saved');
  assert.equal(ids.get('corePromptText').value, DEFAULT_CORE_PROMPT);
});

test('Export downloads the user instructions as a Markdown file', async () => {
  const exported = [];
  const ids = boot({ health: null, exported });
  await settle();
  ids.get('userInstructionsText').value = 'Answer in French.';
  await ids.get('exportUserInstructions').click();
  assert.equal(exported.length, 1);
  assert.equal(exported[0].type, 'text/markdown');
  assert.equal(exported[0].text, '## 9. User instructions\n\nAnswer in French.\n');
  assert.equal(ids.get('status').textContent, 'User instructions exported');
});

test('Export with blank user instructions downloads nothing', async () => {
  const exported = [];
  const ids = boot({ health: null, exported });
  await settle();
  ids.get('userInstructionsText').value = '  ';
  await ids.get('exportUserInstructions').click();
  assert.deepEqual(exported, []);
  assert.equal(ids.get('status').textContent, 'No user instructions to export');
});

test('Save with blank user instructions reports them cleared', async () => {
  const writes = [];
  const ids = boot({ health: null, writes, stored: { userInstructions: 'old' } });
  await settle();
  ids.get('userInstructionsText').value = '   ';
  await ids.get('saveUserInstructions').click();
  assert.deepEqual(writes, [{ op: 'set', values: { userInstructions: '   ' } }]);
  assert.equal(ids.get('status').textContent, 'User instructions cleared');
});

test('the whitelist arrow hides and shows the paths, collapsed by default', async () => {
  const ids = boot({ health: null });
  await settle();
  const arrow = ids.get('toggleWhitelist');
  assert.equal(ids.get('whitelistBody').hidden, true, 'collapsed by default');
  assert.equal(arrow.attributes['aria-expanded'], 'false');
  await arrow.click();
  assert.equal(ids.get('whitelistBody').hidden, false);
  assert.equal(arrow.attributes['aria-expanded'], 'true');
  await arrow.click();
  assert.equal(ids.get('whitelistBody').hidden, true);
});

test('the whitelist example path follows the running OS', async () => {
  const windows = boot({ health: null, platformInfo: { os: 'win', arch: 'x86-64' } });
  await settle();
  assert.equal(windows.get('whitelistPath').placeholder, 'C:\\Users\\me\\projects');
  const linux = boot({ health: null, platformInfo: { os: 'linux', arch: 'x86-64' } });
  await settle();
  assert.equal(linux.get('whitelistPath').placeholder, '/home/me/projects');
  const mac = boot({ health: null, platformInfo: { os: 'mac', arch: 'arm64' } });
  await settle();
  assert.equal(mac.get('whitelistPath').placeholder, '/Users/me/projects');
});

test('the whitelist card lists each path with its last use and the retention note', async () => {
  const now = Date.now();
  const whitelist = [
    { path: '/home/me/projects', addedAt: now, lastUsedAt: now - 3 * DAY_MS },
    { path: '/home/me/notes', addedAt: now, lastUsedAt: now },
  ];
  const ids = boot({ health: null, whitelist });
  await settle();
  const rows = ids.get('whitelistList').children;
  assert.equal(rows.length, 2);
  assert.match(textOf(rows[0]), /\/home\/me\/projects Last used 3 days ago/);
  assert.match(textOf(rows[1]), /\/home\/me\/notes Last used today/);
  assert.equal(ids.get('whitelistEmpty').hidden, true);
});

test('an empty whitelist shows the hint instead of rows', async () => {
  const ids = boot({ health: null, whitelist: [] });
  await settle();
  assert.equal(ids.get('whitelistList').children.length, 0);
  assert.equal(ids.get('whitelistEmpty').hidden, false);
});

test('Remove on a whitelisted path asks the background script to drop it', async () => {
  const messages = [];
  const now = Date.now();
  const ids = boot({ health: null, messages, whitelist: [{ path: '/home/me/a', addedAt: now, lastUsedAt: now }] });
  await settle();
  const remove = ids.get('whitelistList').children[0].children[1];
  await remove.click();
  assert.deepEqual(messages.at(-1), { type: 'WHITELIST_REMOVE', path: '/home/me/a' });
  assert.equal(ids.get('whitelistList').children.length, 0);
  assert.equal(ids.get('whitelistEmpty').hidden, false);
});

test('Add whitelists a typed path and clears the input', async () => {
  const messages = [];
  const ids = boot({ health: null, messages });
  await settle();
  ids.get('whitelistPath').value = '  /home/me/new  ';
  await ids.get('whitelistAdd').click();
  assert.deepEqual(messages.at(-1), { type: 'WHITELIST_ADD', path: '/home/me/new' });
  assert.equal(ids.get('whitelistPath').value, '');
  assert.equal(ids.get('whitelistList').children.length, 1);
  assert.equal(ids.get('status').textContent, 'Path whitelisted');
});

test('Add reports a rejected path and keeps the typed text', async () => {
  const ids = boot({ health: null });
  await settle();
  ids.get('whitelistPath').value = 'relative/dir';
  await ids.get('whitelistAdd').click();
  assert.equal(ids.get('whitelistPath').value, 'relative/dir');
  assert.match(ids.get('status').textContent, /Error: Enter an absolute path/);
});
