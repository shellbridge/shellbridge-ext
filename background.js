// Firefox exposes callback-style chrome.* methods, so every call goes through browser.*, which
// returns promises in Firefox. Chrome has shipped browser.* with promises since 148.
const api = globalThis.browser ?? globalThis.chrome;

const DEFAULTS = {
  enabled: false,
  daemonUrl: 'http://127.0.0.1:43110',
  token: '',
};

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
    const settings = await getSettings();
    try {
      if (message.type === 'GET_STATE') {
        sendResponse({ ok: true, state: settings });
      } else if (message.type === 'SET_STATE') {
        await api.storage.local.set(message.state || {});
        sendResponse({ ok: true, state: await getSettings() });
      } else if (message.type === 'TEST_HEALTH') {
        const response = await fetch(`${settings.daemonUrl}/health`, {
          headers: { 'X-ShellBridge-Token': settings.token },
        });
        if (response.status === 401) {
          sendResponse({ ok: false, error: 'Invalid daemon token' });
        } else if (!response.ok) {
          sendResponse({ ok: false, error: `Daemon returned HTTP ${response.status}` });
        } else {
          sendResponse({ ok: true, health: await response.json() });
        }
      } else if (message.type === 'EXEC_SHELL') {
        const response = await fetch(`${settings.daemonUrl}/exec`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-ShellBridge-Token': settings.token,
          },
          body: JSON.stringify({
            cmd: message.cmd,
            cwd: message.cwd || '.',
            provider: message.provider || '',
            approval_id: message.approval_id,
            conversation_id: message.conversation_id || '',
            whitelist_cwd: message.whitelist_cwd === true,
          }),
        });
        if (response.status === 401) {
          sendResponse({ ok: false, error: 'Invalid daemon token' });
        } else if (response.status === 402) {
          sendResponse({
            ok: false,
            status: 'license_required',
            error: 'ShellBridge license required. Enter a key in the popup.',
          });
        } else if (!response.ok) {
          sendResponse({ ok: false, error: `Daemon returned HTTP ${response.status}` });
        } else {
          sendResponse({ ok: true, result: await response.json() });
        }
      } else if (message.type === 'ACTIVATE_LICENSE') {
        const response = await fetch(`${settings.daemonUrl}/license`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-ShellBridge-Token': settings.token,
          },
          body: JSON.stringify({ key: String(message.key || '').trim() }),
        });
        const body = await response.json().catch(() => ({}));
        if (response.status === 401) {
          sendResponse({ ok: false, error: 'Invalid daemon token' });
        } else if (!response.ok) {
          sendResponse({ ok: false, error: body.error || `Daemon returned HTTP ${response.status}` });
        } else {
          sendResponse({ ok: true, license: body.license });
        }
      } else {
        sendResponse({ ok: false, error: 'Unknown message type' });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      sendResponse({
        ok: false,
        error: detail.includes('fetch') || detail.includes('network')
          ? `Local daemon unreachable at ${settings.daemonUrl}`
          : detail,
      });
    }
  })();
  return true;
});
