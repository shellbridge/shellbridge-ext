# ShellBridge extension: developer guide

For contributors and maintainers. For what the extension does and how users install and use it, see [README.md](README.md).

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
| `images/` | README demo poster |
| `publish/` | Packaging, icon generation, store builds |
| `tests/` | Node built-in test runner suites |

---

## Provider adapters

Adapters live in `extension/adapters/`:

- `protocol.js` parses `<shell_call>` and `<shell_goal>` blocks (`parseShellCall`, `callsInText`, `blockCalls`), formats `<shell_result>` and the batched `<shell_result>` list (`formatShellResult`, `formatShellResults`), and holds the batch limits, the core prompt and the pure goal-check and panel helpers
- `base.js` holds the shared implementation
- one file per provider only declares its selectors

| Provider | Composer | Send control | Responses |
| --- | --- | --- | --- |
| Gemini | `rich-textarea .ql-editor[contenteditable="true"]` | `button.send-button`, localized `aria-label` | `model-response`; signed-out chats also get the whole transcript replayed (`user-query` / `model-response`) |
| ChatGPT | `#prompt-textarea`, `#mobile-composer-prompt`, `[data-composer-input]` | `button[type="submit"]` or primary-action icon | `data-turn` / `data-markdown-text-style`; logged-out fallback reads code blocks containing `<shell_call>` |
| DeepSeek | `textarea[name="search"]` | `div[role="button"].ds-button--primary` | Prompt handed off from `www.deepseek.com` through the URL fragment |
| Copilot | Lexical `contenteditable` (`data-lexical-editor="true"`) | `div[data-composer-send-slot]` on the cloud shell | `data-message-id`; user turns never executed |
| Claude | tiptap/ProseMirror `div[data-testid="chat-input"][contenteditable="true"]` inside `[data-cds-part="composer-card"]` | `[data-cds-part="send-slot"] button` (native `disabled`, glyph is a span so the icon search misses it) | `[data-testid="assistant-message"]`; signed by `data-turn-key` because the transcript is virtualized, and `data-is-streaming` is the streaming flag |

> [!IMPORTANT]
> Copilot renders one code block as two sibling elements: a hidden plaintext copy and the visible block. Hidden duplicates are dropped. Two *visible* identical commands still count as two calls.

### Batching

The core prompt asks the model to batch its calls: several `<shell_call>` blocks in one response, or
several complete calls in one block. `protocol.blockCalls` reads all calls of a code block, so
`findShellCalls` yields one candidate per call — and **several candidates can share one block node**.
Anything keyed by node must therefore handle more than one call per node:

- `content.js` keeps a node's in-page claim as a space-joined list of signatures, not one signature.
- The running panel shows `Running <step>/<total>` for a batch (`showRunning`, `runExec`).
- The batch loop in `processPending` runs at most `BATCH_MAX_CALLS` calls in order, stops at
  `BATCH_MAX_RESULT_CHARS` of output, and delivers every result in one message through
  `formatShellResults`. A call that throws becomes its own error result; the batch continues.
- Calls past either limit are deferred per response key until a newer model response exists, so a
  leftover never runs before the model has seen the first batch.
- Delivery records one signature per call. A retry re-sends the whole batched message, and
  `hasUserTurn` matches its tail, so confirmation works unchanged.

### History replay

An adapter opts in with `replayTurnSelector` (plus `replayUserTurnSelector` and the text
selectors). Only the signed-out Gemini chat does: its backend forwards just the newest message, so
the model would lose the task the moment a result came back. `content.js` sends every message
through `adapter.buildPrompt`, which prepends the turns read from the page.

- `replayWhenSelector` gates the replay to the signed-out page (`a[aria-label="Sign in" i]`); a
  signed-in chat keeps its own history and must not receive copies of it.
- The new message is fenced in `[shellbridge message]` … `[/shellbridge message]` and read back out
  with `protocol.replayMessage`, so a replayed turn is never replayed twice.
- `protocol.fitReplayHistory` caps a turn and the whole transcript: the first prompt stays, the
  newest turns win, and the pasted prompt stays within what a Quill composer renders reliably.

### Delivery confirmation

`hasUserTurn` answers whether a result the extension sent is now a user turn on the page, which is
what lets an unconfirmed send be retried once instead of dropped. It reads `userTurnSelector` and
`userTurnTextSelector` (optionally narrowed by `transcriptTurnSelector`) first and falls back to the
replay keys, so a provider that keeps its own history (Claude) can confirm a delivery without
replaying it — `buildPrompt` and `getTranscript` read only the `replay*` keys.

### Response keys

`responseKey` builds a signature from the provider's own per-message attribute, declared as
`responseKeyAttribute` (default `data-message-id`; Claude uses `data-turn-key`). A virtualized
transcript unmounts old turns and shifts array positions, so the index is only the fallback for a
build whose turns carry no id.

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
- `shellbridge-chrome-0.2.5/`: the same Chrome build, unpacked, refreshed on every Chrome build. The name is fixed on purpose: Chrome derives an unpacked extension's ID from its path, so the ID stays stable and the native-messaging manifest keeps matching it.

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

See also [publish/store-listing.md](publish/store-listing.md).
