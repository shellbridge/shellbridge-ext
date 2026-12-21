# ShellBridge

ShellBridge is a local shell daemon and Chrome extension that gives web chat models a bridge to your local workspace.

Supported providers:

| Provider | Host | License |
| --- | --- | --- |
| Gemini | `gemini.google.com` | Free |
| ChatGPT | `chatgpt.com` | Required |
| Claude | `claude.ai` | Required |
| DeepSeek | `chat.deepseek.com` | Required |
| Copilot | `copilot.com`, `copilot.cloud.microsoft` | Required |

Only Gemini is free. ChatGPT, DeepSeek and Copilot have implemented adapters, Claude is still a stub, and every provider other than Gemini needs an activated license before the daemon runs its commands.

## Install & Start Daemon

Download the daemon for your platform and run it:

- Windows: `ShellBridge.exe`. No installer: double-click it once. It registers the ShellBridge host for your browsers under your user account (HKCU) and exits. It is not a service and does not start at sign-in; the browser starts the host when the extension needs it. Keep the exe in a folder you will not move, because the registration records its path.
- macOS: `ShellBridge.pkg`
- Linux: the `.deb` or `.rpm` package, or the install script

The daemon runs for your user account (never as root or SYSTEM). Check it with `shellbridge status`.

Or let the extension do it: open `https://gemini.google.com/` (or another supported chat), open the ShellBridge extension popup and click **Get daemon**. The popup downloads the latest build for your system from `shellbridge.dpax.fr` into your Downloads folder, opens that folder with the file selected, and puts install steps in the chat so the model can walk you through checking the SHA-256 hash and running the commands. Windows and Linux (amd64 and arm64 `.deb`) are supported; no macOS build is published yet.

The extension talks to the host over Chrome/Firefox native messaging (`nativeMessaging`). The browser starts the host on demand and stops it when the browser disconnects, so nothing listens on a port, no token is issued, and no background service is installed.

Configuration:

- `SHELLBRIDGE_WORKSPACE`: workspace boundary (default: `%USERPROFILE%` on Windows, the home directory elsewhere)
- `SHELLBRIDGE_TIMEOUT_MS`: process timeout (default: `25000`)
- `SHELLBRIDGE_MAX_OUTPUT_CHARS`: output cap (default: `8000`)
- `SHELLBRIDGE_LICENSE`: optional Polar license key, activated on first run when no license state exists

## License

Gemini runs without a license. ChatGPT, Claude, DeepSeek, and Copilot require one: without a valid key the daemon answers their command requests with `license_required` and HTTP 402. Enter the key in the extension popup (**Activate**) or run `shellbridge license activate <key>`. Once a license is active the popup replaces the key field with a single **Change key** button. Keys are validated online with Polar and cached: a successful check is trusted for 24 hours, and a network outage is tolerated for up to 7 days. `shellbridge license deactivate` releases the machine slot. The popup hides the license section on `gemini.google.com`, where it is not needed. Purchase a license at the link in the popup.

Free-tier use (Gemini without a license) is metered at 30 commands a minute and logged by the daemon; the request carries the provider name, so this is the only signal available to it.

The license cache (`~/.shellbridge/license.json`) is signed with HMAC-SHA256 over the build secret and this machine's ID. Editing it, copying it from another PC, or rolling the clock back past the last recorded time denies the license and forces an online recheck, so the grace period cannot be extended by hand. Release builds are refused when built without `SHELLBRIDGE_SIGNING_SECRET` or `SHELLBRIDGE_POLAR_BENEFIT_ID`; generate a secret with `openssl rand -hex 32`.

## Install the extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select `extension/`.
4. Open the ShellBridge popup and click **Test Connection**. If it reports the host is missing, run `ShellBridge.exe` once (Windows) or `shellbridge install` (Linux, macOS) to register the host for this browser.
5. Turn **ShellBridge ON** in the popup. The floating panel is hidden while it is off.
6. Open a supported provider page and use **Send Core Prompt** in the panel. The prompt it sends is editable in the popup's **Core prompt** card; **Reset to default** restores the shipped text.

## Package the extension for the stores

`extension/publish/publish.sh` builds a store-ready package for each store from the same source
tree, without touching it:

```bash
cd extension && bash publish/publish.sh          # both, version read from manifest.json
bash publish/publish.sh --chrome                 # Chrome Web Store only
bash publish/publish.sh --firefox --keep         # AMO package, keep the unpacked build
```

The packages land in `publish/dist/` (gitignored): `shellbridge-chrome-<version>.zip` for the
Chrome Web Store and `shellbridge-firefox-<version>.zip` for addons.mozilla.org. `--keep` leaves
the unpacked staging directories for **Load unpacked** / `about:debugging` checks. Each build is
validated before zipping: every path the manifest references must exist and every script must
parse.

The Firefox package differs from the Chrome one in its manifest only. Firefox has no background
service workers, so the build swaps `background.service_worker` for an event page
(`background.scripts`) and drops `type`. It also adds `browser_specific_settings.gecko`: the
permanent add-on ID (`shellbridge-firefox@dpax.fr`, override with `--firefox-id`), `strict_min_version`
142 (Firefox for Android accepts `data_collection_permissions` only from 142), and `data_collection_permissions`, which AMO requires for new
submissions. The extension scripts call `browser.*` only when it exists and fall back to
`chrome.*` otherwise, because Firefox's `chrome.*` methods are callback-style while Chrome's are
promise-based.

The host trusts the browser, not a token: the native messaging manifests written by `shellbridge install` name the only extension allowed to start it (`shellbridge-firefox@dpax.fr` for Firefox, the release extension ID for Chrome and Edge). The extension has no loopback host permission and makes no HTTP requests.

The icons in `extension/icons/` are generated from the brand masters in `publish/icons/`
(`bash publish/icons.sh`); `icons/logo.png` is the editable source artwork and is left out of the
packages.

The first prompt is followed by an `<environment>` block built from the host's health reply: OS and architecture, the shell the daemon executes through, the workspace working directory, and the local user. That way the model addresses the machine it actually runs on instead of guessing its shell or paths. With the daemon unreachable the block is left out and the bare prompt is still sent.

Adapters live in `extension/adapters/`: `protocol.js` parses `<shell_call>` blocks, `base.js` holds the shared implementation, and each provider file only declares its selectors. ChatGPT is implemented against every chatgpt.com build in the wild — the signed-in ProseMirror editor (`#prompt-textarea`), the logged-out/mobile "octane" shell's plain textarea (`#mobile-composer-prompt`), and the newer "codex-web" and "composer-rows" builds' `[data-composer-input]` editor, whose assistant turns are tagged with `data-turn` / `data-markdown-text-style` rather than `data-message-author-role`. The logged-out renderer tags no assistant turns at all, so when no tagged turn exists the adapter falls back to code blocks that contain a `<shell_call>`; only those blocks count, so the signed-in path and the response indices are unchanged. Because anonymous chats never leave `/`, their URL cannot identify them, so a root-path chat is scoped to a per-tab `sessionStorage` nonce. Because the composer-rows build ships no stable send-button attribute and localizes its aria-label, `base.js` also searches inside the composer (`[data-composer-footer-responsive]`, `[data-composer-rows]`, `form`) for language-independent submit controls (`button[type="submit"]`, the primary-action arrow icon).

Sending is verified rather than assumed: a click is dispatched as a full pointer/mouse/click sequence, and the adapter reports success only once the composer actually empties. A submit that React ignores therefore surfaces as *Composer did not submit* in the panel instead of a silent, unsent draft.

Writing a draft into a framework composer is verified the same way. A result is pasted into the composer — the gesture Lexical and ProseMirror ingest into their own model — and the write counts as done once the composer holds exactly **one** copy of it, counted with whitespace compared away: these editors render each line as its own block element, so the newlines of the pasted text never appear in the editor's `textContent`. The rule is one write channel per insert: the editing command and the paragraph layout are only tried when the composer is *provably still empty* after a settle window, because a framework can paint an accepted write late and "the text is not there yet" proves nothing. A single copy must then hold for a stability window, since a model replay over the DOM can double it a beat after it lands. If a build still ends up with two copies, the composer is cleared and rewritten once through another channel; failing that it is cleared and the insert reports an error, so a doubled `<shell_result>` is never sent rather than being silently accepted. Counting newlines instead of copies made a successful insert look failed, and the paragraph layout then appended a second copy on copilot.cloud.microsoft — the model received every tool result twice.

The DeepSeek composer is a plain `<textarea name="search" placeholder="Message à DeepSeek">` with hashed, build-specific classes; the adapter matches the `name` attribute and falls back to the localized placeholder's product name. Its send control is not a `<button>` but a `div[role="button"].ds-button--primary`, and it reports the disabled state only through the `ds-button--disabled` class — a provider-declared `sendDisabledSelector` keeps the adapter from spending its one click on a disabled control.

The marketing page `www.deepseek.com` serves the same hero composer classes as the chat app, but its send button only `window.open()`s `chat.deepseek.com?q=…&autosend=1` — a popup a scripted click cannot open — and its textarea caps at 800 characters, below the bootstrap prompt. The DeepSeek adapter therefore hands the first prompt off to `chat.deepseek.com` through the URL fragment, where the chat page's content script picks it up and sends it for real.

The scan loop only executes a `<shell_call>` once the set of pending calls is unchanged across two scans. Keying on the calls rather than the response's raw text is deliberate: ChatGPT keeps churning timers and controls inside the assistant bubble, so its `textContent` never stabilizes and a text-based gate would never fire. The scan timer is also leading-edge debounced, so a page that mutates continuously cannot starve the loop.

The Copilot adapter serves both Copilot hosts: `copilot.com` (the consumer shell, served from `/chat?es=SSR`) and `copilot.cloud.microsoft` (the M365 cloud shell). Both render a Lexical composer — a `contenteditable` `span` with `data-lexical-editor="true"` — but in different wrappers: `div[data-test-id="chat-input-wrapper"]` (with `#m365-chat-editor-target-element` on the editor) on `copilot.com`, and `div[data-chat-input-root]` (no editor id) on the cloud shell. The adapter declares both wrappers as its `composerScopeSelector`. The cloud shell's send/stop control is a localized `type="button"` (e.g. `"Arrêter la génération"`, `"Envoyer"`) inside `div[data-composer-send-slot]` rather than a `type="submit"`, so the adapter declares that slot as the send control — clicking the same button that, while streaming, acts as stop is prevented because it also matches `stopButtonSelector`. Assistant turns are `[data-testid="copilot-message-reply-div"]` blocks whose text carries a stable `data-message-id`; user turns are tagged `chatQuestion` and are never read as responses, so a result pasted back by the model cannot execute. The message list is virtualized (old turns unmount as the chat grows), which shifts array positions; signatures therefore key on the `data-message-id` through `responseKey` instead of the response index, and a fresh chat is scoped to a per-tab session like ChatGPT's anonymous root. Copilot also renders one code block as **two sibling elements that neither contains the other** — a hidden plaintext `<span hidden>` holding the raw `<shell_call>` next to the visible rendered block — so deduping by containment alone kept both, gave them ordinals 0 and 1, and sent the same `<shell_result>` back as two user turns. `findShellCalls` therefore groups candidates by normalized call text (`cmd` plus `cwd`) and, within a group that mixes visibility or is entirely hidden, keeps only the visible copy (or the first one when none is visible). Two *visible* blocks carrying the same command stay two calls: a model that legitimately runs a command twice must still run it twice, and a positional `ordinal` that flipped 0↔1 as the hidden copy toggled would otherwise re-run an already-executed call.

The Claude adapter is a stub whose selectors still need verification against the live site.

The floating panel's status dot reports the **daemon**, not the toggle: green when the host answers a health request, red when it does not, grey while ShellBridge is OFF. With ShellBridge ON it always agrees with *Test Connection*.

Reloading or updating the extension in `chrome://extensions` leaves content scripts already running in open tabs orphaned: their DOM still works, but every extension API call fails. ShellBridge repairs that on `onInstalled`/`onStartup` by re-injecting the content scripts into every open provider tab, and an orphan that notices a dead extension context replaces its panel with a *Reload this page to reconnect* notice. Clicking **Send Install Prompt** also re-injects on demand, so a stale tab no longer reports the wrong page.

Extension unit tests (protocol parser, signatures, and provider adapter configs) run with Node's built-in runner:

```bash
cd extension && node --test tests
```

Blocked commands offer **Deny**, **Whitelist This Path**, and **Approve & Run**. Whitelisting
trusts the command's resolved working directory. The extension keeps whitelisted paths in its
local storage, so they survive restarts and apply to every conversation. The popup's **Whitelisted
paths** card lists them with their last use, removes them, and adds new ones. A path unused for
15 days is removed automatically; each command that runs inside a whitelisted path refreshes it.
