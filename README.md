# ShellBridge

> Give web chat models a bridge to your local workspace.

![Chrome](https://img.shields.io/badge/Chrome-supported-4285F4?logo=googlechrome&logoColor=white)
![Firefox](https://img.shields.io/badge/Firefox-supported-FF7139?logo=firefoxbrowser&logoColor=white)
![Transport](https://img.shields.io/badge/transport-native%20messaging-333)
![Network](https://img.shields.io/badge/open%20ports-none-2ea44f)

---

## How it works

```mermaid
flowchart LR
    A["Chat page<br/>(model writes a shell_call block)"] --> B["ShellBridge extension<br/>content script + popup"]
    B -- "native messaging<br/>(stdin/stdout)" --> C["ShellBridge daemon<br/>license gate + safety"]
    C --> D["Shell in your workspace"]
    D -- output --> C
    C -- reply --> B
    B -- "shell_result pasted back" --> A
```

- **No open port.** Nothing listens on the network, there is no token, no background service.
- **On demand.** The browser starts the daemon when needed and stops it when the extension disconnects.
- **Your user only.** The daemon never runs as root or SYSTEM.
- **No HTTP.** The extension has no loopback host permission and makes no HTTP requests.

---

## Providers

| Provider | Host | Access | Status |
| --- | --- | :---: | --- |
| Gemini | `gemini.google.com` | Free | Implemented |
| ChatGPT | `chatgpt.com` | License | Implemented |
| DeepSeek | `chat.deepseek.com` | License | Implemented |
| Copilot | `copilot.com`, `copilot.cloud.microsoft` | License | Implemented |
| Claude | `claude.ai` | License | Stub, selectors not verified |

> [!NOTE]
> Only Gemini is free. Every other provider needs an activated license before the daemon runs its commands.

---

## Quick start

1. Install the daemon (see below).
2. Load the extension in `chrome://extensions`.
3. Open the popup and click **Test Connection**.
4. Turn **ShellBridge ON**.
5. Open a supported provider and click **Send Core Prompt** in the panel.

---

## 1. Install the daemon

| Platform | Package | Notes |
| --- | --- | --- |
| Windows | `ShellBridge.exe` | No installer. Double-click once to register the host under your user (HKCU). Not a service. Keep the exe in a folder you will not move. |
| Linux | `.deb` (amd64, arm64), `.rpm`, or install script | Run `shellbridge install` after installing. |
| macOS | `shellbridge_<version>_darwin_all.tar.gz` | One universal archive for Intel and Apple Silicon. Extract it, then run `shellbridge install` from Terminal (the extracted `shellbridge` file, not a service). |

**Easiest path:** on a supported chat page, open the popup and click **Get daemon**. The popup:

- downloads the latest build for your system from `shellbridge.dpax.fr` into Downloads,
- opens that folder with the file selected,
- posts install steps in the chat, including the SHA-256 check.

Check the install any time with:

```sh
shellbridge status
```

---

## 2. Load the extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `extension/`.
4. Open the popup and click **Test Connection**.
5. If it says the host is missing, run `ShellBridge.exe` (Windows) or `shellbridge install` (Linux, macOS).

> [!TIP]
> The floating panel stays hidden while ShellBridge is OFF.

---

## Configuration

Set these as `SHELLBRIDGE_*` environment variables.

| Variable | Default | Purpose |
| --- | --- | --- |
| `SHELLBRIDGE_WORKSPACE` | `%USERPROFILE%` (Windows), home dir elsewhere | Workspace boundary |
| `SHELLBRIDGE_TIMEOUT_MS` | `25000` | Process timeout |
| `SHELLBRIDGE_MAX_OUTPUT_CHARS` | `8000` | Output cap |
| `SHELLBRIDGE_LICENSE` | unset | Polar key, activated on first run when no license state exists |

---

## License

```mermaid
flowchart TD
    R["Command request<br/>provider name attached"] --> Q{"Provider free?"}
    Q -- "gemini" --> OK["Run command"]
    Q -- "chatgpt / claude / deepseek / copilot" --> L{"Valid license?"}
    L -- yes --> OK
    L -- no --> E["HTTP 402<br/>license_required"]
```

| Rule | Detail |
| --- | --- |
| Activate | Popup **Activate**, or `shellbridge license activate <key>` |
| Deactivate | `shellbridge license deactivate` (releases the machine slot) |
| Online check | Trusted for **24 hours** |
| Offline grace | Up to **7 days** without a successful check |
| Pacing | Every provider is paced to one command every **2 seconds** (30/min). Excess commands queue and run in turn. Free-tier use is logged |
| Tamper check | The cache is HMAC-SHA256 signed per machine. Edits, copies from another PC, or a rolled-back clock force an online recheck |
| Popup | Shows **Change key** once active. Section hidden on `gemini.google.com` |

Purchase a license from the link in the popup.

---

## Whitelisted paths

When a command is blocked, choose one of:

- **Deny**
- **Whitelist This Path** (trusts the command's resolved working directory)
- **Approve & Run**

Whitelisted paths:

- are stored in local extension storage, so they survive restarts,
- apply to every conversation,
- are listed, removed, or added in the popup's **Whitelisted paths** card,
- expire after **15 days** unused. Each command run inside a path refreshes it.

---

## Reliability

Every write and send is checked, not assumed.

| Area | Guarantee |
| --- | --- |
| Send | The click is a full pointer/mouse/click sequence. Success is reported only once the composer empties. Otherwise the panel shows *Composer did not submit*. |
| Paste | The result must appear **exactly once** in the composer (whitespace ignored). A doubled write is cleared and rewritten through another channel, or reported as an error. A doubled `<shell_result>` is never sent. |
| Execution | A `shell_call` runs only after the set of pending calls is unchanged across **two scans**. |
| Scan loop | Leading-edge debounced, so a continuously mutating page cannot starve it. |
| Environment | The first prompt gets an `<environment>` block: OS, arch, shell, workspace, user. Omitted when the daemon is unreachable. |
| Status dot | Reports the **daemon**, not the toggle. Green = reachable, red = not, grey = OFF. |
| Orphaned tabs | After reload or update, content scripts are re-injected into open provider tabs. A stale tab shows *Reload this page to reconnect*. |

---

## Provider adapters

Adapters live in `extension/adapters/`:

- `protocol.js` parses `<shell_call>` blocks
- `base.js` holds the shared implementation
- one file per provider only declares its selectors

| Provider | Composer | Send control | Responses |
| --- | --- | --- | --- |
| ChatGPT | `#prompt-textarea`, `#mobile-composer-prompt`, `[data-composer-input]` | `button[type="submit"]` or primary-action icon | `data-turn` / `data-markdown-text-style`; logged-out fallback reads code blocks containing `<shell_call>` |
| DeepSeek | `textarea[name="search"]` | `div[role="button"].ds-button--primary` | Prompt handed off from `www.deepseek.com` through the URL fragment |
| Copilot | Lexical `contenteditable` (`data-lexical-editor="true"`) | `div[data-composer-send-slot]` on the cloud shell | `data-message-id`; user turns never executed |
| Claude | Not verified | Not verified | Stub |

> [!IMPORTANT]
> Copilot renders one code block as two sibling elements: a hidden plaintext copy and the visible block. Hidden duplicates are dropped. Two *visible* identical commands still count as two calls.

---

## Publish for the stores

`extension/publish/publish.sh` builds a store-ready package per store from one source tree, without changing it.

```bash
cd extension && bash publish/publish.sh          # both, version from manifest.json
bash publish/publish.sh --chrome                 # Chrome Web Store only
bash publish/publish.sh --firefox --keep         # AMO package, keep unpacked build
```

Output in `publish/dist/` (gitignored):

- `shellbridge-chrome-<version>.zip`: Chrome Web Store
- `shellbridge-firefox-<version>.zip`: addons.mozilla.org

Every build is validated before zipping: each manifest path must exist and each script must parse.

### Chrome vs Firefox

| | Chrome | Firefox |
| --- | --- | --- |
| Background | `service_worker` | Event page (`background.scripts`) |
| Add-on ID | Release extension ID | `shellbridge-firefox@dpax.fr` (`--firefox-id` overrides) |
| Minimum version | n/a | `strict_min_version` 142 |
| Data permissions | n/a | `data_collection_permissions` (required by AMO) |

Scripts use `browser.*` when available and fall back to `chrome.*`.

Icons are generated from `publish/icons/`: `bash publish/icons.sh`. `icons/logo.png` is source art and is excluded from packages.

---

## Development

```bash
cd extension && node --test tests
```

Tests cover the protocol parser, signatures, and provider adapter configs.

| Path | Contents |
| --- | --- |
| `adapters/` | Provider selectors and shared logic |
| `icons/` | Generated extension icons |
| `publish/` | Packaging, icon generation, store builds |
| `tests/` | Node built-in test runner suites |
