// Firefox exposes callback-style chrome.* methods; browser.* returns promises in both engines.
const api = globalThis.browser ?? globalThis.chrome;

const toggle = document.getElementById("toggle");
const toggleLabel = document.getElementById("toggleLabel");
const platform = document.getElementById("platform");
const sendInstallPrompt = document.getElementById("sendInstallPrompt");
const status = document.getElementById("status");
const licenseState = document.getElementById("licenseState");
const licenseKey = document.getElementById("licenseKey");
const licenseForm = document.getElementById("licenseForm");
const changeKey = document.getElementById("changeKey");
const cancelKey = document.getElementById("cancelKey");
const buyLink = document.getElementById("buyLink");
const licenseBox = document.getElementById("licenseBox");
const licenseBody = document.getElementById("licenseBody");
const toggleLicense = document.getElementById("toggleLicense");
const installBox = document.getElementById("installBox");
const connectionBody = document.getElementById("connectionBody");
const toggleConnection = document.getElementById("toggleConnection");
const corePromptBody = document.getElementById("corePromptBody");
const toggleCorePrompt = document.getElementById("toggleCorePrompt");
const corePromptText = document.getElementById("corePromptText");
const saveCorePrompt = document.getElementById("saveCorePrompt");
const resetCorePrompt = document.getElementById("resetCorePrompt");
const whitelistList = document.getElementById("whitelistList");
const whitelistEmpty = document.getElementById("whitelistEmpty");
const whitelistPath = document.getElementById("whitelistPath");
const whitelistAdd = document.getElementById("whitelistAdd");
// Shared helpers (resolveCorePrompt, whitelist age, defaults) come from adapters/protocol.js, loaded before this file.
const protocol = globalThis.ShellBridgeProtocol;
const DAY_MS = 24 * 60 * 60 * 1000;
// Placeholder: replace with the real purchase page before release.
const BUY_URL = "https://buy.polar.sh/polar_cl_G5WwkWQMRf5HWQEvvRTe30yn4V5dMCl2ulh912q64hs";
const DOWNLOAD_URL = "https://shellbridge.dpax.fr/#download";
let isEnabled = false;

buyLink.href = BUY_URL;

function updateToggle() {
  toggle.checked = isEnabled;
  toggleLabel.textContent = `ShellBridge ${isEnabled ? "ON" : "OFF"}`;
}

// Download files are published under this folder; the names change with each release.
const DOWNLOAD_BASE = "https://shellbridge.dpax.fr/downloads/";

// Each platform gets the ShellBridge host installed and registered for this browser. Windows runs
// ShellBridge.exe once from a one-liner (with no arguments it registers itself). Linux takes the package
// from the site, whose file names change with each release, so the prompt points at the Download section.
const PLATFORM_DETAILS = {
  windows: {
    label: "Windows (PowerShell)",
    oneLiner: `$d="$env:LOCALAPPDATA\\ShellBridge"; New-Item -ItemType Directory -Force $d | Out-Null; Invoke-WebRequest -Uri ${DOWNLOAD_BASE}ShellBridge.exe -OutFile "$d\\ShellBridge.exe"; & "$d\\ShellBridge.exe"`,
    binary: "%LOCALAPPDATA%\\ShellBridge\\ShellBridge.exe",
  },
  linux: {
    label: "Linux",
    oneLiner: null,
    binary: "/usr/bin/shellbridge",
  },
  macos: {
    label: "macOS",
    oneLiner: null, // no macOS build is published yet
  },
};

// Providers that run without a license. Mirrors internal/providers in the daemon.
const FREE_PROVIDERS = ["gemini"];
const PROVIDER_BY_HOST = {
  "gemini.google.com": "gemini",
  "chatgpt.com": "chatgpt",
  "claude.ai": "claude",
  "chat.deepseek.com": "deepseek",
  "www.deepseek.com": "deepseek",
  "copilot.com": "copilot",
  "copilot.cloud.microsoft": "copilot",
};

function buildInstallPrompt(selected, provider) {
  const info = PLATFORM_DETAILS[selected] || PLATFORM_DETAILS.windows;
  const free = FREE_PROVIDERS.includes(provider);
  const licenseLine = free
    ? `${provider} is free: it needs no license.`
    : `${provider} needs a ShellBridge license key. The daemon refuses its requests without one.`;
  const lines = [
    `Please help me install ShellBridge on ${info.label}. ShellBridge is a local host the browser starts on demand, so it runs no background service.`,
    "",
    `Site: ${DOWNLOAD_URL}`,
    `Provider: ${provider}. ${licenseLine}`,
    "",
  ];
  if (info.oneLiner) {
    lines.push(
      `Step 1. Give me this one command to run in my terminal. It downloads ShellBridge.exe to ${info.binary} and runs it once, which registers ShellBridge for this browser:`,
      "```",
      info.oneLiner,
      "```",
    );
  } else if (selected === "linux") {
    lines.push(
      "Step 1. Tell me to download the .deb package (Debian, Ubuntu) or the .rpm package (Fedora, RHEL) for my CPU from the Download section of the site, install it, then run this once in my terminal. It registers ShellBridge for this browser:",
      "```",
      "shellbridge install",
      "```",
    );
  } else {
    lines.push("The site does not publish a macOS build yet. Tell me that and stop; do not invent a download link.");
  }
  lines.push(
    "",
    "Step 2. Tell me to reload the ShellBridge extension, open its popup and click Test Connection.",
    "",
    free
      ? "Step 3. No license is needed for this provider."
      : "Step 3. Tell me to enter my license key in the popup with Activate, or run `shellbridge license activate <key>`. Keys are sold on the site.",
    "",
    "Keep it concise and help me troubleshoot if a step fails.",
  );
  return lines.join("\n");
}

function describeLicense(license) {
  if (license?.refused) return { text: "Refused by Polar: licensed providers off", cls: "invalid" };
  if (!license || !license.valid) return { text: "No active license", cls: "invalid" };
  const expires = license.exp ? new Date(license.exp * 1000).toISOString().slice(0, 10) : "never";
  return { text: `${license.plan || "Licensed"} (expires ${expires})`, cls: "valid" };
}

// setLicenseView swaps between the two shapes of the license card. With a valid license the key input,
// Activate button and Buy link collapse into a single "Change key" button; editing brings the form back,
// with Cancel to return to the collapsed view.
function setLicenseView(valid, editing = false) {
  const formVisible = !valid || editing;
  licenseForm.hidden = !formVisible;
  changeKey.hidden = !valid || editing;
  cancelKey.hidden = !(valid && editing);
}

// The license details are visible by default only until a license is entered; the arrow overrides that.
function setLicenseExpanded(expanded) {
  licenseBody.hidden = !expanded;
  toggleLicense.setAttribute("aria-expanded", String(expanded));
}

function showLicense(license, providers) {
  const view = describeLicense(license);
  const locked = providers?.license_required || [];
  if (!license?.valid && locked.length) view.text += ` - locked: ${locked.join(", ")}`;
  licenseState.textContent = view.text;
  licenseState.className = `badge ${view.cls}`;
  setLicenseView(Boolean(license?.valid));
  setLicenseExpanded(!license?.valid);
}

const HIDDEN_LICENSE_HOST = "gemini.google.com";

async function shouldHideLicense() {
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) return false;
    return new URL(tab.url).hostname === HIDDEN_LICENSE_HOST;
  } catch {
    return false;
  }
}

// The install card is only needed until the daemon answers; once connected it is hidden.
function showInstallBox(connected) {
  installBox.hidden = Boolean(connected);
}

// The connection settings are collapsed by default while the daemon answers and expanded otherwise.
// The arrow in the card title lets the user override that at any time.
function setConnectionExpanded(expanded) {
  connectionBody.hidden = !expanded;
  toggleConnection.setAttribute("aria-expanded", String(expanded));
}

function applyConnectionState(connected) {
  showInstallBox(connected);
  setConnectionExpanded(!connected);
}

async function refreshLicense() {
  const response = await api.runtime.sendMessage({ type: "TEST_HEALTH" });
  applyConnectionState(response?.ok);
  if (licenseBox.hidden) return;
  if (response?.ok) {
    showLicense(response.health?.license, response.health?.providers);
  } else {
    // The license state is unknown, so keep the key form available.
    showLicenseUnreachable();
  }
}

function showLicenseUnreachable() {
  licenseState.textContent = "Daemon not reachable";
  licenseState.className = "badge invalid";
  setLicenseView(false);
  setLicenseExpanded(true);
}

async function activateLicense() {
  const key = licenseKey.value.trim();
  if (!key) {
    status.textContent = "Enter a license key first";
    return;
  }
  status.textContent = "Activating...";
  const response = await api.runtime.sendMessage({ type: "ACTIVATE_LICENSE", key });
  if (response?.ok) {
    licenseKey.value = "";
    showLicense(response.license);
    status.textContent = "License activated";
  } else {
    // Keep the form (and the entered key) so the user can correct it.
    setLicenseView(false);
    status.textContent = `Activation failed: ${response?.error || "unknown error"}`;
  }
}

api.storage.local.get({
  enabled: false,
  platform: "windows",
  corePrompt: "",
}).then(async (state) => {
  isEnabled = Boolean(state.enabled);
  updateToggle();
  platform.value = state.platform || "windows";
  corePromptText.value = protocol.resolveCorePrompt(state.corePrompt);
  licenseBox.hidden = await shouldHideLicense();
  refreshLicense().catch(() => showLicenseUnreachable());
  refreshWhitelist().catch(() => {});
});

function setCorePromptExpanded(expanded) {
  corePromptBody.hidden = !expanded;
  toggleCorePrompt.setAttribute("aria-expanded", String(expanded));
}

// The prompt is only needed on demand, so the card starts collapsed whatever the markup says.
setCorePromptExpanded(false);

toggleCorePrompt.addEventListener("click", () => {
  setCorePromptExpanded(corePromptBody.hidden);
});

saveCorePrompt.addEventListener("click", async () => {
  const text = corePromptText.value;
  if (!text.trim()) {
    status.textContent = "The core prompt cannot be empty. Use Reset to default instead.";
    return;
  }
  await api.storage.local.set({ corePrompt: text });
  status.textContent = text.includes("<shell_call")
    ? "Core prompt saved"
    : "Core prompt saved, but it has no <shell_call> section: ShellBridge cannot run commands from it";
});

resetCorePrompt.addEventListener("click", async () => {
  await api.storage.local.remove("corePrompt");
  corePromptText.value = protocol.DEFAULT_CORE_PROMPT;
  status.textContent = "Core prompt reset to the default";
});

// "today", "1 day ago", "N days ago" for the last time a whitelisted path ran a command.
function describeAge(at, now = Date.now()) {
  const days = Math.floor((now - at) / DAY_MS);
  if (days <= 0) return "today";
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

function whitelistRow(entry) {
  const row = document.createElement("li");
  row.className = "path-row";
  const text = document.createElement("div");
  const path = document.createElement("div");
  path.className = "path-text";
  path.textContent = entry.path;
  const meta = document.createElement("div");
  meta.className = "path-meta";
  meta.textContent = `Last used ${describeAge(entry.lastUsedAt)}`;
  text.append(path, meta);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "secondary";
  remove.textContent = "Remove";
  remove.addEventListener("click", async () => {
    const response = await api.runtime.sendMessage({ type: "WHITELIST_REMOVE", path: entry.path });
    if (response?.ok) {
      renderWhitelist(response.whitelist);
      status.textContent = "Path removed from the whitelist";
    } else {
      status.textContent = `Error: ${response?.error || "unknown error"}`;
    }
  });
  row.append(text, remove);
  return row;
}

function renderWhitelist(entries) {
  const list = Array.isArray(entries) ? entries : [];
  whitelistList.replaceChildren(...list.map(whitelistRow));
  whitelistEmpty.hidden = list.length > 0;
}

async function refreshWhitelist() {
  const response = await api.runtime.sendMessage({ type: "WHITELIST_LIST" });
  renderWhitelist(response?.ok ? response.whitelist : []);
}

whitelistAdd.addEventListener("click", async () => {
  const path = whitelistPath.value.trim();
  if (!path) {
    status.textContent = "Enter a path first";
    return;
  }
  const response = await api.runtime.sendMessage({ type: "WHITELIST_ADD", path });
  if (response?.ok) {
    whitelistPath.value = "";
    renderWhitelist(response.whitelist);
    status.textContent = "Path whitelisted";
  } else {
    status.textContent = `Error: ${response?.error || "unknown error"}`;
  }
});

document.getElementById("activateLicense").addEventListener("click", () => {
  activateLicense().catch((error) => {
    setLicenseView(false);
    status.textContent = `Activation failed: ${error.message}`;
  });
});

changeKey.addEventListener("click", () => {
  setLicenseView(true, true);
  licenseKey.focus();
});

toggleConnection.addEventListener("click", () => {
  setConnectionExpanded(connectionBody.hidden);
});

toggleLicense.addEventListener("click", () => {
  setLicenseExpanded(licenseBody.hidden);
});

cancelKey.addEventListener("click", () => {
  licenseKey.value = "";
  status.textContent = "";
  setLicenseView(true);
});

toggle.addEventListener("change", async () => {
  isEnabled = toggle.checked;
  await api.storage.local.set({ enabled: isEnabled });
  updateToggle();
  status.textContent = isEnabled ? "ShellBridge enabled" : "ShellBridge disabled";
});

platform.addEventListener("change", async () => {
  await api.storage.local.set({ platform: platform.value });
});

const SUPPORTED_HOSTS = [
  "gemini.google.com",
  "chatgpt.com",
  "claude.ai",
  "chat.deepseek.com",
  "www.deepseek.com",
  "copilot.com",
  "copilot.cloud.microsoft",
];

sendInstallPrompt.addEventListener("click", async () => {
  status.textContent = "Sending prompt...";

  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    status.textContent = "No active tab found";
    return;
  }

  let hostname;
  try {
    hostname = new URL(tab.url || "").hostname;
  } catch {
    status.textContent = "This page has no address to send a prompt to";
    return;
  }
  if (!SUPPORTED_HOSTS.includes(hostname)) {
    status.textContent = `${hostname || "This page"} is not a supported chat — open one of: ${SUPPORTED_HOSTS.join(", ")}`;
    return;
  }

  const prompt = buildInstallPrompt(platform.value || "windows", PROVIDER_BY_HOST[hostname]);

  let ensured;
  try {
    ensured = await api.runtime.sendMessage({ type: "ENSURE_CONTENT", tabId: tab.id });
  } catch (error) {
    status.textContent = `Cannot reach the ShellBridge extension: ${error instanceof Error ? error.message : String(error)}`;
    return;
  }
  if (!ensured?.ok) {
    status.textContent = ensured?.status?.startsWith("refused")
      ? `The browser refused to inject the script into ${hostname} (${ensured.status.replace(/^refused: /, "")})`
      : `Cannot reach the ShellBridge script on ${hostname}`;
    return;
  }

  try {
    const response = await api.tabs.sendMessage(tab.id, { type: "SEND_PROMPT", prompt });
    status.textContent = response?.ok
      ? "Install prompt sent"
      : (response?.error || "Editor unavailable on this page");
  } catch (error) {
    status.textContent = `Sending failed on ${hostname}: ${error instanceof Error ? error.message : String(error)}`;
  }
});

document.getElementById("test").addEventListener("click", async () => {
  status.textContent = "Testing...";
  const response = await api.runtime.sendMessage({ type: "TEST_HEALTH" });
  status.textContent = response.ok
    ? `Connected: ${response.health.workspace}`
    : `Error: ${response.error}`;
  applyConnectionState(response.ok);
  if (response.ok) {
    showLicense(response.health.license, response.health.providers);
  } else {
    showLicenseUnreachable();
  }
});
