// Microsoft Copilot adapter. Two hosts serve the same chat, and the adapter
// matches both:
//
// - copilot.com              — the consumer shell (redirects to copilot.com/);
// - copilot.cloud.microsoft  — the M365 cloud shell.
//
// Both are license-gated providers: the daemon refuses commands with 402
// license_required until a license is activated. The selectors below were taken
// from the live authenticated DOM of both hosts:
//
// - copilot.com's composer is a Lexical editor
//   <span role="textbox" contenteditable="true" data-lexical-editor="true"
//         id="m365-chat-editor-target-element" aria-label="Message Copilot">
//   inside <div data-test-id="chat-input-wrapper">;
// - copilot.cloud.microsoft's composer is the same Lexical span (no id) inside
//   <div data-chat-input-root>, with its send/stop control in
//   <div data-composer-send-slot> — a localized (e.g. "Arrêter la génération"
//   / "Envoyer") type="button", never a type="submit";
// - an assistant turn on either host is <div data-testid="copilot-message-reply-div">
//   whose rendered markdown carries a stable data-message-id;
// - a user turn is [data-testid="chatQuestion"], which the response selector
//   deliberately excludes so a pasted result can never be re-executed.
window.ShellBridgeAdapter = window.ShellBridgeAdapterBase.create({
  name: 'copilot',
  // An assistant turn is the reply container; its rendered markdown carries the
  // stable data-message-id that base.js keys signatures on. Selecting the
  // container (rather than the id) keeps turns that predate the id working.
  responseSelector: '[data-testid="copilot-message-reply-div"]',
  editorSelector: [
    '#m365-chat-editor-target-element[contenteditable="true"]',
    '[data-test-id="chat-input-wrapper"] [data-lexical-editor="true"][contenteditable="true"]',
    '[data-chat-input-root] [data-lexical-editor="true"][contenteditable="true"]',
    '[contenteditable="true"][aria-label="Message Copilot"]',
  ].join(', '),
  // The send control ships no stable test id and its label is localized, so the
  // cloud shell's send slot is declared as a structural, language-independent
  // container. base.js still prefers these declared controls and skips any that
  // currently acts as stop. The labeled selectors cover the consumer shell.
  sendButtonSelector: [
    '[data-composer-send-slot] button',
    'button[data-testid="send-button"]',
    'button[aria-label="Send message" i]',
    'button[aria-label="Submit message" i]',
    'button[aria-label="Send" i]',
  ].join(', '),
  // While a turn streams the send slot holds the stop control instead, which is
  // the same place the idle send button occupies. Its label is localized
  // ("Stop generating", "Arrêter la génération").
  stopButtonSelector: [
    '[data-composer-send-slot] button[aria-label*="Arrêter" i]',
    'button[aria-label="Stop responding" i]',
    'button[aria-label="Stop generating" i]',
    'button[aria-label="Stop" i]',
    'button[aria-label*="Arrêter" i]',
    '[data-testid="stop-button"]',
  ].join(', '),
  composerScopeSelector: [
    '[data-test-id="chat-input-wrapper"]',
    '[data-chat-input-root]',
    '[data-chat-input-pill]',
    '[data-composer-footer-responsive]',
    '[data-composer-rows]',
    'form',
  ].join(', '),
  // Every fresh Copilot chat stays on a bare path until the server creates the
  // conversation, so the path cannot tell two new chats apart.
  sessionScopedRoot: true,
  sessionScopedPaths: ['', '/chat'],
});
