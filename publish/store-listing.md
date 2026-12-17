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
| Privacy | The extension sends prompts and command output only to the ShellBridge daemon on `127.0.0.1`. License checks go to Polar (`api.polar.sh`) when a license key is activated. |

## Description

ShellBridge lets the chat models you already use in your browser run commands on your own computer. A small local daemon runs on your machine, and this extension connects it to the chat page: the model asks for a shell command, you approve the flow from the floating panel, and the output goes back into the conversation.

What it does:

- Works on Gemini, ChatGPT, Claude, DeepSeek and Microsoft Copilot pages.
- Adds a floating ShellBridge panel with one-click prompts, including the first-turn setup prompt.
- Talks only to the daemon on `127.0.0.1:43110`, protected by a token saved on your machine.
- Lets you switch the bridge ON or OFF at any time; the panel is hidden while it is off.

Setup:

1. Install the ShellBridge daemon from https://shellbridge.dpax.fr/#download (Windows installer or Linux .deb / .rpm). It runs as a background service for your user account, never as root or SYSTEM.
2. Open the extension popup, paste the daemon token from `~/.shellbridge/token` (`%USERPROFILE%\.shellbridge\token` on Windows), and save it.
3. Open a supported provider page and use the panel to start a session.

Licensing:

- Gemini works without a license.
- ChatGPT, Claude, DeepSeek and Copilot need a license key. Enter it in the popup, or run `shellbridge license activate <key>`. Without a valid key the daemon refuses commands for those providers.

Support: support@dpax.fr, or https://shellbridge.dpax.fr/.

## Notes for reviewers

- The extension only needs access to the listed provider hosts, `127.0.0.1` for the daemon, and the `activeTab`, `scripting`, `storage` and `tabs` permissions.
- The daemon is a separate native install; the extension alone does not run commands.
