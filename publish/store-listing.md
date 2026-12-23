# ShellBridge store listing

Metadata for the Chrome Web Store and addons.mozilla.org listings. The stores take these
fields from their dashboards, not from `manifest.json`: the manifest only carries the short
`description` (summary, 132 characters max in Chrome) and `homepage_url`.

| Field | Value |
| --- | --- |
| Name | ShellBridge |
| Version | see `manifest.json` |
| Summary (manifest `description`) | Bridge web chat models (Gemini, ChatGPT, Claude, DeepSeek, Copilot) to your local shell through the ShellBridge daemon. |
| Category | Developer Tools |
| Website | https://shellbridge.dpax.fr/ |
| Support email | support@dpax.fr |
| Support website | https://shellbridge.dpax.fr/ |
| License | MIT (see `LICENSE`), copyright ShellBridge contributors |
| Privacy | The extension sends prompts and command output only to the ShellBridge native host on this computer, through the browser's native messaging channel. Its only network requests of its own are made when you click Get daemon: it reads the release list and downloads the ShellBridge file from `shellbridge.dpax.fr`. The daily update check is done by the chat assistant with its own browsing, not by the extension. License checks go to Polar (`api.polar.sh`) when a license key is activated. |

## Description

ShellBridge lets the chat models you already use in your browser run commands on your own computer. A small local daemon runs on your machine, and this extension connects it to the chat page: the model asks for a shell command, the daemon runs it, and the output goes back into the conversation. Commands the daemon flags as destructive or as reaching outside your workspace wait for your approval in the floating panel first.

What it does:

- Works on Gemini, ChatGPT, Claude, DeepSeek and Microsoft Copilot pages.
- Adds a floating ShellBridge panel with one-click prompts, including the first-turn setup prompt.
- Talks only to the ShellBridge host on your computer, through the browser's native messaging channel. No port is opened and no token is needed.
- Lets you switch the bridge ON or OFF at any time; the panel is hidden while it is off.

Setup:

1. Download ShellBridge from https://shellbridge.dpax.fr/download/ (Windows ShellBridge_<version>.exe, macOS archive, or Linux .deb / .rpm) and run it once. On macOS, extract the archive and run `shellbridge install` from Terminal. It registers the host for your user account only, never as root or SYSTEM, and installs no service.
2. Open the extension popup and click Test Connection.
3. Open a supported provider page and use the panel to start a session.

Licensing:

- Gemini works without a license.
- ChatGPT, Claude, DeepSeek and Copilot need a license key. Enter it in the popup, or run `shellbridge license activate <key>`. Without a valid key the daemon refuses commands for those providers.

Support: support@dpax.fr, or https://shellbridge.dpax.fr/.

## Notes for reviewers

- The extension needs access to the listed provider hosts, `https://shellbridge.dpax.fr/*`, and the `activeTab`, `downloads`, `nativeMessaging`, `scripting`, `storage` and `tabs` permissions.
- `downloads` asks you where to save the ShellBridge file that the Get daemon button fetches from `shellbridge.dpax.fr`, then shows it to you. `shellbridge.dpax.fr` is the only site the extension contacts itself, and only on that click.
- `nativeMessaging` is used only to start the ShellBridge host and exchange its messages with the popup and the provider pages. The extension has no loopback host permission and sends no network requests to the host.
- The host is a separate native install; the extension alone does not run commands.
