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

// Download files are published under this folder; the names change with each release.
const DOWNLOAD_BASE = "https://shellbridge.dpax.fr/downloads/";

// oneLiner downloads the installer, stores the daemon binary at `binary`, and prints the token.
const PLATFORM_DETAILS = {
  windows: {
    label: "Windows (PowerShell)",
    oneLiner: `$d="$env:LOCALAPPDATA\\Programs\\ShellBridge"; New-Item -ItemType Directory -Force $d | Out-Null; Invoke-WebRequest -Uri ${DOWNLOAD_BASE}ShellBridge-Setup.exe -OutFile "$d\\shellbridge.exe"; & "$d\\shellbridge.exe" token`,
    binary: "%LOCALAPPDATA%\\Programs\\ShellBridge\\shellbridge.exe",
    installCmd: `& "$env:LOCALAPPDATA\\Programs\\ShellBridge\\shellbridge.exe" install`,
  },
  linux: {
    label: "Linux",
    oneLiner: `d=~/.local/bin && mkdir -p "$d" && t=$(mktemp -d) && curl -fsSL ${DOWNLOAD_BASE}shellbridge_0.0.3_linux_$(dpkg --print-architecture).deb -o "$t/sb.deb" && dpkg-deb -x "$t/sb.deb" "$t/x" && install -m 0755 "$t/x/usr/bin/shellbridge" "$d/shellbridge" && "$d/shellbridge" token`,
    binary: "~/.local/bin/shellbridge",
    installCmd: "~/.local/bin/shellbridge install",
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
    `Please help me install the ShellBridge local daemon on ${info.label}.`,
    "",
    `Site: ${DOWNLOAD_URL}`,
    `Provider: ${provider}. ${licenseLine}`,
    "",
  ];
  if (info.oneLiner) {
    lines.push(
      `Step 1. Give me this one command to run in my terminal. It downloads the installer from the site, stores the daemon binary at ${info.binary}, and prints the auth token:`,
      "```",
      info.oneLiner,
      "```",
      "Then ask me to send you the token it prints.",
      "",
      "Step 2. When I send the token, tell me to paste it into the ShellBridge popup under Shared secret token, then click Save Settings and Test Connection.",
      "",
      "Step 3. Give me the command that runs the daemon executable with the install argument, which registers it as a per-user service:",
      "```",
      info.installCmd,
      "```",
    );
  } else {
    lines.push("The site does not publish a macOS build yet. Tell me that and stop; do not invent a download link.");
  }
  lines.push(
    "",
    free
      ? "Step 4. No license is needed for this provider."
      : "Step 4. Tell me to enter my license key in the popup with Activate, or run `shellbridge license activate <key>`. Keys are sold on the site.",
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
