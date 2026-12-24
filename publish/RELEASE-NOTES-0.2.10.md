# ShellBridge extension 0.2.10

Release notes for the browser extension (Chrome and Firefox). Changes are listed against 0.2.9.

## Highlights

- **Shell-call length reminder.** While a goal is set, a reply that issues a `<shell_call>` is checked once it settles. If the session then stays idle for 10 s, the model gets one reminder: keep the response under 2,000 tokens and stop at the call, because ShellBridge writes the `<shell_result>`. This stops a model that keeps generating past its call from looping and leaving the Stop control with nothing to end.
- **Replies capped at 2,000 tokens.** The chat interfaces cut replies off near 2,500 tokens, so the core prompt now sets a hard limit of 2,000 tokens per reply. Longer files are written in batches: the first part creates the file, each later part appends in its own reply, and the next part waits for the previous batch result.
- **Stop after the calls.** The core prompt states that a reply issuing ShellBridge calls ends at the closing fence of its last call. The model must not write a `<shell_result>` itself, not even as an example.
- **ChatGPT is never interrupted.** While ChatGPT is generating, the extension no longer writes to the composer, clicks, pastes or presses Enter. A busy delivery waits in the retry queue, and a first prompt is refused while the model is generating. The stop control is now recognised by its localized label (for example "Arrêter") and its square icon.

## Fixes

- **Stray closing fence.** A call whose closing `</shell_call>` is followed directly by a backtick fence and prose is no longer rejected. Only the text around the calls is checked: before the first call an optional language label, between calls whitespace, and after the last call nothing or text starting with three or more backticks. Prose between calls, or trailing prose without a fence, still runs nothing.
- **Fresh ChatGPT chats.** A fresh chat is now recognised from the path alone, so it works in Firefox when session storage is blocked. Before, the shared fresh chat was treated as a real conversation and kept Stop on every new chat.
- **Stale Stop state.** An entry left by one anonymous chat in a tab is dropped on a fresh chat when the transcript cannot confirm it after a grace period. Stop now shows only where the core prompt is actually in the chat.
- **Update check follows a new chat.** When the first reply of a fresh ChatGPT chat moves the tab to its conversation URL, the update check follows the move. A real switch to another chat is still dropped.

## Logging

- An orphaned page (an old content script left running after an extension reload or update) is logged once as a warning, not as an error with a stack trace. Real failures still log as errors under `[ShellBridge:<scope>]`.

## Documentation

- DEVELOPMENT.md documents the shell-call reminder, the never-interrupt rule for ChatGPT, and when to use a warning versus an error in the log.

## Upgrade notes

- No action needed. Reload the extension after updating so the new content scripts load.
