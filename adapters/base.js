// Shared adapter implementation for every supported web chat provider.
// Each provider file describes its DOM with selectors and content.js drives the
// resulting adapter object through one common interface.
(() => {
  const protocol = window.ShellBridgeProtocol;
  if (!protocol) {
    throw new Error('ShellBridge protocol.js must load before base.js');
  }

  const DEFAULT_CODE_SELECTOR = 'pre code, code-block code, code-block pre, pre';
  const SEND_DEADLINE_MS = 4000;
  const SEND_POLL_MS = 100;
  // How long one activated control may take to empty the composer before the
  // next control (or Enter) is tried. Re-rendering a composer after a send is
  // not instant; 500 ms was too short for real builds.
  const COMPOSER_CONSUME_MS = 1500;
  // A replayed conversation puts tens of kilobytes in the composer, and a
  // framework needs proportionally longer to ingest the paste and submit it.
  // The confirmation window therefore grows with the payload past a threshold
  // that a plain <shell_result> never reaches.
  const SEND_CONFIRM_CHARS_PER_MS = 8;
  const SEND_CONFIRM_THRESHOLD_CHARS = 4000;
  const SEND_CONFIRM_MAX_MS = 8000;
  // The last characters of the message an already-rendered user turn is matched
  // on: the part fitReplayHistory never clips.
  const HAS_USER_TURN_TAIL_CHARS = 200;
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
  // long replay gets up to the cap, because the composer has to ingest the
  // whole paste before it can submit it.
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
    } catch {
      return '';
    }
  }

  // One transcript turn's text. A provider declares the node that holds the
  // message when the turn element wraps more than the text (controls, labels,
  // an attachment strip), because reading the turn itself would replay them.
  function transcriptTurnText(turn, textSelector) {
    const node = textSelector ? turn.querySelector?.(textSelector) : null;
    return String((node || turn).textContent || '').trim();
  }

  // The conversation so far, in document order, as the model should read it.
  // A turn the extension sent carries the replay fence of the request that
  // produced it; it is unwrapped back to the message it actually held, because
  // keeping the fence would nest every earlier replay inside the next one and
  // grow the transcript quadratically instead of linearly.
  function transcriptTurns({ turnSelector, userTurnSelector, userTextSelector, assistantTextSelector }) {
    if (!turnSelector) return [];
    const turns = [];
    for (const turn of outermostElements(document.querySelectorAll(turnSelector))) {
      const isUser = Boolean(userTurnSelector && turn.matches?.(userTurnSelector));
      const text = transcriptTurnText(turn, isUser ? userTextSelector : assistantTextSelector);
      if (!text) continue;
      turns.push({ role: isUser ? 'user' : 'assistant', text: isUser ? protocol.replayMessage(text) : text });
    }
    return turns;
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
  // A replayed conversation can be tens of kilobytes, and Quill renders a paste
  // of that size slower than a one-line result. The settle window therefore
  // grows with the payload, capped so a composer that ignores the write is still
  // reported within a few seconds instead of stalling the loop.
  const INSERT_SETTLE_CHARS_PER_MS = 20;
  const INSERT_SETTLE_MAX_MS = 4000;

  function insertSettleMs(payload) {
    const scaled = INSERT_SETTLE_MS + Math.floor(String(payload || '').length / INSERT_SETTLE_CHARS_PER_MS);
    return Math.min(scaled, INSERT_SETTLE_MAX_MS);
  }
  // A draft that has landed must still read as one copy this long afterwards,
  // so a framework that replays its model over the DOM cannot double it once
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
  // not just be observed once — and one bad reading is final, because a replay
  // that has happened does not undo itself.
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

  // A build that renders one write twice — a model replay over the DOM, or a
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

  // A node qualifies only when its whole trimmed text is exactly one call, so a
  // response that merely quotes a call inside prose is never executed. A code
  // block may also carry its language label ("XML", "bash") as a leading line.
  function standaloneCall(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    const call = protocol.parseShellCall(trimmed);
    if (!call) return null;
    if (trimmed === call.raw.trim()) return call;

    const raw = call.raw.trim();
    if (!trimmed.endsWith(raw)) return null;
    const prefix = trimmed.slice(0, trimmed.length - raw.length).trim();
    return /^[a-z0-9+#._-]{1,20}$/i.test(prefix) ? call : null;
  }

  // Elements under `root` whose text is one call, in document order. Rendering
  // engines disagree on how fenced blocks are structured and may split a call
  // across highlighted spans, so the fallback cannot rely on a fixed node shape:
  // any element whose whole text is one call qualifies, and `findShellCalls`
  // keeps only the outermost of overlapping matches.
  function callElements(root) {
    const nodes = [];
    for (const el of root.querySelectorAll('*')) {
      if (carriesShellTag(el.textContent)) nodes.push(el);
    }
    return nodes;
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
      // Providers whose backend keeps no conversation state (the signed-out
      // Gemini chat only forwards the newest message) receive the whole
      // transcript with every request. A provider opts in by declaring the
      // selectors of its tool call and reply text, and by the state in which
      // the backend forgets: a provider that remembers must not get its own
      // history replayed back as duplicates.
      replayTurnSelector,
      replayUserTurnSelector,
      replayUserTextSelector,
      replayAssistantTextSelector,
      replayWhenSelector,
      replayMaxChars,
      replayTurnMaxChars,
      sessionScopedRoot = false,
      // Paths (after trailing-slash trimming) whose URL carries no conversation
      // identity. The empty string is the root path "/". Copilot keeps every
      // fresh chat on "/chat" until it is created, so that path qualifies too.
      sessionScopedPaths = [''],
      composerScopeSelector = DEFAULT_COMPOSER_SCOPE_SELECTOR,
      // The attribute a provider stamps on a rendered turn to identify it. A
      // virtualized transcript unmounts old turns, so the array position is not
      // an identity; whichever attribute carries the provider's own id is
      // declared here. Builds disagree on its name (data-message-id,
      // data-turn-key), so it cannot stay hard-coded.
      responseKeyAttribute = 'data-message-id',
      // Turns that let a provider which keeps its own history still answer "is
      // this message on the page now?". Replay is a separate concern below: a
      // provider may declare these without replaying, and then only hasUserTurn
      // reads them, never getTranscript. `transcriptTurnSelector` selects every
      // turn, `userTurnSelector` filters the user ones, and
      // `userTurnTextSelector` is the node inside a user turn that holds the
      // message when the turn wraps more than the text.
      transcriptTurnSelector,
      userTurnSelector,
      userTurnTextSelector,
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

      getConversationId() {
        const path = window.location.pathname.replace(/\/+$/, '');
        if (!sessionScopedPaths.includes(path)) return `${window.location.origin}${path}`;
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

      // The conversation so far, for a provider whose backend only forwards the
      // newest message. Empty unless the provider opts in and the page is in the
      // state it declared: replaying to a session that keeps its own history
      // would feed every earlier turn back to the model a second time.
      getTranscript() {
        if (!replayTurnSelector) return [];
        if (replayWhenSelector && !document.querySelector(replayWhenSelector)) return [];
        return transcriptTurns({
          turnSelector: replayTurnSelector,
          userTurnSelector: replayUserTurnSelector,
          userTextSelector: config.replayUserTextSelector,
          assistantTextSelector: config.replayAssistantTextSelector,
        });
      },

      // The message to put in the composer: the transcript followed by `text`,
      // or `text` itself for a provider that keeps its own conversation state.
      buildPrompt(text) {
        if (!replayTurnSelector) return String(text || '');
        return protocol.buildReplayPrompt(this.getTranscript(), text, {
          maxChars: replayMaxChars,
          turnMaxChars: replayTurnMaxChars,
        });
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

      // All executable candidates in one response, in document order. The same
      // call is reported once: a node already covered by an accepted node (or
      // covering one) is skipped, and one rendered block that a build splits
      // into sibling copies collapses to a single candidate. "Done" bookkeeping
      // belongs to content.js.
      findShellCalls(responseEl) {
        if (!responseEl) return [];
        const candidates = [];

        const add = (node, call) => {
          if (protocol.isPlaceholder(call)) return;
          const overlaps = candidates.some(
            (existing) => existing.node.contains(node) || node.contains(existing.node),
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
          const call = standaloneCall(node.textContent);
          if (call) add(node, call);
        }

        for (const node of callElements(responseEl)) {
          const call = standaloneCall(node.textContent);
          if (call) add(node, call);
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
        } catch {
          wasStreaming = false;
        }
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
            clickElement(button);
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
        // Nothing cleared the composer: report it honestly instead of leaving
        // the draft silently unsent. The draft is still there and sending it
        // again cannot duplicate it, so the caller may retry this one; a
        // missing control is a provider problem that a retry cannot fix.
        const live = findEditor(editorSelector);
        if (live && editorText(live).trim()) {
          return { ok: false, error: 'Composer did not submit', retryable: true };
        }
        return { ok: false, error: 'Send button not found' };
      },

      // Whether the page already shows `text` as a user turn. Providers whose
      // backend keeps no conversation state replay the whole transcript in
      // front of every message, so the rendered user turn holds the message the
      // replay wrapped — compared the way every other transcript read compares
      // it, through replayMessage, so a landed message cannot look absent.
      // The tail is what fitReplayHistory never clips.
      // A provider that keeps its own history can still answer: it declares the
      // transcript and user turns directly, and then reading them says nothing
      // about replaying (getTranscript and buildPrompt read only the replay*
      // keys). That matters on a host which gives a fresh chat its own URL only
      // once the first message is sent, because the conversation id changes
      // exactly when the confirmation is needed and "unknown" then costs the
      // result.
      // `false` is "not there", `null` is "this provider cannot tell": the
      // caller must never read unknown as absent and send a result twice.
      hasUserTurn(text) {
        const turnSelector = transcriptTurnSelector || userTurnSelector || replayTurnSelector;
        const userSelector = userTurnSelector || replayUserTurnSelector;
        if (!turnSelector || !userSelector) return null;
        const textSelector = userTurnTextSelector || replayUserTextSelector;
        const whole = normalizedText(protocol.replayMessage(String(text || '')));
        if (!whole) return null;
        const needle = whole.slice(-HAS_USER_TURN_TAIL_CHARS);
        for (const turn of outermostElements(document.querySelectorAll(turnSelector))) {
          if (!turn.matches?.(userSelector)) continue;
          const shown = transcriptTurnText(turn, textSelector);
          if (normalizedText(shown).includes(needle)) return true;
        }
        return false;
      },
    };
  }

  window.ShellBridgeAdapterBase = { create: createAdapter };
})();
