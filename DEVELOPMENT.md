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

## Error logging

Failure paths write to the browser's console through `adapters/log.js`, so a bug report starts from the console instead of a guess about where the run stopped. Only failures are logged: a healthy session writes nothing.

Every line is prefixed `[ShellBridge:<scope>]`, where the scope says which subsystem failed: `content`, `send`, `delivery`, `exec`, `goal`, `prompt`, `health`, `storage`, the adapter's `adapter`, `native` (the host port), `background` and `popup`. A line carries the message and the error or data that explains it; a thrown `Error` is passed through, so its stack is clickable.

Where the lines land depends on the context, and each context has its own DevTools:

| Context | Open the console |
| --- | --- |
| Content script (the chat page) | The page's own DevTools console, and the page must be the extension's; Chrome and Firefox log content-script lines there |
| Background (service worker / event page) | `chrome://extensions` → the extension's **Inspect views: service worker**; Firefox: `about:debugging` → This Firefox → Inspect |
| Popup | Right-click the popup and choose **Inspect** |

A failure that repeats — a daemon that stays down, a composer that keeps refusing — is written at most once per 10 s, so a poll every few seconds cannot bury the rest. The dedupe key is the scope, the message and the error text; a different failure is always written.

`log.error` is written for the human reading the console, so the message says what failed and what it costs ("Saving the executed-call set failed; a reload may run an already-run call again"), not just that something threw. When a failure has a user-visible status in the panel, the log line goes next to it, not instead of it. A state the extension expects and handles, such as an orphaned page after an extension reload, is `log.warn`, not `log.error`: it is written once and is not a failure to chase.

The test suites switch the channel off with `ShellBridgeLog.setEnabled(false)`: they drive failure paths on purpose, and their output must stay test output.

---

## Provider adapters

Adapters live in `extension/adapters/`:

- `protocol.js` parses `<shell_call>` and `<shell_goal>` blocks (`parseShellCall`, `callsInText`, `blockCalls`), formats `<shell_result>` and the batched `<shell_result>` list (`formatShellResult`, `formatShellResults`), collapses a call seen twice into one (`uniqueCalls`), and holds the batch limits, the core prompt and the pure goal and panel helpers (`goalReminderDue`, `goalReminderCooldown`, `reminderCounter`, `llmSettled`, `goalClearQualifies`, `prunePrompted`)
- `base.js` holds the shared implementation
- one file per provider only declares its selectors

| Provider | Composer | Send control | Responses |
| --- | --- | --- | --- |
| Gemini | `rich-textarea .ql-editor[contenteditable="true"]` | `button.send-button`, localized `aria-label` | `model-response`; signed-in only, since the signed-out page keeps no conversation |
| ChatGPT | `#prompt-textarea`, `#mobile-composer-prompt`, `[data-composer-input]` | `button[type="submit"]` or primary-action icon; on the octane build the shared `button[data-composer-primary-action]` is submitted through `form.requestSubmit` | `data-turn` / `data-markdown-text-style`; logged-out fallback reads code blocks containing `<shell_call>`; user turns are `[data-message-author-role="user"]`, `[data-user-message-bubble]` |
| DeepSeek | `textarea[name="search"]` | `div[role="button"].ds-button--primary` | Prompt handed off from `www.deepseek.com` through the URL fragment |
| Copilot | Lexical `contenteditable` (`data-lexical-editor="true"`) | `div[data-composer-send-slot]` on the cloud shell | `data-message-id`; user turns never executed |
| Claude | tiptap/ProseMirror `div[data-testid="chat-input"][contenteditable="true"]` inside `[data-cds-part="composer-card"]` | `[data-cds-part="send-slot"] button` (native `disabled`, glyph is a span so the icon search misses it) | `[data-testid="assistant-message"]`; signed by `data-turn-key` because the transcript is virtualized, and `data-is-streaming` is the streaming flag |

> [!IMPORTANT]
> Copilot renders one code block as two sibling elements: a hidden plaintext copy and the visible block. Hidden duplicates are dropped. Two *visible* identical commands still count as two calls.

### One call judged once

The executed set is only written *after* a call has run, so two renders of one call that reach the
same scan are both pending, and judging them apart ran the call twice: a single
`<shell_goal action="clear">` rendered in two turns was cleared twice and answered with two
`<shell_result>` blocks. `protocol.uniqueCalls` filters the scan's pending list in
`content.js` — keeping the first call per signature, and the first per `kind`+`id`. The id is part of
the key because the model matches a result to a call by id, so one id sent twice is one call
whichever render it came from; the kind is part of it because an exec call and a goal may share an
id. Two *visible* identical commands with *different* ids stay two calls, as the adapter rule above
requires.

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

### Delivery confirmation

`hasUserTurn` answers whether a result the extension sent is now a user turn on the page, which is
what lets an unconfirmed send be retried once instead of dropped. A provider opts in by declaring
`userTurnSelector` (its user turns) and `userTurnTextSelector` (the node inside a turn that holds the
message when the turn wraps more than the text). A provider that declares neither returns `null`,
which is "cannot tell" — never "absent", since reading unknown as absent would send a result twice.
Every provider except DeepSeek and Copilot declares its turns.

Both sides of the comparison go through `stripShellTags`, which removes `<shell_call …>`,
`<shell_goal …>` and `<shell_result …>` and their closing tags. A markdown renderer that turns one of
those into an element deletes the markup from the shown turn, and a comparison that kept it would
call every landed message absent — a duplicate send now that a retry exists. A needle that is nothing
but tags has no text left to compare and answers `null` rather than "absent".

`hasCorePrompt` reads the same turns for the one tag every core prompt carries, `<shell_call>` (a
delivered result only ever carries `<shell_result>`). It is what keeps Stop on the panel after a
reload on a path the URL map never recorded; `null` again means the provider cannot tell.

### Send channels and their errors

A control is activated through exactly one channel, chosen before anything is dispatched:

- `form.requestSubmit(button)` when the provider declares `submitViaFormSelector` and the candidate
  matches it, is `type="submit"`, and its `form` has `requestSubmit`. ChatGPT's octane build
  (`chatgpt.com/uc/<uuid>`) reads the `SubmitEvent`'s own `submitter` and expects `target` to be the
  form, which a synthetic click never produces. A synchronous throw from `requestSubmit` dispatched
  nothing, so that one control falls back to a click.
- the pointer + mouse + click sequence (`clickElement`) otherwise.

Never both for one activation: a click that did submit but could not be confirmed would be submitted
a second time by a `requestSubmit`.

A failure that never activated a control says which part was missing, and returns the facts about
the page it saw:

| End of the loop | Result |
| --- | --- |
| no editor now | `Editor not found` |
| nothing was ever activated, Enter not tried | `Send control is disabled or missing` |
| nothing was ever activated, Enter was tried | `Composer ignored Enter` |
| something was activated, draft still there | `Composer did not submit`, `retryable: true` |

Only the last one is retryable: the draft is still in the composer, so the transcript can decide
whether it landed. The other three are a provider problem no retry can fix. Every failure carries a
`facts` object — `activated`, `enterTried`, `wasStreaming`, each candidate's `tag`/`type`/`aria`/
`disabled`/`visible`/`inComposer`/`hasForm`/`canRequestSubmit`, and the editor's markup flags — so the
one `[ShellBridge:send]` line `content.js` writes for it explains itself. `base.js` only logs what it
swallows, so it returns the facts instead of logging a second line.

### The goal reminder and Stop

While a goal is set the loop asks the model to continue or clear it. That reminder is only sent when
the model is genuinely idle, and `protocol` owns the whole decision:

- **`goalReminderDue`** answers "may a reminder go out now?" — false for every busy flag (`enabled`,
  `goalPending`, `streaming`, `inFlight`, `awaitingApproval`, `llmBusy`, `pendingWork`, `composing`,
  `hidden`), otherwise `now - lastActivityAt >= cooldownMs`. `goalCheckDue` is a thin delegate
  mapping `idleMs → cooldownMs`, kept for the older callers and tests.
- **`goalReminderCooldown`** spaces them out: 0 reminders → 20 s, 1 → 30 s, 2 → 40 s … capped at
  5 min. The count lives in `reminderState[conversationId]` and is reset **only when the goal
  changes** — a different text, a clear, or a new core prompt. `reminderCounter` keeps the count for
  an identical goal text, so a model that re-emits the same `<shell_goal action="set">` cannot reset
  its own backoff. It is in memory only: a reload restarts at 20 s, the safe direction.
- **`llmSettled`** decides whether the newest reply has stopped changing. `content.js` samples
  `adapter.newestResponseSample()` (`{ count, key, length }`) on every tick and requires neither the
  turn count nor the key to change and the text to grow by fewer than 12 characters for 6 s. Growth,
  not equality: ChatGPT keeps churning spinners and timers into the bubble. `llmBusyNow()` adds the
  second line of defence — `adapter.draftText()` (a draft means the user is typing or a result is
  stalled), `adapter.composerReady() === false` (a stream holds the composer), and the delivery
  queue. Everything is re-checked after the `GOAL_GET` await. The update check passes
  `llmBusyNow({ ignoreDraft: true })` only while the draft is its own leftover text from a swallowed
  send; a draft the user typed still blocks it.
- **`goalClearQualifies`** honours a `<shell_goal action="clear">` that sits anywhere in the
  transcript, before any reminder is sent. Its input is one whole-transcript scan in document order,
  so ordering is by position, not by stored signature — which is what survives Claude's
  `/new → /chat/<uuid>` move, where the conversation id inside `signatureOf` changes.
  `scanGoalCalls()` builds that list behind a cheap `/<shell_goal/` prefilter and caches it on
  `conversationId + count + newest key + newest length`, so an unchanged chat is walked once per
  cooldown at most. A clear that follows the goal's own `set` is executed if unrecorded and never
  reminded about, and its `<shell_result>` is **not** delivered: the model already saw that clear,
  so a second result is exactly the duplicate this file must never reintroduce. A clear already in
  the executed set is treated as cleared, with no `<shell_result>` either — its delivery may simply
  have failed. The verdict also reports `notMine` when a newer `set` has appeared after the origin,
  i.e. another instance owns the goal now; the origin is dropped and the DOM floor is adopted so a
  stale clear is never re-answered. One caveat drives this whole path: with the daemon down, the
  recorded entries guarantee no duplicate answer, while `GOAL_GET` still decides whether a goal is
  set.

**The shell-call length reminder** guards against a model that keeps generating past its
`<shell_call>`, which loops, and leaves the chat's Stop control with nothing to end. While a goal is
set, `goalTick` looks at each settled reply once, as it appears (`noteNewShellCallBlocks`). A reply
that issues a `<shell_call>` marks its conversation pending. When the session has then been idle for
`SHELL_CALL_IDLE_MS` (10 s), `buildShellCallReminder` is sent once: keep the response under 2k tokens
and stop at the call, because ShellBridge writes the `<shell_result>`. The pending flag is cleared
before the send, so a reply is reminded once, and a goal that ends drops its pending flag.

**Stop** (`forceStop`) clears the goal from the panel and halts shell work without touching the
chat's own stop control: the approval promise resolves `deny`, `pendingDeliveries` is emptied (the
entries stay recorded, so nothing is re-sent), the unsent exec calls of the window are recorded
`aborted`, a running command's result stays unpasted (`runExec` returns null once `stopped`), and a
batch in flight stops after its current reply (`abortBatch`) without pasting its report back
(`stopped`). The calls it did finish are recorded `aborted`, so no later scan runs them again. No
latch is needed: `Exec` refuses every later call with *No goal set*.
`retryForcedClear` reads the goal back (`GOAL_GET → GOAL_CLEAR → GOAL_GET`) instead of trusting the
clear, because the daemon may be restarting; the tick keeps retrying for 60 s.

**The panel button** is a pure decision, `protocol.panelButtonState`, rendered by
`renderPanelButton()`:

- **Send Core Prompt** until the conversation has its core prompt;
- then **Stop** for the whole remaining conversation. It is *enabled only while a goal is set*,
  because clearing that goal is the only thing it can do, and a disabled Stop carries a `No goal is
  set` title so the reason is visible rather than only grey;
- while a Stop is unconfirmed it reads *Stopping…* and stays disabled.

`goalActive` — not the `prompted` map — is what drives the enabled state, and only a **successful**
`GOAL_GET` changes it. A model that clears its goal to finish a task disables Stop and no longer
removes it; a `!goal.ok` answer (the daemon down or restarting) leaves the state untouched, so a
blip never removes the button; a confirmed Stop disables it and keeps the conversation prompted.

What keeps the button on the panel is the conversation's core prompt, tracked twice:

- the persisted `promptedConversations` map is the fast path. `markPromptSent` records a
  conversation (and resets `goalActive`, since a new prompt is a new run), and `followRoute` carries
  that one hop to the id a fresh chat lands on (`/new → /chat/<uuid>`, `/app → /app/<id>`);
- the transcript is the authority. `confirmPromptedFromTranscript()` adopts a conversation whose
  `hasCorePrompt()` is `true`, without resetting the run the way `markPromptSent` does. Both run from
  `syncRoute`, on every scan and goal tick, so a reload on `/uc/<uuid>`, a multi-hop route change and
  a fresh tab on an existing conversation all show Stop.

After a reload there is nothing in memory to say whether a goal is set, so `refreshGoalState()`
reads it: called by `checkDaemonHealth` (every 5 s while the daemon answers, visible tab only) and by
`init()` when the conversation is already prompted.

### Conversation ids

`getConversationId` takes the id from the URL path. A provider whose fresh chat lives on a path with
no conversation in it declares that path in `sessionScopedPaths` (matched exactly, so Copilot's `/`
and `/chat` do not swallow the conversations below them); with `sessionScopedRoot` the id then gets a
per-tab nonce. A provider whose fresh path is the *prefix* of the id path — Gemini's `/app` becomes
`/app/<id>` on the first send, so the id segment appears after the page loads — declares it in
`sessionScopedPrefixes` instead, which covers the path and everything below it. The whole fresh-chat
window must resolve to one id: if the id changed at that move, the goal would be orphaned and a
delivered result would read as *Conversation changed*.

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

Versions are `X.Y.Z` with every part a single digit (0-9). After `0.2.9` the next version is `0.3.0`; `0.2.10` never exists. The script refuses any other form, and `--bump` carries overflow (`--bump patch` on `0.2.9` gives `0.3.0`).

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
