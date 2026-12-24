// Shared adapter implementation for every supported web chat provider.
// Each provider file describes its DOM with selectors and content.js drives the
// resulting adapter object through one common interface.
(() => {
  // Shared error channel, prefixed per provider. Failures the adapter merely *returns* (no editor, no
  // send control) are logged once by content.js, which sees them with the conversation at hand; what
  // is logged here is only what the adapter swallows itself.
  const log = window.ShellBridgeLog ?? { error() {} };
  const protocol = window.ShellBridgeProtocol;
  if (!protocol) {
    log.error('adapter', 'ShellBridge protocol.js must load before base.js; no provider adapter can be built');
    throw new Error('ShellBridge protocol.js must load before base.js');
  }

  const DEFAULT_CODE_SELECTOR = 'pre code, code-block code, code-block pre, pre';
  const SEND_DEADLINE_MS = 4000;
  const SEND_POLL_MS = 100;
  // How long one activated control may take to empty the composer before the
  // next control (or Enter) is tried. Re-rendering a composer after a send is
  // not instant; 500 ms was too short for real builds.
  const COMPOSER_CONSUME_MS = 1500;
  // A large paste puts tens of kilobytes in the composer, and a framework needs
  // proportionally longer to ingest it and submit it. The confirmation window
  // therefore grows with the payload past a threshold that a plain
  // <shell_result> never reaches.
  const SEND_CONFIRM_CHARS_PER_MS = 8;
  const SEND_CONFIRM_THRESHOLD_CHARS = 4000;
  const SEND_CONFIRM_MAX_MS = 8000;
  // The last characters of the message an already-rendered user turn is matched
  // on: a long message is compared by its tail, which identifies it well enough
  // and keeps a large paste from being searched in full on every poll.
  const HAS_USER_TURN_TAIL_CHARS = 200;
  // The tags of every ShellBridge block, closing ones included. A renderer that
  // consumes one into its own element removes the markup and keeps the body, so
  // a comparison that kept the tags would read a landed message as absent and
  // send it twice.
  const SHELL_TAG_PATTERN = /<\/?shell_(?:call|goal|result)\b[^>]*>/gi;
  // The core prompt always carries a call — the popup warns about a saved one
  // that does not — and a delivered result never does, so this one tag tells the
  // two apart in a user turn.
  const CORE_PROMPT_MARKER = /<shell_call\b/i;
  // How far up from the composer the structural send-button search walks.
  const COMPOSER_ANCESTOR_DEPTH = 12;
  // The wrapper that owns a provider's composer and its send control when the
  // build is not a <form> and carries no data-composer-* attributes.
  const DEFAULT_COMPOSER_SCOPE_SELECTOR =
    '[data-composer-footer-responsive], [data-composer-rows], form';

  // Language-independent submit controls a composer may render. ChatGPT's
  // "composer-rows" build has no data-composer-submit and a localized
  // aria-label ("Envoyer", "Enviar"), but its send button is the form's only
  // type="submit" and carries the primary-action arrow icon.
  const STRUCTURAL_SEND_SELECTOR = [
    'button[type="submit"]',
    'button[data-composer-submit]',
    'button:has(svg.icon-primary-action)',
  ].join(', ');

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    // A shim or an odd node with no measurable box cannot be proven hidden, so
    // it counts as visible; the alternative would drop it from call discovery.
    if (typeof el.getBoundingClientRect !== 'function') return true;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // Most builds disable the send control through the property or aria-disabled;
  // DeepSeek's is a div whose only disabled signal is a class. Treating a
  // disabled control as enabled would spend the loop's single click on it and
  // report "Composer did not submit", so each provider can declare the class.
  function isDisabled(button, disabledSelector) {
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') return true;
    return Boolean(disabledSelector && button.matches?.(disabledSelector));
  }

  // The window a send gets to prove itself. A small result keeps the floor; a
  // large paste gets up to the cap, because the composer has to ingest the
  // whole payload before it can submit it.
  function sendConfirmMs(payload) {
    const len = String(payload || '').length;
    if (len <= SEND_CONFIRM_THRESHOLD_CHARS) return COMPOSER_CONSUME_MS;
    const scaled = COMPOSER_CONSUME_MS + Math.floor((len - SEND_CONFIRM_THRESHOLD_CHARS) / SEND_CONFIRM_CHARS_PER_MS);
    return Math.min(scaled, SEND_CONFIRM_MAX_MS);
  }

  // Providers render several editors over the conversation lifetime (an open
  // "edit message" box, a hidden composer). The first visible one is the live
  // composer; failing that the first match is still better than nothing.
  // A selector list can describe the same message through overlapping
  // attributes (role on the bubble and on an inner wrapper), and some builds
  // keep hidden mobile/desktop copies. Only the outermost, visible elements are
  // real turns: keeping duplicates would shift the response indices that
  // signatures are built from.
  function outermostElements(nodes) {
    const list = Array.from(nodes);
    const roots = list.filter((el) => !list.some((other) => other !== el && other.contains(el)));
    const visible = roots.filter(isVisible);
    return visible.length ? visible : roots;
  }

  // Copilot renders one code block as two sibling elements that neither
  // contains the other: a hidden plaintext copy (<span hidden> holding the raw
  // <shell_call>) and the visible rendered block. Deduping by containment alone
  // keeps both, and each then runs the call once. So identical call text is
  // collapsed within its group — preferring a visible member — while two
  // separate calls that merely share a command stay separate. Members are
  // dropped only when the group mixes visibility or is entirely hidden; two
  // visible copies are two real calls.
  function dedupeCalls(candidates) {
    const groups = new Map();
    for (const candidate of candidates) {
      const key = `${candidate.kind}\u0000${candidate.id}\u0000${candidate.cwd}\u0000${candidate.cmd}`.replace(/\s+/g, ' ');
      const group = groups.get(key);
      if (group) group.push(candidate);
      else groups.set(key, [candidate]);
    }
    const dropped = new Set();
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const visible = group.filter((c) => isVisible(c.node));
      if (visible.length === group.length) continue;
      const keep = visible.length ? visible : group.slice(0, 1);
      for (const candidate of group) {
        if (!keep.includes(candidate)) dropped.add(candidate);
      }
    }
    return dropped.size ? candidates.filter((c) => !dropped.has(c)) : candidates;
  }

  // The logged-out renderer tags no turns; the code block is the only stable
  // structure. Only blocks that carry a complete-looking call are responses:
  // that keeps RESPONSE_WINDOW slots and response indices stable as the chat
  // grows, and user result blocks can never qualify (escaped upstream).
  // Whether text holds a ShellBridge tag that the response scan must look at: a call or a goal.
  function carriesShellTag(text) {
    return /<shell_(?:call|goal)\b/i.test(text || '');
  }

  function fallbackResponses(selector) {
    return outermostElements(document.querySelectorAll(selector)).filter(
      (el) =>
        carriesShellTag(el.textContent) &&
        !el.closest('[data-message-author-role="user"]'),
    );
  }

  // Anonymous chats stay on "/", so every one of them would share the same
  // origin-only conversation id and the persisted `executed` set. A per-tab
  // nonce (sessionStorage outlives reloads, not new tabs) separates them.
  // Without storage the id must not change between scans, so return ''.
  function sessionNonce(name) {
    try {
      const storage = window.sessionStorage;
      const key = `shellbridge:session:${name}`;
      const stored = storage.getItem(key);
      if (stored) return stored;
      const nonce = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      storage.setItem(key, nonce);
      return nonce;
    } catch (error) {
      // Without a nonce the fresh-chat path has no per-tab identity, so two tabs on it merge.
      log.error('adapter', `sessionStorage is unavailable for the ${name} session nonce; fresh chats in different tabs share one id`, error);
      return '';
    }
  }

  // One user turn's text. A provider declares the node that holds the message
  // when the turn element wraps more than the text (controls, labels, an
  // attachment strip), because reading the turn itself would include them.
  function transcriptTurnText(turn, textSelector) {
    const node = textSelector ? turn.querySelector?.(textSelector) : null;
    return String((node || turn).textContent || '').trim();
  }

  function findEditor(selector) {
    const editors = Array.from(document.querySelectorAll(selector));
    return editors.find(isVisible) || editors[0] || null;
  }

  // The element that owns both the composer and its send control, searched from
  // the editor upwards. ChatGPT's composer-rows build wraps them in
  // [data-composer-footer-responsive]; the classic app uses a <form>. Copilot
  // wraps them in [data-test-id="chat-input-wrapper"], so the selector is a
  // provider declaration with those builds as the default. Scoping the
  // structural search keeps unrelated submit controls (search boxes, dialogs)
  // out of reach.
  function composerScope(editor, selector) {
    let node = editor?.parentElement || null;
    for (let depth = 0; node && depth < COMPOSER_ANCESTOR_DEPTH; depth += 1) {
      if (node.matches?.(selector)) return node;
      node = node.parentElement;
    }
    return null;
  }

  // The composer's own container: the nearest ancestor of the editor that
  // holds a declared send control. A build with hashed, unstable classes
  // (DeepSeek) has to declare a generic send selector, and that selector must
  // not reach outside the composer — clicking a sidebar "New chat" or a page
  // CTA would wipe the draft or navigate away. Walking up to the first
  // ancestor that owns one keeps the filter tight without guessing at layout.
  // Null means no declared control lives near the editor, so nothing is
  // filtered out and the caller keeps its old behaviour.
  function composerContainer(editor, declared) {
    if (!declared.length) return null;
    let node = editor?.parentElement || null;
    for (let depth = 0; node && depth < COMPOSER_ANCESTOR_DEPTH; depth += 1) {
      const owns = declared.some((button) => node.contains?.(button));
      if (owns) return node;
      node = node.parentElement;
    }
    return null;
  }

  // Send candidates in preference order: the provider's declared selectors
  // first, then language-independent controls inside the composer scope. The
  // latter exist because some builds ship neither data-composer-submit nor a
  // stable test id, and localize aria-label ("Envoyer"), which no static
  // selector can match. Controls declared by a selector that also matches
  // outside the composer are kept only when they sit inside its container.
  function sendButtons(sendButtonSelector, editor, scopeSelector) {
    const declared = Array.from(document.querySelectorAll(sendButtonSelector));
    const container = composerContainer(editor, declared);
    const scope = composerScope(editor, scopeSelector);
    const buttons = container
      ? declared.filter((button) => container.contains(button))
      : declared;
    if (scope) {
      for (const button of scope.querySelectorAll(STRUCTURAL_SEND_SELECTOR)) {
        if (!buttons.includes(button)) buttons.push(button);
      }
    }
    return buttons;
  }

  // `.click()` produces a bare pointer event with no coordinates. React's
  // synthetic event system and some submit handlers ignore it, so the full
  // pointer + mouse + click sequence is dispatched first and `.click()` is kept
  // as the fallback (it is what a real activation runs last).
  // Never-interrupt invariant: clickElement, pressEnter and submitThroughForm
  // may only run from insertAndSend, after the stop-state check and the
  // generation gate. Do not add a new interaction path that bypasses them.
  function clickElement(button) {
    const rect = button.getBoundingClientRect?.() || { width: 0, height: 0, left: 0, top: 0 };
    const opts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    };
    // Each constructor is probed: the adapter is unit-tested in a bare VM
    // context that has neither PointerEvent nor MouseEvent.
    const dispatch = (type, Ctor) => {
      if (typeof Ctor !== 'function' || typeof button.dispatchEvent !== 'function') return;
      button.dispatchEvent(new Ctor(type, opts));
    };
    dispatch('pointerdown', window.PointerEvent);
    dispatch('mousedown', window.MouseEvent);
    dispatch('pointerup', window.PointerEvent);
    dispatch('mouseup', window.MouseEvent);
    button.click();
  }

  // Enter is the composer's own submit gesture. ProseMirror only treats it as a
  // send when the key event is trusted, so this is a best-effort fallback after
  // the button click: it is dispatched synchronously (not inside a timer) so a
  // real keydown handler sees it in the same task as the click.
  // Never-interrupt invariant: see clickElement; only insertAndSend presses Enter.
  function pressEnter(editor) {
    if (!editor || typeof window.KeyboardEvent !== 'function') return;
    const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    for (const type of ['keydown', 'keypress', 'keyup']) {
      editor.dispatchEvent(new window.KeyboardEvent(type, init));
    }
  }

  // A textarea's `textContent` is its markup, not the draft; its live text is
  // `value`. Contenteditable composers are the reverse.
  function editorText(editor) {
    if (!editor) return '';
    if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
      return String(editor.value || '');
    }
    return String(editor.textContent || '');
  }

  // A send is proved by either of two signals, and one of them alone is not
  // enough: an empty composer is the direct proof a submit handler ran, while
  // a provider that starts generating has plainly accepted the draft even
  // before the box repaints empty. The transition is what counts — a stream
  // that was already running when the control was clicked says nothing about
  // this draft, so it must not be read as success.
  //
  // The composer is read through the selector on every check, not through the
  // node captured before the click: a send often remounts the editor (a first
  // message moves the chat to its own URL), and the detached node keeps the old
  // draft text, which would report a sent message as "did not submit".
  //
  // A MutationObserver (microtask delivery, no background-tab timer clamping)
  // provides the promptness; the timeout only bounds the wait. The bare VM the
  // adapter is tested in has no observer, so the poll is the fallback.
  function waitForSubmit(editorSelector, confirmMs, wasStreaming, isStreaming) {
    return new Promise((resolve) => {
      const landed = () => {
        const live = findEditor(editorSelector);
        if (!live || !editorText(live).trim()) return true;
        return !wasStreaming && isStreaming();
      };
      const finish = (value) => {
        clearTimeout(timer);
        clearTimeout(poll);
        observer?.disconnect();
        resolve(value);
      };
      // An immediate first check keeps a fast submit from waiting on the timer.
      if (landed()) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => finish(false), confirmMs);
      let poll = null;
      let observer = null;
      if (typeof window.MutationObserver === 'function' && document.documentElement) {
        observer = new window.MutationObserver(() => {
          if (landed()) finish(true);
        });
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
        });
      } else {
        // Chained timers rather than setInterval: the bare VM the adapter is
        // tested in has setTimeout but no setInterval.
        const tick = () => {
          if (landed()) {
            finish(true);
            return;
          }
          poll = setTimeout(tick, SEND_POLL_MS);
        };
        poll = setTimeout(tick, SEND_POLL_MS);
      }
    });
  }

  // A rich-text composer (ProseMirror) ingests DOM mutations and turns them
  // into editor state on its next observer flush; React then re-renders the
  // send button as enabled. Clicking in the same tick as the insert can be read
  // as an empty draft, so give both frameworks one frame plus a beat.
  async function settle() {
    await new Promise((resolve) => setTimeout(resolve, SEND_POLL_MS));
  }

  function setNativeValue(editor, text) {
    const proto = editor instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(editor, text);
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }

  function selectContents(editor, collapseToEnd) {
    const selection = window.getSelection();
    if (!selection) return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    if (collapseToEnd) range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  // A stale draft left in the composer would be sent along with the result, so
  // the editor is emptied through the browser's editing commands first (which
  // contenteditable editors like ProseMirror observe) and the DOM only as a
  // last resort.
  function clearEditable(editor) {
    if (!editor.textContent) return;
    editor.focus();
    selectContents(editor, false);
    const deleted = typeof document.execCommand === 'function' && document.execCommand('delete');
    if (!deleted && editor.textContent) {
      editor.replaceChildren();
      editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }
  }

  // How long a write gets to appear in the composer before its channel is
  // abandoned as ignored, and how often the composer is re-read meanwhile.
  // A framework may accept a write and paint it many frames later, so this must
  // cover observed render latency, not just the dispatch.
  const INSERT_SETTLE_MS = 400;
  // A large paste can be tens of kilobytes, and Quill renders a paste of that
  // size slower than a one-line result. The settle window therefore grows with
  // the payload, capped so a composer that ignores the write is still reported
  // within a few seconds instead of stalling the loop.
  const INSERT_SETTLE_CHARS_PER_MS = 20;
  const INSERT_SETTLE_MAX_MS = 4000;

  function insertSettleMs(payload) {
    const scaled = INSERT_SETTLE_MS + Math.floor(String(payload || '').length / INSERT_SETTLE_CHARS_PER_MS);
    return Math.min(scaled, INSERT_SETTLE_MAX_MS);
  }
  // A draft that has landed must still read as one copy this long afterwards,
  // so a framework that re-renders its model over the DOM cannot double it once
  // the insert has reported success.
  const INSERT_STABLE_MS = 250;
  const INSERT_POLL_MS = 25;

  // Line breaks and indentation are compared away: a framework renders each line
  // as its own block element, so the written text's newlines never appear in the
  // editor's textContent. Counting newlines — the old check — reported every
  // successful insert as failed.
  function normalizedText(value) {
    return String(value || '').replace(/\s+/g, '');
  }

  // The text without its ShellBridge tags. A markdown renderer may consume a
  // `<shell_call …>` block into its own element and keep only the body, so the
  // tags are removed from both sides of every transcript comparison: what is
  // compared is what such a renderer would show.
  function stripShellTags(text) {
    return String(text || '').replace(SHELL_TAG_PATTERN, '');
  }

  function countOccurrences(haystack, needle) {
    if (!needle) return 0;
    let count = 0;
    let at = haystack.indexOf(needle);
    while (at !== -1) {
      count += 1;
      at = haystack.indexOf(needle, at + needle.length);
    }
    return count;
  }

  // Emptiness is the only reliable "nothing landed" signal: a framework may
  // render an accepted write late, and re-reading the DOM can never prove a
  // write was rejected — only that it has not been painted yet.
  function composerIsEmpty(editor) {
    return normalizedText(editor?.textContent) === '';
  }

  // How many copies of the draft the composer holds. Anything above one is the
  // bug this file must never reintroduce: copilot.cloud.microsoft sent every
  // <shell_result> twice, once newline-collapsed and once as paragraphs,
  // because a second write channel ran after the first had already landed.
  function draftCopies(editor, text) {
    return countOccurrences(normalizedText(editor?.textContent), normalizedText(text));
  }

  // Polls until `predicate` holds or the window expires. Timers rather than
  // requestAnimationFrame: a background tab never fires an animation frame, and
  // the send loop must not wait on tab visibility.
  async function waitFor(predicate, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (predicate()) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, INSERT_POLL_MS));
    }
  }

  // Waits for exactly `count` copies. A draft that is still being painted reads
  // as 0 for a while, so a bare "is it there yet" check would abandon a healthy
  // channel and let the next one write a second copy.
  function waitForCopies(editor, text, count, timeoutMs) {
    return waitFor(() => draftCopies(editor, text) === count, timeoutMs);
  }

  // A single copy that a framework re-renders from its model can still turn
  // into two a frame later. The count must therefore hold for the whole window,
  // not just be observed once — and one bad reading is final, because a
  // duplicate write that has happened does not undo itself.
  async function waitForStableCopies(editor, text, count) {
    const deadline = Date.now() + INSERT_STABLE_MS;
    while (Date.now() < deadline) {
      if (draftCopies(editor, text) !== count) return false;
      await new Promise((resolve) => setTimeout(resolve, INSERT_POLL_MS));
    }
    return true;
  }

  // The clipboard payload a paste carries. Some Chromium builds drop the
  // clipboardData a synthetic ClipboardEvent is constructed with, so it is also
  // defined on the instance; a bare VM without the constructors dispatches
  // nothing and the caller falls through to its own checks.
  function pasteText(editor, text) {
    const data = typeof DataTransfer === 'function' ? new DataTransfer() : null;
    data?.setData('text/plain', text);
    const init = { bubbles: true, cancelable: true, composed: true };
    if (data) init.clipboardData = data;
    let event;
    if (typeof ClipboardEvent === 'function') event = new ClipboardEvent('paste', init);
    else if (typeof Event === 'function') event = new Event('paste', init);
    else return;
    if (data) {
      Object.defineProperty(event, 'clipboardData', { configurable: true, get: () => data });
    }
    editor.dispatchEvent(event);
  }

  // A framework composer (Lexical, ProseMirror) keeps its document in its own
  // model and re-renders the DOM from it, so a DOM write is not a harmless
  // second way to say the same thing: the model already holds the first copy.
  //
  // The rule here is therefore: exactly one write channel per insert, and the
  // next channel is only tried once the composer is *provably still empty*
  // after the settle window. Emptiness is the only unambiguous signal — a
  // framework can paint an accepted write late, so "the text I expect is not
  // there yet" proves nothing, and acting on it is precisely how the second
  // copy got written.
  //
  // A paste is the gesture these editors ingest, so it goes first and normally
  // wins. The editing command and the paragraph layout remain for builds with no
  // paste handler. A composer left holding two copies is cleared and re-written
  // once through a different channel; if it still is not exactly one copy the
  // draft is cleared and the insert reports failure, so a doubled result is
  // never sent.
  async function insertIntoEditable(editor, text) {
    const payload = String(text);
    const settleMs = insertSettleMs(payload);
    clearEditable(editor);
    editor.focus();
    selectContents(editor, true);
    // A stale draft in the model would be sent along with the result, so the
    // insert waits until the clear has actually landed.
    await waitForCopies(editor, payload, 0, settleMs);

    // Each channel runs only while the composer is empty. Once one of them has
    // produced exactly one copy the others are skipped entirely, so no build can
    // receive two writes by being merely slow.
    pasteText(editor, payload);
    if (await waitForCopies(editor, payload, 1, settleMs)) {
      if (await waitForStableCopies(editor, payload, 1)) return true;
      return recoverDraft(editor, payload);
    }
    // A copy landed but not exactly one: something doubled it.
    if (!composerIsEmpty(editor)) return recoverDraft(editor, payload);

    if (typeof document.execCommand === 'function') {
      document.execCommand('insertText', false, payload);
      if (await waitForCopies(editor, payload, 1, settleMs)) {
        if (await waitForStableCopies(editor, payload, 1)) return true;
        return recoverDraft(editor, payload);
      }
      if (!composerIsEmpty(editor)) return recoverDraft(editor, payload);
    }

    // Last resort for a build whose composer ignores both. ProseMirror reads its
    // own state from the document, but emitting `input` keeps React's controlled
    // value in sync so the framework does not wipe the paragraphs on its next
    // render. One paragraph per line is the shape a user's own paste takes.
    const nodes = payload.split('\n').map((line) => {
      const p = document.createElement('p');
      if (!line) p.appendChild(document.createElement('br'));
      else p.textContent = line;
      return p;
    });
    editor.replaceChildren(...nodes);
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: payload }));
    if (await waitForCopies(editor, payload, 1, settleMs)) {
      if (await waitForStableCopies(editor, payload, 1)) return true;
    }
    return recoverDraft(editor, payload);
  }

  // A build that renders one write twice — a model re-render over the DOM, or a
  // paste handled along with the editing command — cannot be trusted to honour
  // the channel that doubled it. The composer is cleared and the draft written
  // once through the editing command instead. Passing or failing, the composer
  // is left either holding exactly one copy or empty: never two.
  async function recoverDraft(editor, payload) {
    const settleMs = insertSettleMs(payload);
    clearEditable(editor);
    await waitForCopies(editor, payload, 0, settleMs);
    if (typeof document.execCommand === 'function') {
      document.execCommand('insertText', false, payload);
    }
    if (await waitForCopies(editor, payload, 1, settleMs)) return true;
    // Still doubled (or nothing landed): empty the composer so no partial or
    // doubled result is ever submitted, and let the caller report the failure.
    clearEditable(editor);
    await waitForCopies(editor, payload, 0, settleMs);
    return false;
  }

  // Elements under `root` whose text carries a call, in document order. Rendering
  // engines disagree on how fenced blocks are structured and may split a call
  // across highlighted spans, so the fallback cannot rely on a fixed node shape:
  // any element whose text carries complete calls qualifies, and `findShellCalls`
  // keeps only the outermost of overlapping matches.
  function callElements(root) {
    const nodes = [];
    for (const el of root.querySelectorAll('*')) {
      if (carriesShellTag(el.textContent)) nodes.push(el);
    }
    return nodes;
  }

  function attempt(fn, fallback = null) {
    try {
      return fn();
    } catch {
      return fallback;
    }
  }

  // An activated control is submitted through its form when the provider says
  // that is the only gesture its handler honours. `requestSubmit(button)`
  // produces the exact shape a React `onSubmit` reads (`target` the form,
  // `submitter` the button), which a synthetic click may never reach. The
  // channel is chosen per control before anything is dispatched: a click that
  // did submit but could not confirm would be submitted twice by a later
  // requestSubmit, and the reverse, so a control is never sent through both.
  // Null means "not this channel", and the caller clicks instead.
  // Never-interrupt invariant: see clickElement; only insertAndSend submits.
  function submitThroughForm(button, selector) {
    const matches = attempt(() => button.matches?.(selector), false);
    if (!matches) return null;
    if (attempt(() => button.type, '') !== 'submit') return null;
    const form = attempt(() => button.form, null);
    if (typeof form?.requestSubmit !== 'function') return null;
    return () => form.requestSubmit(button);
  }

  // A send that fails returns the facts about the page it failed on, so the one
  // log line content.js already writes for a failure explains itself. Every
  // access is optional and guarded: a shim or an unexpected node must never turn
  // a send failure into a throw. `aria` is sliced because a localized tooltip can
  // be a whole sentence.
  const FACTS_TEXT_CHARS = 40;

  function sendFacts({
    activated,
    enterTried,
    wasStreaming,
    editor,
    editorSelector,
    sendButtonSelector,
    sendDisabledSelector,
    scopeSelector,
  }) {
    const short = (value) => {
      const text = attempt(() => String(value ?? ''), '');
      return text.length > FACTS_TEXT_CHARS ? `${text.slice(0, FACTS_TEXT_CHARS)}…` : text;
    };
    const live = attempt(() => findEditor(editorSelector), editor);
    const describe = (button) => ({
      tag: short(attempt(() => button.tagName, '')),
      type: short(attempt(() => button.type, '')),
      aria: short(attempt(() => button.getAttribute?.('aria-label'), '')),
      disabled: attempt(() => Boolean(button.disabled), null),
      ariaDisabled: short(attempt(() => button.getAttribute?.('aria-disabled'), '')),
      visible: attempt(() => isVisible(button), null),
      inComposer: attempt(() => button === editor || Boolean(editor?.contains?.(button)), false),
      hasForm: attempt(() => Boolean(button.form), false),
      canRequestSubmit: attempt(() => typeof button.form?.requestSubmit === 'function', false),
    });
    return {
      activated,
      enterTried,
      wasStreaming,
      candidates: attempt(() => sendButtons(sendButtonSelector, live, scopeSelector).map(describe), []),
      editor: {
        tag: short(attempt(() => live?.tagName, '')),
        role: short(attempt(() => live?.getAttribute?.('role'), '')),
        composerInput: attempt(() => Boolean(live?.closest?.('[data-composer-input]')), false),
        chatgptComposer: attempt(() => Boolean(live?.closest?.('[data-chatgpt-composer]')), false),
      },
    };
  }

  function createAdapter(config) {
    const {
      name,
      responseSelector,
      editorSelector,
      sendButtonSelector,
      stopButtonSelector,
      sendDisabledSelector,
      chatUrl,
      codeSelector = DEFAULT_CODE_SELECTOR,
      fallbackResponseSelector,
      sessionScopedRoot = false,
      // Paths (after trailing-slash trimming) whose URL carries no conversation
      // identity. The empty string is the root path "/". Copilot keeps every
      // fresh chat on "/chat" until it is created, so that path qualifies too.
      sessionScopedPaths = [''],
      // Extra placeholders for a provider that gives a chat an id segment only
      // once it exists (Gemini's fresh chat is "/app" and becomes "/app/<id>").
      // A placeholder path also covers the paths made by appending segments to
      // it, so the whole fresh-chat window — before and after the id appears —
      // resolves to the same tab session instead of changing the conversation
      // id mid-session. Declaring the bare "/app" instead would cover only the
      // page before the first send.
      sessionScopedPrefixes = [],
      composerScopeSelector = DEFAULT_COMPOSER_SCOPE_SELECTOR,
      // The attribute a provider stamps on a rendered turn to identify it. A
      // virtualized transcript unmounts old turns, so the array position is not
      // an identity; whichever attribute carries the provider's own id is
      // declared here. Builds disagree on its name (data-message-id,
      // data-turn-key), so it cannot stay hard-coded.
      responseKeyAttribute = 'data-message-id',
      // Turns that let the adapter answer "is this message on the page now?".
      // `userTurnSelector` selects the user turns, and `userTurnTextSelector` is
      // the node inside a user turn that holds the message when the turn wraps
      // more than the text. A provider that declares neither cannot tell.
      userTurnSelector,
      userTurnTextSelector,
      // The send control whose submit handler only runs for the form's own
      // submit event, so a synthetic click is ignored. Declaring it makes the
      // activation call `form.requestSubmit(button)` instead of clicking.
      submitViaFormSelector,
    } = config;

    return {
      name,

      // Some providers serve their composer from a marketing landing page whose
      // send control opens the real chat in a new tab through window.open — a
      // call Chrome blocks on a scripted click, with a textarea capped far below
      // the bootstrap prompt. On such a host the adapter cannot converse, so
      // content.js hands the prompt off to `chatUrl` instead of pretending to
      // send it. Providers without a separate chat origin return null.
      handoffUrl() {
        if (!chatUrl) return null;
        // The origin is taken by string match, not the URL constructor, because
        // this method is unit-tested in a bare VM context that has no URL.
        const match = /^(https?:\/\/[^/]+)/i.exec(chatUrl);
        const targetOrigin = match ? match[1] : '';
        const here = String(window.location.origin || '');
        return targetOrigin && targetOrigin !== here ? chatUrl : null;
      },

      // Whether the page is a fresh chat whose id is session-scoped. Independent of the nonce: when storage
      // is blocked the id carries no `#session=` part, but the chat is still the shared fresh one.
      isFreshChat() {
        const path = window.location.pathname.replace(/\/+$/, '');
        // The literal paths are matched exactly (Copilot's fresh "/" and "/chat"
        // must not swallow every conversation below them); a prefix covers its
        // own path and anything built from it.
        return (
          sessionScopedPaths.includes(path) ||
          sessionScopedPrefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
        );
      },

      getConversationId() {
        const path = window.location.pathname.replace(/\/+$/, '');
        if (!this.isFreshChat()) return `${window.location.origin}${path}`;
        const base = `${window.location.origin}${path}`;
        const nonce = sessionScopedRoot ? sessionNonce(name) : '';
        return nonce ? `${base}#session=${nonce}` : base;
      },

      isStreaming() {
        if (!stopButtonSelector) return false;
        for (const btn of document.querySelectorAll(stopButtonSelector)) {
          if (!isDisabled(btn) && isVisible(btn)) return true;
        }
        return false;
      },

      // The newest model response as a cheap growth signal: how many turns there
      // are, the last one's stable key and the length of its text. The goal loop
      // samples this on every tick to tell a reply that is still being written
      // from one that has stopped changing. Null when the page shows no reply.
      newestResponseSample() {
        const responses = this.getModelResponses();
        if (!responses.length) return null;
        const last = responses[responses.length - 1];
        const key = this.responseKey(last) ?? responses.length - 1;
        return { count: responses.length, key, length: String(last?.textContent || '').length };
      },

      // The live composer's text: a non-empty draft means the user is typing or
      // a result is stalled there, so nothing may be pasted over it. '' when
      // the page has no composer.
      draftText() {
        return editorText(findEditor(editorSelector));
      },

      // Whether the composer can take a message right now, read the same way
      // insertAndSend's loop reads it: an enabled, visible send control that is
      // not currently acting as stop. `false` means a stream or a disabled
      // control holds the composer; `null` means there is no editor, or no
      // discoverable control, so the answer is unknown and must never be read
      // as busy.
      composerReady() {
        const editor = findEditor(editorSelector);
        if (!editor) return null;
        const buttons = sendButtons(sendButtonSelector, editor, composerScopeSelector);
        if (!buttons.length) return null;
        return buttons.some(
          (button) =>
            !(stopButtonSelector && button.matches?.(stopButtonSelector)) &&
            !isDisabled(button, sendDisabledSelector) &&
            isVisible(button),
        );
      },

      // Never a union: if any tagged turn exists, only tagged turns are
      // responses. That keeps the signed-in path unchanged and stops the
      // fallback from picking up artifact panels or stray code.
      getModelResponses() {
        const tagged = outermostElements(document.querySelectorAll(responseSelector));
        if (tagged.length || !fallbackResponseSelector) return tagged;
        return fallbackResponses(fallbackResponseSelector);
      },

      // A stable per-message key that does not depend on the response's position
      // in the conversation. A virtualized message list unmounts old turns, so
      // array indices shift as the chat grows; hashing those would change an
      // already-executed call's signature and run it a second time. Providers
      // whose turns carry a stable id return it here; the rest fall back to the
      // response index in content.js.
      responseKey(responseEl) {
        const own = responseEl?.getAttribute?.(responseKeyAttribute);
        if (own) return String(own);
        // Some builds put the id on the rendered markdown inside the turn
        // rather than on the turn element itself.
        const nested = responseEl?.querySelector?.(`[${responseKeyAttribute}]`)
          ?.getAttribute?.(responseKeyAttribute);
        return nested ? String(nested) : null;
      },

      // All executable candidates in one response, in document order. One node
      // may contribute several calls: a response that batches its calls in one
      // block yields one candidate per call, all sharing that node. The same
      // call is still reported once — a node already covered by an accepted
      // node (or covering one) is skipped as a whole, and one rendered block
      // that a build splits into sibling copies collapses to a single candidate.
      // "Done" bookkeeping belongs to content.js.
      findShellCalls(responseEl) {
        if (!responseEl) return [];
        const candidates = [];

        const add = (node, call) => {
          if (protocol.isPlaceholder(call)) return;
          // A node overlaps itself, so the check is between different nodes only:
          // every call of a multi-call block keeps that same node.
          const overlaps = candidates.some(
            (existing) => existing.node !== node && (existing.node.contains(node) || node.contains(existing.node)),
          );
          if (overlaps) return;
          candidates.push({
            node,
            kind: call.kind,
            id: call.id,
            cmd: call.cmd,
            cwd: call.cwd,
            timeout: call.timeout,
            action: call.action,
            raw: call.raw,
          });
        };

        for (const node of responseEl.querySelectorAll(codeSelector)) {
          for (const call of protocol.blockCalls(node.textContent)) add(node, call);
        }

        for (const node of callElements(responseEl)) {
          for (const call of protocol.blockCalls(node.textContent)) add(node, call);
        }

        return dedupeCalls(candidates);
      },

      // Writing the draft is asynchronous only because the composer is read back
      // to confirm the text landed — and landed once — before the send controls
      // are touched. Resolves true on success, or an error string: the caller
      // surfaces it instead of sending a result the model would receive twice.
      async insertDraft(text) {
        const editor = findEditor(editorSelector);
        if (!editor) return 'Editor not found';
        if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
          editor.focus();
          setNativeValue(editor, text);
          return true;
        }
        const written = await insertIntoEditable(editor, text);
        return written ? true : 'Draft was written more than once to the composer';
      },

      // Honest send path: resolves `{ ok, error }` only once the composer has
      // actually accepted the text (a real submit clears it, or the provider
      // starts generating). A click alone is not proof — ChatGPT's composer is a
      // React form whose submit handler ignores synthetic/pointer events in some
      // builds, which left the result sitting in the box while the panel claimed
      // success. A failure that is retryable lets content.js confirm the send
      // from the transcript instead of silently dropping the result.
      async insertAndSend(text) {
        // Checked before the composer is touched: while a reply is generating
        // the composer's primary control is the stop button, so focusing,
        // clearing or pasting here would write into a box that is busy and
        // could reach that control. Nothing is written; the caller retries
        // once the stream ends. The DOM-less harness throws here and counts
        // as idle.
        let busyBeforeWrite = false;
        try {
          busyBeforeWrite = this.isStreaming();
        } catch {
          busyBeforeWrite = false;
        }
        if (busyBeforeWrite) return { ok: false, error: 'LLM is still generating', retryable: true, busy: true };
        const draft = await this.insertDraft(text);
        if (draft !== true) {
          return { ok: false, error: typeof draft === 'string' ? draft : 'Editor not found' };
        }
        const editor = findEditor(editorSelector);
        await settle();
        // Whether generation was already running when the first control was
        // touched: only a false → true transition proves this draft was
        // accepted. Probed defensively because the adapter is unit-tested
        // without a document.
        let wasStreaming = false;
        try {
          wasStreaming = this.isStreaming();
        } catch (error) {
          // Only the DOM-less unit-test harness throws here; a browser page answering wrongly means
          // the stop-button selector matches something that is not an element.
          log.error('adapter', `isStreaming threw for ${name}; the send treats the composer as idle`, error);
          wasStreaming = false;
        }
        // Polled at SEND_POLL_MS for as long as a send takes, so a throw inside it is logged once by
        // the probe above rather than every pass; here the answer is simply "not streaming".
        const isStreaming = () => {
          try {
            return this.isStreaming();
          } catch {
            return false;
          }
        };
        const confirmMs = sendConfirmMs(text);
        // Each control is activated once. Re-clicking a submit that is already
        // working would double-send, so a candidate is tried once and the
        // remaining ones (visible duplicates, Enter) get their turn in a later
        // pass, one control at a time.
        const tried = new Set();
        let enterTried = false;
        // Whether any control was actually activated. A composer whose send
        // button is still disabled (DeepSeek enables it only after React ingests
        // the draft) must keep polling instead of being declared failed.
        let activated = false;
        // Enter is the composer's own submit gesture. It is spent at most once,
        // and only on a composer that is ready to submit: pressing it while
        // every send control is still disabled (Quill ingesting a large paste)
        // burns the only attempt on a box that cannot submit, and by the time
        // the button enables it is already marked tried. With no discoverable
        // control at all there is nothing to wait for — that is exactly the
        // build Enter exists for — so it is pressed.
        const enterReady = () => {
          if (!editor || typeof window.KeyboardEvent !== 'function') return false;
          const buttons = sendButtons(sendButtonSelector, editor, composerScopeSelector);
          if (!buttons.length) return true;
          return buttons.some(
            (button) =>
              !(stopButtonSelector && button.matches(stopButtonSelector)) &&
              !isDisabled(button, sendDisabledSelector) &&
              isVisible(button),
          );
        };
        // One channel per activation, chosen before anything is dispatched. A
        // requestSubmit that throws synchronously dispatched nothing, so that
        // one control still gets its click.
        const activateSendControl = (button) => {
          const viaForm = submitViaFormSelector ? submitThroughForm(button, submitViaFormSelector) : null;
          if (!viaForm) {
            clickElement(button);
            return;
          }
          try {
            viaForm();
          } catch (error) {
            log.error('adapter', `requestSubmit on the ${name} send control threw; falling back to a click`, error);
            clickElement(button);
          }
        };
        const deadline = Date.now() + Math.max(SEND_DEADLINE_MS, confirmMs * 2 + 500);
        while (Date.now() < deadline) {
          // Every candidate is considered, not just the first: providers keep
          // hidden duplicate composers (mobile/desktop) whose send button is
          // the first DOM match but is never the one the user sees. One control
          // per pass, so its confirmation lands before the next is touched and
          // a duplicate composer can never be sent twice.
          let buttonTried = false;
          for (const button of sendButtons(sendButtonSelector, editor, composerScopeSelector)) {
            // Some composers reuse one slot for send and stop; never click it
            // while it is acting as stop, or the reply would be interrupted.
            if (stopButtonSelector && button.matches(stopButtonSelector)) continue;
            if (isDisabled(button, sendDisabledSelector) || !isVisible(button)) continue;
            if (tried.has(button)) continue;
            tried.add(button);
            buttonTried = true;
            activated = true;
            activateSendControl(button);
            if (await waitForSubmit(editorSelector, confirmMs, wasStreaming, isStreaming)) {
              return { ok: true, error: null };
            }
            break;
          }
          if (buttonTried) continue;
          // Enter has its turn only once no send control is left to click, and
          // only if one of them is enabled to do the same job.
          if (!enterTried && enterReady()) {
            enterTried = true;
            pressEnter(editor);
            if (typeof window.KeyboardEvent === 'function') {
              if (await waitForSubmit(editorSelector, confirmMs, wasStreaming, isStreaming)) {
                return { ok: true, error: null };
              }
            }
          }
          // Every control was activated (or Enter was) and the draft is still
          // there: waiting out the deadline cannot change that, so report now.
          // A control that was never reachable keeps the loop polling.
          if (activated || enterTried) break;
          await new Promise((resolve) => setTimeout(resolve, SEND_POLL_MS));
        }
        // The facts are built at the end, not carried through the loop, so they
        // describe the page as it is when the failure is reported. Every access
        // inside sendFacts is guarded: a probe that threw here would hide the
        // very error it explains.
        const facts = () => sendFacts({
          activated,
          enterTried,
          wasStreaming,
          editor,
          editorSelector,
          sendButtonSelector,
          sendDisabledSelector,
          scopeSelector: composerScopeSelector,
        });
        // Nothing cleared the composer: report it honestly instead of leaving
        // the draft silently unsent. A control that was never activated is a
        // provider problem that no retry can fix, and saying which one it was
        // tells the reader what to check; only an activated control leaves the
        // draft where the transcript can confirm it.
        const live = findEditor(editorSelector);
        if (!live) return { ok: false, error: 'Editor not found', facts: facts() };
        if (!activated && !enterTried) {
          return { ok: false, error: 'Send control is disabled or missing', facts: facts() };
        }
        if (!activated) return { ok: false, error: 'Composer ignored Enter', facts: facts() };
        return { ok: false, error: 'Composer did not submit', retryable: true, facts: facts() };
      },

      // Whether the page already shows `text` as a user turn. It matters on a
      // host that gives a fresh chat its own URL only once the first message is
      // sent, because the conversation id changes exactly when the confirmation
      // is needed; an answer beats "unknown" there, and no send is duplicated.
      // The message is compared by its normalized tail, so the extras a turn
      // renders (a timestamp, controls) never have to match.
      // `false` is "not there", `null` is "this provider cannot tell": the
      // caller must never read unknown as absent and send a result twice.
      hasUserTurn(text) {
        if (!userTurnSelector) return null;
        // Both sides lose their tags: a renderer that turns <shell_call …> into
        // an element deletes the markup from the shown turn, and a comparison
        // that kept it would call every landed message absent.
        const needle = normalizedText(stripShellTags(text)).slice(-HAS_USER_TURN_TAIL_CHARS);
        if (!needle) return null;
        for (const turn of outermostElements(document.querySelectorAll(userTurnSelector))) {
          if (!turn.matches?.(userTurnSelector)) continue;
          const shown = normalizedText(stripShellTags(transcriptTurnText(turn, userTurnTextSelector)));
          if (shown.includes(needle)) return true;
        }
        return false;
      },

      // Whether this conversation already carries its core prompt, read from the
      // transcript rather than from the persisted URL map so it survives a
      // reload on a path the map never recorded. A core prompt always carries a
      // <shell_call>; a delivered result never does, so the marker separates the
      // two. `null` means the provider declares no user turns and cannot tell.
      hasCorePrompt() {
        if (!userTurnSelector) return null;
        for (const turn of outermostElements(document.querySelectorAll(userTurnSelector))) {
          if (!turn.matches?.(userTurnSelector)) continue;
          if (CORE_PROMPT_MARKER.test(transcriptTurnText(turn, userTurnTextSelector))) return true;
        }
        return false;
      },
    };
  }

  window.ShellBridgeAdapterBase = { create: createAdapter };
})();
