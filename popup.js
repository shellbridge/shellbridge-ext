// Firefox exposes callback-style chrome.* methods; browser.* returns promises in both engines.
const api = globalThis.browser ?? globalThis.chrome;
// Failures are logged to the popup's console (right-click the popup -> Inspect), prefixed [ShellBridge:popup].
const log = globalThis.ShellBridgeLog ?? { error() {} };

const toggle = document.getElementById("toggle");
const toggleLabel = document.getElementById("toggleLabel");
const getDaemon = document.getElementById("getDaemon");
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
const toggleUserInstructions = document.getElementById("toggleUserInstructions");
const userInstructionsBody = document.getElementById("userInstructionsBody");
const userInstructionsText = document.getElementById("userInstructionsText");
const saveUserInstructions = document.getElementById("saveUserInstructions");
const exportUserInstructions = document.getElementById("exportUserInstructions");
const whitelistList = document.getElementById("whitelistList");
const whitelistEmpty = document.getElementById("whitelistEmpty");
const whitelistPath = document.getElementById("whitelistPath");
const whitelistAdd = document.getElementById("whitelistAdd");
const whitelistBody = document.getElementById("whitelistBody");
const toggleWhitelist = document.getElementById("toggleWhitelist");
const versionText = document.getElementById("version");
// Shared helpers (resolveCorePrompt, whitelist age, defaults) come from adapters/protocol.js, loaded before this file.
const protocol = globalThis.ShellBridgeProtocol;
const DAY_MS = 24 * 60 * 60 * 1000;
// Placeholder: replace with the real purchase page before release.
const BUY_URL = "https://buy.polar.sh/polar_cl_G5WwkWQMRf5HWQEvvRTe30yn4V5dMCl2ulh912q64hs";
const DOWNLOAD_URL = "https://shellbridge.dpax.fr/download/";
// Release files are published under this folder; its manifest.json lists the current file names and hashes.
const DOWNLOAD_BASE = "https://shellbridge.dpax.fr/downloads/";
let isEnabled = false;

buyLink.href = BUY_URL;
// The version the browser loaded, which is the installed extension, not the newest published release.
versionText.textContent = api.runtime.getManifest().version;

function updateToggle() {
  toggle.checked = isEnabled;
  toggleLabel.textContent = `ShellBridge ${isEnabled ? "ON" : "OFF"}`;
}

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

// Maps browser.runtime.getPlatformInfo() onto the names used by the release manifest. Chrome and Firefox
// report os as "win" | "mac" | "linux" and arch as "x86-64" | "arm64" | ...
function normalizeArch(arch) {
  if (arch === "x86-64" || arch === "x86_64" || arch === "amd64") return "amd64";
  if (arch === "arm64" || arch === "aarch64") return "arm64";
  return arch;
}

async function detectTarget() {
  const info = await api.runtime.getPlatformInfo();
  return { os: info.os, arch: normalizeArch(info.arch) };
}

// The release manifest has one Windows build, one macOS archive (universal: Intel and Apple Silicon) and one
// .deb per Linux CPU (names end in _amd64.deb or _arm64.deb). A CPU without a build gets none; the caller
// reports that without downloading.
function pickAsset(manifest, target) {
  if (target.os === "win") return manifest.files.find((file) => file.platform === "windows") ?? null;
  if (target.os === "mac") return manifest.files.find((file) => file.platform === "macos") ?? null;
  if (target.os === "linux") {
    return manifest.files.find((file) => file.platform === "linux" && file.name.endsWith(`_${target.arch}.deb`)) ?? null;
  }
  return null;
}

async function fetchManifest() {
  const response = await fetch(`${DOWNLOAD_BASE}manifest.json`, { cache: "no-store" });
  if (!response.ok) throw new Error(`the site answered ${response.status}`);
  const manifest = await response.json();
  if (typeof manifest?.version !== "string" || !Array.isArray(manifest.files)) {
    throw new Error("the site's release list has an unexpected shape");
  }
  return manifest;
}

// Resolves once the browser reports the download complete; rejects if it is interrupted. The listener is
// attached after the download starts, so the state is also checked once in case it already changed.
function waitForDownload(id) {
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      api.downloads.onChanged.removeListener(onChanged);
      if (error) reject(error);
      else resolve();
    };
    // A cancelled save dialog also ends as "interrupted" in the browser.
    const interrupted = () => finish(new Error("the download was cancelled or interrupted"));
    const onChanged = (delta) => {
      if (delta.id !== id || !delta.state) return;
      if (delta.state.current === "complete") finish();
      else if (delta.state.current === "interrupted") interrupted();
    };
    api.downloads.onChanged.addListener(onChanged);
    api.downloads.search({ id }).then(([item]) => {
      if (item?.state === "complete") finish();
      else if (item?.state === "interrupted") interrupted();
    }, finish);
  });
}

// Shows the browser's save dialog so the user picks the folder (a name clash gets a new name), then resolves
// with the download id and the full path the browser saved to. The path is the only way to find the file again.
async function downloadFile(url) {
  const id = await api.downloads.download({ url, conflictAction: "uniquify", saveAs: true });
  await waitForDownload(id);
  const [item] = await api.downloads.search({ id });
  if (!item?.filename) throw new Error("the browser did not report where the file was saved");
  return { id, path: item.filename };
}

// The prompt walks the user through the file that was just downloaded: check it, install it, register it.
// The browser cannot run the file, so every command is one the user runs and the chat explains.
function buildInstallPrompt({ asset, version, path, target, provider }) {
  const isWindows = target.os === "win";
  const isMac = target.os === "mac";
  const osName = isWindows ? "Windows" : isMac ? "macOS" : "Linux";
  const free = FREE_PROVIDERS.includes(provider);
  const licenseLine = free
    ? `${provider} is free: it needs no license.`
    : `${provider} needs a ShellBridge license key. The daemon refuses its requests without one.`;
  const lines = [
    `Please help me install ShellBridge on ${osName}. ShellBridge is a local host the browser starts on demand, so it runs no background service.`,
    "",
    `Site: ${DOWNLOAD_URL}`,
    `Provider: ${provider}. ${licenseLine}`,
    "",
    `I downloaded ShellBridge ${version} to: ${path}`,
    `Its SHA-256 published on the site is ${asset.sha256}.`,
    "",
    `Use this exact full path, file name included, in every command and every step below: ${path}`,
    "Guide me through the install as a beginner: numbered steps, one action each, and say where to click or what to type before each command.",
    "",
  ];
  let step = 0;
  const nextStep = (text) => lines.push(`Step ${++step}. ${text}`);
  const hashCommand = isWindows
    ? `Get-FileHash -Algorithm SHA256 -LiteralPath "${path}"`
    : isMac
      ? `shasum -a 256 "${path}"`
      : `sha256sum "${path}"`;
  nextStep(
    `Tell me to check the file first. It must match the SHA-256 above; stop if it differs. Run this ${isWindows ? "in PowerShell" : "in my terminal"}:`,
  );
  lines.push("```", hashCommand, "```");
  if (isWindows) {
    nextStep(
      "Tell me to unblock and run the file once in PowerShell. It registers ShellBridge for this browser and starts no service. A SmartScreen or browser warning about an unsigned file is expected once the hash matches:",
    );
    lines.push("```", `Unblock-File -LiteralPath "${path}"`, `& "${path}"`, "```");
  } else if (isMac) {
    // The archive holds one universal binary, extracted next to the download. It is run from there once; install
    // copies it into ~/.local/share/shellbridge, so the extracted file can be removed afterwards.
    const folder = path.replace(/\/[^/]*$/, "");
    const binary = `${folder}/shellbridge`;
    nextStep(`Tell me to extract the archive next to the download. It holds one file, shellbridge:`);
    lines.push("```", `tar -xzf "${path}" -C "${folder}" shellbridge`, "```");
    nextStep(
      `Tell me to run the extracted file once in my terminal. It registers ShellBridge for this browser and starts no service. Only if macOS refuses to run the file because it is not notarized, and only after the hash matched, tell me to clear its download flag with: xattr -d com.apple.quarantine "${binary}"`,
    );
    lines.push("```", `"${binary}" install`, "```");
  } else {
    nextStep(
      "Tell me to install the package with the command below (Debian, Ubuntu). On Fedora or RHEL, instead download the .rpm package from the Download section of the site and install it with `sudo rpm -i`:",
    );
    lines.push("```", `sudo dpkg -i "${path}"`, "```");
    nextStep("Tell me to run this once in my terminal. It registers ShellBridge for this browser:");
    lines.push("```", "shellbridge install", "```");
  }
  nextStep("Tell me to reload the ShellBridge extension, open its popup and click Test Connection.");
  nextStep(
    free
      ? "Tell me that no license is needed for this provider."
      : "Tell me to enter my license key in the popup with Activate, or run `shellbridge license activate <key>`. Keys are sold on the site.",
  );
  lines.push("", "Keep it concise and help me troubleshoot if a step fails.");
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
  } catch (error) {
    log.error('popup', 'Reading the active tab to decide whether to hide the license card failed', error);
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
    log.error('popup', `License activation failed: ${response?.error || 'unknown error'}`, response);
    setLicenseView(false);
    status.textContent = `Activation failed: ${response?.error || "unknown error"}`;
  }
}

api.storage.local.get({
  enabled: false,
  corePrompt: "",
  userInstructions: "",
}).then(async (state) => {
  isEnabled = Boolean(state.enabled);
  updateToggle();
  corePromptText.value = protocol.resolveCorePrompt(state.corePrompt);
  userInstructionsText.value = typeof state.userInstructions === "string" ? state.userInstructions : "";
  licenseBox.hidden = await shouldHideLicense();
  refreshLicense().catch((error) => {
    log.error('popup', 'Refreshing the license failed; the daemon is likely unreachable', error);
    showLicenseUnreachable();
  });
  refreshWhitelist().catch((error) => log.error('popup', 'Refreshing the whitelist failed', error));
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
  if (!text.includes("<shell_call")) {
    log.error('popup', 'The saved core prompt has no <shell_call> section; ShellBridge cannot run commands from it');
  }
  status.textContent = text.includes("<shell_call")
    ? "Core prompt saved"
    : "Core prompt saved, but it has no <shell_call> section: ShellBridge cannot run commands from it";
});

resetCorePrompt.addEventListener("click", async () => {
  await api.storage.local.remove("corePrompt");
  corePromptText.value = protocol.DEFAULT_CORE_PROMPT;
  status.textContent = "Core prompt reset to the default";
});

function setUserInstructionsExpanded(expanded) {
  userInstructionsBody.hidden = !expanded;
  toggleUserInstructions.setAttribute("aria-expanded", String(expanded));
}

// Like the core prompt, the user instructions are only edited on demand, so the card starts collapsed.
setUserInstructionsExpanded(false);

toggleUserInstructions.addEventListener("click", () => {
  setUserInstructionsExpanded(userInstructionsBody.hidden);
});

// Blank instructions are stored as none: the first prompt then carries only the core prompt.
saveUserInstructions.addEventListener("click", async () => {
  const text = userInstructionsText.value;
  await api.storage.local.set({ userInstructions: text });
  status.textContent = text.trim()
    ? "User instructions saved"
    : "User instructions cleared";
});

// Downloads the instructions as a Markdown backup, from the editor as it currently reads.
exportUserInstructions.addEventListener("click", () => {
  const text = userInstructionsText.value;
  if (!text.trim()) {
    status.textContent = "No user instructions to export";
    return;
  }
  const blob = new Blob([protocol.userInstructionsMarkdown(text)], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "shellbridge-user-instructions.md";
  link.click();
  URL.revokeObjectURL(url);
  status.textContent = "User instructions exported";
});

function setWhitelistExpanded(expanded) {
  whitelistBody.hidden = !expanded;
  toggleWhitelist.setAttribute("aria-expanded", String(expanded));
}

// Like the core prompt, the whitelist is consulted on demand, so the card starts collapsed.
setWhitelistExpanded(false);

toggleWhitelist.addEventListener("click", () => {
  setWhitelistExpanded(whitelistBody.hidden);
});

// The example path follows the running OS: C:\ on Windows, /Users on macOS, /home elsewhere (Linux).
function examplePath(os) {
  if (os === "win") return "C:\\Users\\me\\projects";
  if (os === "mac") return "/Users/me/projects";
  return "/home/me/projects";
}

detectTarget()
  .then((target) => {
    whitelistPath.placeholder = examplePath(target.os);
  })
  .catch((error) => log.error('popup', 'Reading the platform for the path placeholder failed', error));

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
      log.error('popup', `Removing the whitelisted path failed: ${response?.error || 'unknown error'}`, response);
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
    log.error('popup', `Adding the whitelisted path failed: ${response?.error || 'unknown error'}`, response);
    status.textContent = `Error: ${response?.error || "unknown error"}`;
  }
});

document.getElementById("activateLicense").addEventListener("click", () => {
  activateLicense().catch((error) => {
    log.error('popup', 'License activation threw', error);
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

const SUPPORTED_HOSTS = [
  "gemini.google.com",
  "chatgpt.com",
  "claude.ai",
  "chat.deepseek.com",
  "www.deepseek.com",
  "copilot.com",
  "copilot.cloud.microsoft",
];

// Puts a prompt into the editor of the active tab when that tab is a supported chat. makePrompt receives the
// provider of the chat. Resolves with { sent: true } or { sent: false, error } describing why it did not send.
async function sendPromptToActiveTab(makePrompt) {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return { sent: false, error: "No active tab found." };

  let hostname;
  try {
    hostname = new URL(tab.url || "").hostname;
  } catch (error) {
    log.error('popup', 'The active tab has no parsable URL', { url: tab.url, error });
    return { sent: false, error: "This page has no address to send a prompt to." };
  }
  if (!SUPPORTED_HOSTS.includes(hostname)) {
    return {
      sent: false,
      error: `${hostname || "This page"} is not a supported chat. Open one of: ${SUPPORTED_HOSTS.join(", ")}.`,
    };
  }

  let ensured;
  try {
    ensured = await api.runtime.sendMessage({ type: "ENSURE_CONTENT", tabId: tab.id });
  } catch (error) {
    log.error('popup', 'ENSURE_CONTENT failed', error);
    return { sent: false, error: `Cannot reach the ShellBridge extension: ${error instanceof Error ? error.message : String(error)}.` };
  }
  if (!ensured?.ok) {
    log.error('popup', `The content script is not running on ${hostname}`, ensured);
    return {
      sent: false,
      error: ensured?.status?.startsWith("refused")
        ? `The browser refused to inject the script into ${hostname} (${ensured.status.replace(/^refused: /, "")}).`
        : `Cannot reach the ShellBridge script on ${hostname}.`,
    };
  }

  try {
    const prompt = makePrompt(PROVIDER_BY_HOST[hostname]);
    const response = await api.tabs.sendMessage(tab.id, { type: "SEND_PROMPT", prompt });
    if (!response?.ok) log.error('popup', `SEND_PROMPT was refused on ${hostname}: ${response?.error || 'no error given'}`, response);
    return response?.ok ? { sent: true } : { sent: false, error: response?.error || "Editor unavailable on this page." };
  } catch (error) {
    log.error('popup', `Sending to the ${hostname} content script threw`, error);
    return { sent: false, error: `Sending failed on ${hostname}: ${error instanceof Error ? error.message : String(error)}.` };
  }
}

// Get daemon: find the build for this computer, download it to the folder the user picks, show it and put the install steps
// into the active chat. The download happens even when the active tab is not a chat; the status then says so.
async function getDaemonFlow() {
  status.textContent = "Finding the latest ShellBridge...";
  const target = await detectTarget();
  const manifest = await fetchManifest();
  const asset = pickAsset(manifest, target);
  if (!asset) {
    log.error('popup', `The release list ${manifest.version} has no build for this computer`, target);
    status.textContent = `No ${target.os === "win" ? "Windows" : target.os} ${target.arch} build is published yet.`;
    return;
  }

  status.textContent = `Downloading ${asset.name}...`;
  const { id, path } = await downloadFile(`${DOWNLOAD_BASE}${asset.name}`);
  api.downloads.show(id);

  const result = await sendPromptToActiveTab((provider) =>
    buildInstallPrompt({ asset, version: manifest.version, path, target, provider }),
  );
  status.textContent = result.sent
    ? `Saved ${path}. The install steps are in the chat.`
    : `Saved ${path}. ${result.error} Open a supported chat and click Get daemon again to add the install steps.`;
}

getDaemon.addEventListener("click", async () => {
  getDaemon.disabled = true;
  try {
    await getDaemonFlow();
  } catch (error) {
    log.error('popup', 'Get daemon failed', error);
    status.textContent = `Get daemon failed: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    getDaemon.disabled = false;
  }
});

document.getElementById("test").addEventListener("click", async () => {
  status.textContent = "Testing...";
  const response = await api.runtime.sendMessage({ type: "TEST_HEALTH" });
  status.textContent = response.ok
    ? `Connected: ${response.health.workspace}`
    : `Error: ${response.error}`;
  if (!response.ok) log.error('popup', `Test Connection failed: ${response.error}`, response);
  applyConnectionState(response.ok);
  if (response.ok) {
    showLicense(response.health.license, response.health.providers);
  } else {
    showLicenseUnreachable();
  }
});
