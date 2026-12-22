// Claude (claude.ai) adapter. License-gated provider: the daemon refuses
// commands with 402 license_required until a license is activated.
//
// The selectors below were taken from the live signed-in DOM. claude.ai renders
// through its own design system, which stamps data-cds / data-cds-part /
// data-testid attributes on the structural nodes; those names survive a rebuild
// far better than the hashed classes sitting next to them:
//
// - the composer is a tiptap ProseMirror editor
//   <div role="textbox" contenteditable="true" data-testid="chat-input"
//        data-composer-editor="marlin" data-text-editor="contenteditable"
//        class="tiptap ProseMirror" aria-label="Write your prompt to Claude">
//   inside <div data-cds-part="composer-card">. It also carries id="box", which
//   is far too generic to select on;
// - the send control is <button type="submit" data-testid="chat-input-send"
//   aria-label="Send message" disabled> inside
//   <div data-cds-part="send-slot" inert>, and its glyph is a
//   <span data-cds="Icon"> rather than an <svg>, so base.js's primary-action
//   icon search never sees it. The slot and the test id are language
//   independent, and type="submit" is the structural arm base.js adds inside
//   the composer scope;
// - an assistant turn is <div data-cds="AssistantMessage"
//   data-testid="assistant-message" data-turn-key="<uuid>-hub-reply"
//   data-is-streaming="false">, so the turn carries a stable identity of its
//   own and the provider's native streaming flag;
// - a user turn is <div data-cds="UserMessage">, whose message sits in
//   <div data-testid="user-message">.
//
// The transcript is virtualized (data-rs-index, data-rocksteady-sizer), so an
// array position stops meaning the same turn once old rows unmount. That is
// why the signature keys on data-turn-key instead. The provider keeps the
// conversation on its side, so nothing is ever replayed.
//
// A fresh chat starts at /new and gets /chat/<uuid> once the first message is
// sent, so the path is the real conversation id for every chat that has one.
// That fresh-path window is deliberately not scoped per tab. It only becomes a
// problem if the URL moved after the first reply rather than on the send: the
// delivery would then be recorded under /new and re-offered under /chat/<uuid>.
// Confirm that timing on the live app; if it is the later one, follow Copilot
// (sessionScopedRoot with sessionScopedPaths ['', '/new']).
window.ShellBridgeAdapter = window.ShellBridgeAdapterBase.create({
  name: 'claude',
  // The three entries describe the same node in the captured DOM; the list is
  // redundancy for a build that drops one attribute, not a union. The streaming
  // entry also requires data-turn-key so a wrapper that ever carried the flag
  // could never win the outermost dedupe and swallow every turn into one
  // response. article[data-perf-row] is deliberately left out: it is React
  // profiling instrumentation, and as the ancestor it would become the response
  // root and drag the copy/read-aloud/retry toolbar into every response's text.
  responseSelector: [
    '[data-testid="assistant-message"]',
    'div[data-cds="AssistantMessage"]',
    '[data-is-streaming][data-turn-key]',
  ].join(', '),
  // A virtualized turn list unmounts old rows, so signatures must not key on an
  // array index: data-turn-key is the per-turn id the server already assigns.
  responseKeyAttribute: 'data-turn-key',
  // The live composer first; #box is the same node's id but cannot be depended
  // on. The rest are the editor identities this build renders (tiptap and
  // ProseMirror), so a build that drops the test id still finds the editor, and
  // the role/aria arm is the last resort.
  editorSelector: [
    'div[data-testid="chat-input"][contenteditable="true"]',
    'div[data-composer-editor][contenteditable="true"]',
    'div.tiptap.ProseMirror[contenteditable="true"]',
    'div.ProseMirror[contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
  ].join(', '),
  // The send slot is a structural container, so it works in every locale; the
  // test id names the same control; type="submit" is the language-independent
  // arm for a build that renames both. The English label comes last because it
  // is localized ("Envoyer", "Enviar"). While a reply streams the slot holds the
  // stop control instead, which base.js skips through stopButtonSelector.
  sendButtonSelector: [
    '[data-cds-part="send-slot"] button',
    'button[data-testid="chat-input-send"]',
    'button[type="submit"]',
    'button[aria-label="Send message" i]',
  ].join(', '),
  // data-is-streaming is the provider's own flag on the assistant turn, so it
  // needs no label at all and no localized text; a completed turn carries
  // "false", so history never reads as streaming. The labeled arms cover a build
  // that renders a separate stop control in the slot.
  stopButtonSelector: [
    '[data-is-streaming="true"]',
    '[data-cds-part="send-slot"] button[aria-label*="Stop" i]',
    'button[data-testid="stop-button"]',
    'button[aria-label="Stop response" i]',
    'button[aria-label="Stop" i]',
  ].join(', '),
  // composerScope walks up from the editor, and composer-card owns both the
  // editor and the actions slot, so the structural type="submit" search stays
  // inside the composer instead of reaching a sidebar or dialog form.
  composerScopeSelector: [
    '[data-cds-part="composer-card"]',
    '[data-cds="ChatComposerActions"]',
    'form',
  ].join(', '),
  // The backend keeps the conversation, so history is never replayed and
  // buildPrompt stays an identity — declaring replayTurnSelector here would feed
  // every earlier turn back to the model. These two keys only let content.js
  // answer "did this result become a user turn?" after a send it could not
  // observe, which is what the retry path needs. The two entries nest, so the
  // outer data-cds container is the turn and its inner test id supplies the
  // text; a build that drops either attribute still reads correctly.
  userTurnSelector: '[data-cds="UserMessage"], [data-testid="user-message"]',
  userTurnTextSelector: '[data-testid="user-message"]',
});
