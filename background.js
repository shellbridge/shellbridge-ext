// Firefox exposes callback-style chrome.* methods, so every call goes through browser.*, which
// returns promises in Firefox. Chrome has shipped browser.* with promises since 148.
const api = globalThis.browser ?? globalThis.chrome;

// Chrome runs this as a classic service worker and loads the shared helpers here. Firefox's event page
// loads adapters/protocol.js before this file (see publish/publish.sh), so there is nothing to import.
if (typeof importScripts === 'function') importScripts('adapters/protocol.js');
const protocol = globalThis.ShellBridgeProtocol;

const DEFAULTS = {
  enabled: false,
};

// Persistent whitelist: storage.local key `whitelist`, entries { path, addedAt, lastUsedAt }. This copy is
// what EXEC_SHELL reads synchronously and every change is written back. A request that arrives before the
// first load finishes just asks for approval, so the race fails closed.
const WHITELIST_KEY = 'whitelist';
let whitelist = [];
const whitelistLoaded = api.storage.local
  .get({ [WHITELIST_KEY]: [] })
  .then((stored) => {
    const raw = stored[WHITELIST_KEY];
    whitelist = protocol.pruneWhitelist(raw, Date.now());
    if (!Array.isArray(raw) || raw.length !== whitelist.length) persistWhitelist();
  })
  .catch(() => {});

function persistWhitelist() {
  api.storage.local.set({ [WHITELIST_KEY]: whitelist }).catch(() => {});
}

function setWhitelist(next) {
  whitelist = next;
  persistWhitelist();
}

// Drops entries unused for longer than the retention window; storage is written only when something went.
function pruneWhitelistNow() {
  const kept = protocol.pruneWhitelist(whitelist, Date.now());
  if (kept.length !== whitelist.length) setWhitelist(kept);
}

// The ShellBridge host is a native messaging application: the browser starts it on connectNative and
// talks to it over stdin/stdout. Its name must match the manifest written by `shellbridge install`.
const NATIVE_HOST = 'com.shellbridge.host';

// Requests in flight, keyed by req_id. The host may answer out of order (EXEC can take 25 s while
// HEALTH is answered at once), so every reply is routed by its id.
const pending = new Map();
let nativePort = null;
let nextRequestId = 1;

// An open native port does not keep a Manifest V3 event page alive: the browser can unload it while a
// long EXEC is still running, and the host would be killed with it. While requests are pending, an
// extension API call every KEEPALIVE_MS keeps the page active. Mitigation, not a verified guarantee.
// A per-call EXEC timeout of any length is covered the same way: the request stays pending until its reply.
const KEEPALIVE_MS = 20000;
let keepAliveTimer = null;

function syncKeepAlive() {
  if (pending.size > 0 && keepAliveTimer === null) {
    keepAliveTimer = setInterval(() => {
      Promise.resolve(api.runtime.getPlatformInfo?.()).catch(() => {});
    }, KEEPALIVE_MS);
  } else if (pending.size === 0 && keepAliveTimer !== null) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function failPending(detail) {
  for (const waiter of pending.values()) waiter.reject(new Error(detail));
  pending.clear();
  syncKeepAlive();
}

function connectHost() {
  if (nativePort) return nativePort;
  const port = api.runtime.connectNative(NATIVE_HOST);
  port.onMessage.addListener((reply) => {
    const waiter = pending.get(reply?.req_id);
    if (!waiter) return;
    pending.delete(reply.req_id);
    syncKeepAlive();
    waiter.resolve(reply);
  });
  port.onDisconnect.addListener((closed) => {
    if (nativePort === port) nativePort = null;
    const reason = closed?.error?.message || api.runtime.lastError?.message || 'host closed the connection';
    failPending(`ShellBridge host disconnected: ${reason}`);
  });
  nativePort = port;
  return port;
}

// Sends one request to the host and resolves with its reply: { req_id, status, body }, where status is
// an HTTP-style code and body the JSON the host returns for it. Connects on demand, so a host that
// exited (browser disconnect, crash, or an idle event page) is restarted by the next request.
function requestHost(type, fields = {}) {
  const req_id = String(nextRequestId++);
  return new Promise((resolve, reject) => {
    pending.set(req_id, { resolve, reject });
    syncKeepAlive();
    try {
      connectHost().postMessage({ req_id, type, ...fields });
    } catch (error) {
      pending.delete(req_id);
      syncKeepAlive();
      nativePort = null;
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

// host -> content script files, in manifest order (protocol.js before base.js).
const PROVIDERS = {
  'gemini.google.com': {
    matches: 'https://gemini.google.com/*',
    files: ['adapters/protocol.js', 'adapters/base.js', 'adapters/gemini.js', 'content.js'],
  },
  'chatgpt.com': {
    matches: 'https://chatgpt.com/*',
    files: ['adapters/protocol.js', 'adapters/base.js', 'adapters/chatgpt.js', 'content.js'],
  },
  'claude.ai': {
    matches: 'https://claude.ai/*',
    files: ['adapters/protocol.js', 'adapters/base.js', 'adapters/claude.js', 'content.js'],
  },
  'chat.deepseek.com': {
    matches: 'https://chat.deepseek.com/*',
    files: ['adapters/protocol.js', 'adapters/base.js', 'adapters/deepseek.js', 'content.js'],
  },
  'www.deepseek.com': {
    matches: 'https://www.deepseek.com/*',
    files: ['adapters/protocol.js', 'adapters/base.js', 'adapters/deepseek.js', 'content.js'],
  },
  'copilot.com': {
    matches: 'https://copilot.com/*',
    files: ['adapters/protocol.js', 'adapters/base.js', 'adapters/copilot.js', 'content.js'],
  },
  'copilot.cloud.microsoft': {
    matches: 'https://copilot.cloud.microsoft/*',
    files: ['adapters/protocol.js', 'adapters/base.js', 'adapters/copilot.js', 'content.js'],
  },
};

function providerForUrl(url) {
  let hostname;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return null;
  }
  return PROVIDERS[hostname] || null;
}

async function pingContentScript(tabId) {
  try {
    const response = await api.tabs.sendMessage(tabId, { type: 'PING' });
    return Boolean(response?.ok);
  } catch {
    return false;
  }
}

// Injects the provider's content scripts into a tab whose script is missing or
// orphaned (e.g. after an extension reload). Returns a short status string.
async function ensureContentScript(tabId) {
  const tab = await api.tabs.get(tabId).catch(() => null);
  if (!tab) return 'no_tab';
  const provider = providerForUrl(tab.url || '');
  if (!provider) return 'unsupported';
  if (await pingContentScript(tabId)) return 'alive';

  try {
    await api.scripting.executeScript({ target: { tabId }, files: provider.files });
    return 'injected';
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `refused: ${detail}`;
  }
}

async function sweepProviders() {
  for (const provider of Object.values(PROVIDERS)) {
    const tabs = await api.tabs.query({ url: provider.matches }).catch(() => []);
    for (const tab of tabs) {
      if (tab.id != null) await ensureContentScript(tab.id);
    }
  }
}

api.runtime.onInstalled.addListener(() => {
  sweepProviders().catch(() => {});
});

api.runtime.onStartup.addListener(() => {
  sweepProviders().catch(() => {});
});

async function getSettings() {
  const stored = await api.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

// Maps a host reply onto the response shape the popup and content scripts expect.
function hostResult(reply, onOk) {
  const status = reply?.status;
  const body = reply?.body ?? {};
  if (status === 200) return onOk(body);
  if (status === 402) {
    return { ok: false, status: 'license_required', error: 'ShellBridge license required. Enter a key in the popup.' };
  }
  return { ok: false, error: body.error || `ShellBridge host returned status ${status}` };
}

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'ENSURE_CONTENT') {
    (async () => {
      const tabId = Number.isInteger(message.tabId) ? message.tabId : sender.tab?.id;
      if (!Number.isInteger(tabId)) {
        sendResponse({ ok: false, error: 'No tab to inject into' });
        return;
      }
      const status = await ensureContentScript(tabId);
      sendResponse({ ok: status === 'alive' || status === 'injected', status });
    })().catch((error) => {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
    });
    return true;
  }

  (async () => {
    try {
      if (message.type === 'GET_STATE') {
        sendResponse({ ok: true, state: await getSettings() });
      } else if (message.type === 'TEST_HEALTH') {
        const reply = await requestHost('HEALTH');
        sendResponse(hostResult(reply, (health) => ({ ok: true, health })));
      } else if (message.type === 'EXEC_SHELL') {
        pruneWhitelistNow();
        const reply = await requestHost('EXEC', {
          id: message.id,
          cmd: message.cmd,
          cwd: message.cwd || '.',
          provider: message.provider || '',
          approval_id: message.approval_id,
          conversation_id: message.conversation_id || '',
          whitelist_cwd: message.whitelist_cwd === true,
          whitelist_paths: whitelist.map((entry) => entry.path),
          timeout: message.timeout,
        });
        if (reply?.status === 200) {
          // The daemon names the stored path that covered this cwd; an older daemon never sends it.
          const hit = reply.body?.whitelist_hit;
          if (typeof hit === 'string' && hit) setWhitelist(protocol.touchWhitelist(whitelist, hit, Date.now()));
          // The user approved and chose to whitelist this path: remember the daemon's resolved cwd.
          if (message.whitelist_cwd === true && protocol.isAbsolutePath(message.resolved_cwd)) {
            setWhitelist(protocol.addWhitelist(whitelist, message.resolved_cwd, Date.now()));
          }
        }
        sendResponse(hostResult(reply, (result) => ({ ok: true, result })));
      } else if (message.type === 'GOAL_SET') {
        const reply = await requestHost('GOAL_SET', {
          conversation_id: message.conversation_id || '',
          goal: String(message.goal || ''),
        });
        sendResponse(hostResult(reply, (body) => ({ ok: true, goal: body.goal })));
      } else if (message.type === 'GOAL_CLEAR') {
        const reply = await requestHost('GOAL_CLEAR', { conversation_id: message.conversation_id || '' });
        sendResponse(hostResult(reply, () => ({ ok: true })));
      } else if (message.type === 'GOAL_GET') {
        const reply = await requestHost('GOAL_GET', { conversation_id: message.conversation_id || '' });
        sendResponse(hostResult(reply, (body) => ({ ok: true, goal: body.goal || '', set: body.set === true })));
      } else if (message.type === 'WHITELIST_LIST') {
        await whitelistLoaded;
        pruneWhitelistNow();
        sendResponse({ ok: true, whitelist });
      } else if (message.type === 'WHITELIST_ADD') {
        await whitelistLoaded;
        const path = String(message.path || '').trim();
        if (!protocol.isAbsolutePath(path)) {
          sendResponse({ ok: false, error: 'Enter an absolute path, such as C:\\Projects or /home/me/projects' });
        } else {
          setWhitelist(protocol.addWhitelist(whitelist, path, Date.now()));
          sendResponse({ ok: true, whitelist });
        }
      } else if (message.type === 'WHITELIST_REMOVE') {
        await whitelistLoaded;
        setWhitelist(protocol.removeWhitelist(whitelist, String(message.path || '')));
        sendResponse({ ok: true, whitelist });
      } else if (message.type === 'ACTIVATE_LICENSE') {
        const reply = await requestHost('LICENSE', { key: String(message.key || '').trim() });
        sendResponse(hostResult(reply, (body) => ({ ok: true, license: body.license })));
      } else {
        sendResponse({ ok: false, error: 'Unknown message type' });
      }
    } catch (error) {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  })();
  return true;
});
