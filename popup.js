// Firefox exposes callback-style chrome.* methods; browser.* returns promises in both engines.
const api = globalThis.browser ?? globalThis.chrome;

const toggle = document.getElementById("toggle");
const toggleLabel = document.getElementById("toggleLabel");
const daemonUrl = document.getElementById("daemonUrl");
const token = document.getElementById("token");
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
// Placeholder: replace with the real purchase page before release.
const BUY_URL = "https://buy.polar.sh/polar_cl_G5WwkWQMRf5HWQEvvRTe30yn4V5dMCl2ulh912q64hs";
const DOWNLOAD_URL = "https://shellbridge.dpax.fr/#download";
let isEnabled = false;

buyLink.href = BUY_URL;

function updateToggle() {
  toggle.checked = isEnabled;
  toggleLabel.textContent = `ShellBridge ${isEnabled ? "ON" : "OFF"}`;
}

const PLATFORM_DETAILS = {
  windows: {
    label: "Windows (PowerShell)",
    installer: "ShellBridge-Setup.exe",
    tokenPath: "%USERPROFILE%\\.shellbridge\\token",
  },
  linux: {
    label: "Linux",
    installer: "the .deb/.rpm package or the install script",
    tokenPath: "~/.shellbridge/token",
  },
  macos: {
    label: "macOS",
    installer: "ShellBridge.pkg",
    tokenPath: "~/.shellbridge/token",
  },
};

function buildInstallPrompt(selected) {
  const info = PLATFORM_DETAILS[selected] || PLATFORM_DETAILS.windows;
  return [
    `Please explain step by step how to install the ShellBridge local daemon on ${info.label}.`,
    "",
    "Context about ShellBridge:",
    "- It is a single native binary that runs as a background service for my user account.",
    `- Install it by downloading ${info.installer} from ${DOWNLOAD_URL} and running it.`,
    "- It listens only on `http://127.0.0.1:43110`.",
    `- On first startup it saves its auth token to \`${info.tokenPath}\`.`,
    "",
    "Please guide me through:",
    `1. Downloading ${info.installer} from ${DOWNLOAD_URL} and running it.`,
    "2. Checking that the service is running (`shellbridge status`).",
    "3. Finding the token file and pasting its contents into the ShellBridge popup, then testing the connection.",
    "4. Activating my license key in the popup if the status shows no license.",
    "",
    "Keep explanations concise and help me troubleshoot if any step fails.",
  ].join("\n");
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
  daemonUrl: "http://127.0.0.1:43110",
  token: "",
  platform: "windows",
}).then(async (state) => {
  isEnabled = Boolean(state.enabled);
  updateToggle();
  daemonUrl.value = state.daemonUrl;
  token.value = state.token;
  platform.value = state.platform || "windows";
  licenseBox.hidden = await shouldHideLicense();
  refreshLicense().catch(() => showLicenseUnreachable());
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
  const prompt = buildInstallPrompt(platform.value || "windows");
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

document.getElementById("save").addEventListener("click", async () => {
  await api.storage.local.set({
    daemonUrl: daemonUrl.value.trim().replace(/\/$/, ""),
    token: token.value.trim(),
    platform: platform.value,
  });
  status.textContent = "Settings saved";
});

document.getElementById("test").addEventListener("click", async () => {
  await api.storage.local.set({
    daemonUrl: daemonUrl.value.trim().replace(/\/$/, ""),
    token: token.value.trim(),
    platform: platform.value,
  });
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
