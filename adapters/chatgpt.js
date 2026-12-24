// ChatGPT (chatgpt.com) adapter. License-gated provider: the daemon refuses
// commands with 402 license_required until a license is activated.
window.ShellBridgeAdapter = window.ShellBridgeAdapterBase.create({
  name: 'chatgpt',
  // Several chatgpt.com builds render assistant turns differently: the classic
  // app marks the turn div with data-message-author-role, the newer "codex-web"
  // build also carries data-turn, and its incremental renderer tags the text
  // itself with data-markdown-text-style. All three describe one assistant
  // message, so base.js keeps only the outermost match of this list.
  responseSelector: [
    '[data-message-author-role="assistant"]',
    '[data-turn="assistant"]',
    '[data-markdown-text-style="assistant-message"]',
  ].join(', '),
  // The logged-out renderer (Angular control-flow comments, localized labels,
  // data-code-language on <code>) tags no assistant turns. When no tagged turn
  // matches, base.js reads the code blocks that carry a <shell_call> instead.
  // `pre` rather than `code` because findShellCalls only scans descendants of
  // the response root; the language attribute is left out of the selector so a
  // call fenced without one is still found.
  fallbackResponseSelector: 'pre',
  // Anonymous chats never leave "/", so the URL cannot identify them.
  sessionScopedRoot: true,
  // Every build ships its own composer. The signed-in app uses a ProseMirror
  // contenteditable div with the stable #prompt-textarea id; the logged-out/
  // mobile "octane" shell uses a plain textarea; the "composer-rows" build
  // (data-composer-input) and the older "codex-web" build both wrap a
  // ProseMirror div in [data-composer-input]; the codex-web fallback is the bare
  // ProseMirror div. #prompt-textarea first keeps the richest editor preferred
  // when several are present.
  editorSelector: [
    '#prompt-textarea',
    'textarea#mobile-composer-prompt',
    'textarea[name="prompt"]',
    '[data-composer-input] [contenteditable="true"]',
    '[data-composer-input] [contenteditable="true"].ProseMirror',
    '[data-composer-input] textarea',
    'form div.ProseMirror[contenteditable="true"]',
    'div.ProseMirror[contenteditable="true"][aria-multiline="true"]',
  ].join(', '),
  // The send control is identified differently per build. Static selectors
  // cannot cover every build: the composer-rows build has no
  // data-composer-submit and no test id, and localizes its aria-label
  // ("Envoyer", "Enviar", "Senden"), so a French UI reported "Send button not
  // found". base.js therefore also searches inside the composer for
  // language-independent controls (type="submit", the primary-action arrow
  // icon); these English labels stay first because they are unambiguous when
  // present. The exact "Send" match deliberately avoids *="Send", which would
  // also catch unrelated "Send feedback" controls.
  sendButtonSelector: [
    'button[data-composer-submit]',
    'button[data-testid="send-button"]',
    'button[aria-label="Send prompt" i]',
    'button[aria-label="Send message" i]',
    'button[aria-label="Send" i]',
  ].join(', '),
  // In the octane shell one button is both send and stop: it swaps in a
  // [data-composer-stop-icon] while generating, which is the only way to tell
  // the two states apart on the button itself. codex-web reuses its submit
  // button with aria-label="Stop" while a turn is running. The composer-rows
  // build swaps the same type="submit" button, so the stop icon is also matched
  // there through the language-independent selectors.
  stopButtonSelector: [
    'button[data-testid="stop-button"]',
    'button[aria-label="Stop streaming" i]',
    'button[aria-label="Stop generating" i]',
    'button[aria-label="Stop" i]',
    'button[data-composer-submit]:has([data-composer-stop-icon]:not([hidden]))',
    'button[type="submit"]:has([data-composer-stop-icon]:not([hidden]))',
    // The composer-rows build swaps its submit icon by name; neither the
    // class nor the aria-label is language- or build-stable.
    'button[type="submit"]:has(svg.icon-stop)',
    'button[type="submit"]:has(use[href*="stop" i])',
    // The octane / codex-web-worker build (chatgpt.com/uc/<uuid>) renders one
    // shared send/stop control: type="submit" with a localized
    // aria-label while idle, and type="button" with a stop sprite while
    // generating. `data-composer-primary-action` is the attribute present in
    // both states, so the stop state is reachable through it and through no
    // send arm — the type="submit" arms can never match a type="button".
    'button[data-composer-primary-action]:has(use[href*="stop" i])',
    // The same primary-action control carries a localized label while it is
    // acting as stop ("Arrêter" in French). The pasted stop button draws its
    // square inline (<path>, no <use>), so the label and the square path are
    // the stop-state signals there. Neither can match the idle send button,
    // whose label is "Envoyer" and whose arrow path differs.
    'button[data-composer-primary-action][aria-label*="Arrêter" i]',
    'button[data-composer-primary-action][aria-label*="Stop" i]',
    'button[data-composer-primary-action][aria-label*="Detener" i]',
    'button[data-composer-primary-action][aria-label*="Parar" i]',
    'button[data-composer-primary-action][aria-label*="Anhalten" i]',
    'button[data-composer-primary-action]:has(svg path[d^="M4.5 5.75C4.5"])',
  ].join(', '),
  // The same build's submit handler ignores a synthetic click: it reads the
  // SubmitEvent's own `submitter` and expects `target` to be the form. The
  // primary-action control is therefore submitted through the form, which is
  // the gesture that produces exactly that event.
  submitViaFormSelector: 'button[data-composer-primary-action]',
  // A result the extension pasted becomes a user turn, which is what lets an
  // unconfirmed send be confirmed from the transcript instead of sent twice.
  // The octane build marks the bubble with data-user-message-bubble; the
  // classic app keeps data-message-author-role="user".
  userTurnSelector: '[data-message-author-role="user"], [data-user-message-bubble]',
});
