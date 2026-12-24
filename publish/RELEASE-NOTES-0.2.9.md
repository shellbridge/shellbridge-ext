# ShellBridge extension 0.2.9

Release notes for the browser extension (Chrome and Firefox). Changes are listed against 0.2.8.

## Highlights

- **Stop button.** The panel now has a red Stop button once the core prompt has been sent in a conversation. Stop denies any pending approval, drops queued results, aborts the rest of the running batch of calls, and clears the active goal in the daemon. It stays available after a page reload or a route change in the same conversation, and it is enabled only while a goal is set.
- **Calmer goal reminders.** Goal-check reminders are sent only when the model is genuinely idle (its newest reply has settled, nothing is streaming, the composer is free, and the tab is visible). They no longer land in a chat that is still generating, and they back off 20 s, 30 s, 40 s and so on, capped at 5 minutes per goal. A goal clear anywhere in the transcript is respected before any reminder is sent.
- **First reply runs ShellBridge.** For a local task, the model now answers with a goal and its first commands in the same reply, instead of asking you to confirm that ShellBridge is installed. The limitation is stated only after a command was actually emitted.
- **No invented results.** The core prompt forbids reporting ShellBridge state without a result received in the conversation. A missing result is reported as missing.

## Fixes

- **ChatGPT sends.** The ChatGPT build that uses the octane send control now submits correctly, and failed deliveries are confirmed or retried instead of silently lost. Send errors are now specific: editor not found, send control disabled or missing, or composer ignored Enter.
- **Stop survives a goal reset.** The panel's Stop no longer disappears when the model finishes a goal and the daemon reports "no goal".

## Logging

- Extension failures that were previously swallowed are written to the browser console under `[ShellBridge:<scope>]` (content scripts, background service worker or Firefox event page, popup, and adapters). Each message says what failed and what it costs. A repeated failure is logged at most once every 10 seconds.

## Documentation

- The README, popup hint and store listing now describe the approval check accurately: only commands the daemon flags as destructive or as reaching outside the workspace wait for approval; the rest run straight away. The check is a fixed pattern list (`rm`, `sudo`, `dd`, `mkfs`, `DROP`, `TRUNCATE`, `DELETE FROM`), not a sandbox.
- DEVELOPMENT.md documents the Stop and goal loop and where each context logs.

## Build and CI

- The release workflow runs on Node 24 (`actions/checkout` v5). Behaviour is unchanged.

## Upgrade notes

- No action needed. Reload the extension after updating so the new content scripts and the logging channel load.
