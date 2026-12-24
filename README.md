# ShellBridge

> Give web chat models a bridge to your local workspace.

![Chrome](https://img.shields.io/badge/Chrome-supported-4285F4?logo=googlechrome&logoColor=white)
![Firefox](https://img.shields.io/badge/Firefox-supported-FF7139?logo=firefoxbrowser&logoColor=white)
![Transport](https://img.shields.io/badge/transport-native%20messaging-333)
![Network](https://img.shields.io/badge/open%20ports-none-2ea44f)

---

## Demo

[![ShellBridge demo: a chat with Gemini writes a file on the local machine](images/demo-poster.jpg)](https://shellbridge.dpax.fr/#demo)

A two-minute walkthrough with Gemini, from the first prompt to a file written on the machine,
with the panel showing each command as it runs. Click the image, or watch it on
[shellbridge.dpax.fr](https://shellbridge.dpax.fr/#demo).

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
- **Batched calls.** One reply may request several commands. They run in order and their results
  return together in one message, so a multi-step inspection costs one model round-trip instead of
  one per command.

---

## Providers

| Provider | Host | Access | Status |
| --- | --- | :---: | --- |
| Gemini | `gemini.google.com` | Free | Implemented |
| ChatGPT | `chatgpt.com` | License | Implemented |
| DeepSeek | `chat.deepseek.com` | License | Implemented |
| Copilot | `copilot.com`, `copilot.cloud.microsoft` | License | Implemented |
| Claude | `claude.ai` | License | Implemented |

> [!NOTE]
> Only Gemini is free. Every other provider needs an activated license before the daemon runs its commands.
>
> **Gemini must be signed in.** The signed-out page forwards only the newest message to the model, so the model
> loses the task as soon as a result comes back and a multi-step session cannot run there. The signed-in chat
> keeps its own history; sign in before you click **Send Core Prompt**.

---

## Quick start

1. Install the daemon (see below).
2. Load the extension in `chrome://extensions`.
3. Open the popup and click **Test Connection**.
4. Turn **ShellBridge ON**.
5. Open a supported provider and click **Send Core Prompt** in the panel. Once it has been sent the button becomes **Stop** and stays for the rest of the conversation. Stop is enabled while a goal is set, and ends the run at any time; with no goal it is greyed out.

---

## 1. Install the daemon

| Platform | Package | Notes |
| --- | --- | --- |
| Windows | `ShellBridge_<version>.exe` | No installer. Double-click once to register the host under your user (HKCU). Not a service. Keep the exe in a folder you will not move. |
| Linux | `.deb` (amd64, arm64), `.rpm`, or install script | Run `shellbridge install` after installing. |
| macOS | `shellbridge_<version>_darwin_all.tar.gz` | One universal archive for Intel and Apple Silicon. Extract it, then run `shellbridge install` from Terminal (the extracted `shellbridge` file, not a service). |

**Easiest path:** on a supported chat page, open the popup and click **Get daemon**. The popup:

- downloads the latest build for your system from `shellbridge.dpax.fr`, asking you where to save it,
- shows the saved file,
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
5. If it says the host is missing, run `ShellBridge_<version>.exe` (Windows) or `shellbridge install` (Linux, macOS).

> [!TIP]
> The floating panel stays hidden while ShellBridge is OFF.

---

## Configuration

Set these as `SHELLBRIDGE_*` environment variables.

| Variable | Default | Purpose |
| --- | --- | --- |
| `SHELLBRIDGE_WORKSPACE` | `%USERPROFILE%` (Windows), home dir elsewhere | Workspace boundary |
| `SHELLBRIDGE_TIMEOUT_MS` | `25000` | Default process timeout; each call can override it with `timeout` (seconds) |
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

## Approvals

The daemon analyzes every command before it runs and flags two kinds:

- **destructive patterns**: `rm`, `sudo`, `dd`, `mkfs`, and the SQL keywords `DROP`, `TRUNCATE` and
  `DELETE FROM`;
- **path arguments** that resolve outside the workspace.

A flagged command stops in the panel and waits for you. Everything else runs at once, and the running
card shows it. The check is a fixed list of patterns, not a sandbox: unusual commands, and scripts the
model obtains and then runs, are not flagged.

## Whitelisted paths

When a command is flagged, choose one of:

- **Deny**
- **Whitelist This Path** (trusts the command's resolved working directory)
- **Approve & Run**

Whitelisted paths:

- are stored in local extension storage, so they survive restarts,
- apply to every conversation,
- lift the destructive and out-of-workspace checks for a cwd inside them (they do not stop a command that
  was never flagged, because such a command already ran),
- are listed, removed, or added in the popup's **Whitelisted paths** card,
- expire after **15 days** unused. Each command run inside a path refreshes it.

Daily update check:

- On the first prompt of each calendar day, the extension sends a second, separate message once the assistant has answered the core prompt. It carries the installed daemon version and asks the assistant to look for a newer release. It is not part of the core prompt, where the assistant ignored it. The assistant uses its own browsing, not a ShellBridge command. If a newer one exists, it tells you and offers to guide the update; otherwise it replies with one short line.
- The day of the last check is kept in local extension storage (`update_check`). The day is written only after the check message is sent, so a failed send, or a check dropped because the assistant never finished answering, does not use up the day.

---

## Reliability

Every write and send is checked, not assumed.

| Area | Guarantee |
| --- | --- |
| Send | Each control is activated through exactly one channel: the composer form's own `requestSubmit` where the provider's submit handler only accepts that (ChatGPT's octane build), otherwise a full pointer/mouse/click sequence. Success is reported once the composer empties **or** the provider starts generating. The confirmation window scales with the message (1.5 s up to 8 s), so a large paste gets the time it needs. An unconfirmed result is checked against the transcript and retried **once**; only if that fails does the panel show *Composer did not submit*. A send that never reached a control says so instead, and either way the `[ShellBridge:send]` console line carries what the page looked like: the candidates it found and the editor it wrote to. |
| Paste | The result must appear **exactly once** in the composer (whitespace ignored). A doubled write is cleared and rewritten through another channel, or reported as an error. A doubled `<shell_result>` is never sent. |
| Batching | A response may carry several calls: one fenced block each, or several calls in one block. They run one at a time in the order given and all their results are pasted back together in **one** message, matched by `id`. A batch is capped at **6 calls / 32K** result characters; the rest stay pending and run after the model replies. A flagged call keeps its own approval card and the batch continues once it is decided. |
| Execution | A `shell_call` runs only after the set of pending calls is unchanged across **two scans**. |
| Call ids | Every `shell_call` and `shell_goal` needs a unique `id`. A call without one is not run and gets one error. A reused id is skipped silently: no command, no response. One call rendered twice on the page is run **once**, even when both copies are seen in the same scan, so it can never get two results. |
| Goal | Commands are refused until the model sets a goal with `shell_goal`. While a goal is set, a goal check asks the model to finish, continue or clear it — but only once the model is genuinely idle: nothing streaming, the newest reply has stopped growing for 6 s, no command, approval, queued result or draft is in the way. Reminders back off **20 s → 30 s → 40 s …** (5 min cap) per goal, and a clearance anywhere in the transcript is honoured before any reminder. |
| Stop | Once the core prompt is sent, the panel's button becomes a red **Stop** and stays for the rest of that conversation. It is enabled only while a goal is set, since clearing that goal is the only thing it can do; with no goal it is greyed out and says *No goal is set*. It clears the goal immediately (approval denied, queued results dropped, the rest of a running batch not run) and stops shell work without touching the chat's own stop control. Until the daemon confirms the clear the button reads *Stopping…*; a daemon that is down is retried for 60 s. After a confirmed Stop — or a goal the model cleared itself — the button stays **Stop**, disabled, until the next goal is set. A reload or a route change keeps it, because the conversation's core prompt is read back from the transcript and the goal from the daemon. |
| Running panel | While a command runs, a card shows the command, cwd, id, timeout and a live elapsed time. |
| Scan loop | Leading-edge debounced, so a continuously mutating page cannot starve it. |
| Environment | The first prompt gets an `<environment>` block: OS, arch, shell, workspace, user. Omitted when the daemon is unreachable. |
| Status dot | Reports the **daemon**, not the toggle. Green = reachable, red = not, grey = OFF. |
| Orphaned tabs | After reload or update, content scripts are re-injected into open provider tabs. A stale tab shows *Reload this page to reconnect*. |

---

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Test Connection says the host is missing | Run `ShellBridge.exe` (Windows) or `shellbridge install` (Linux, macOS), then test again. |
| Status dot is red | The daemon is not reachable. Check the install with `shellbridge status`. |
| Status dot is grey | ShellBridge is OFF. Turn it ON. |
| *Composer did not submit* | The result did not reach the chat: the composer did not empty, the provider did not start generating, and the result was not found as a user turn — then one retry also failed. Reload the page and let the model continue; the command is not run again. The console line shows what the page looked like, which is what makes the next attempt worth reporting. |
| *Send control is disabled or missing* | No send control on the page could be pressed: the build changed, or the composer never enabled its button. Reload the page; if it repeats, the console line's `facts` list the candidates found so the selectors can be corrected. |
| *Composer ignored Enter* | There was no send control to press, so Enter was sent to the composer and nothing happened. Reload the page; the console line's `facts` show whether a control existed at all. |
| *Reload this page to reconnect* | The tab is stale after a reload or update. Reload the page. |
| Command is blocked | Choose **Deny**, **Whitelist This Path**, or **Approve & Run**. |
| A whitelisted path stopped working | Whitelisted paths expire after 15 days unused. Add the path again from the popup. |

---

## FAQ

**Does the extension make network requests?**
No HTTP requests. It has no loopback host permission. It reaches the daemon through native messaging.

**Which providers work?**
Gemini (free), ChatGPT, DeepSeek, Copilot and Claude (license required).

**What does the model see about my machine?**
On the first prompt, an `<environment>` block with OS, arch, shell, workspace and user. It is left out when the daemon is unreachable.

**Does the assistant check for daemon updates?**
Once a day, on the first prompt, the assistant looks up the latest ShellBridge release with its own browsing and tells you if yours is older. Nothing is downloaded or installed without you. The extension itself makes no extra requests for this.

**Where do I buy a license?**
From the link in the popup.

---

## For developers

Architecture, adapters, tests and store packaging are in [DEVELOPMENT.md](DEVELOPMENT.md).
