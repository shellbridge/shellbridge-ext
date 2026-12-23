// Gemini Web adapter. Gemini is the free provider: commands always run without a license.
//
// ShellBridge drives the signed-in chat, where the model keeps its own
// conversation history. The signed-out page forwards only the newest message to
// the model, which loses the task as soon as a result comes back, so it is not
// supported: sign in to Gemini before sending the core prompt.
//
// A signed-in Gemini turn is <user-query> / <model-response>; the composer is
// the Quill editor of <rich-textarea>.
const GEMINI_EDITOR = [
  'rich-textarea .ql-editor[contenteditable="true"]',
  '.ql-editor[contenteditable="true"]',
  'div[contenteditable="true"][role="textbox"]',
].join(', ');

window.ShellBridgeAdapter = window.ShellBridgeAdapterBase.create({
  name: 'gemini',
  responseSelector: 'model-response',
  editorSelector: GEMINI_EDITOR,
  sendButtonSelector: 'button.send-button, button[aria-label*="Send" i], button[aria-label*="Envoyer" i]',
  stopButtonSelector: [
    'button.stop-button',
    '[data-test-id="stop-button"]',
    'button[aria-label="Stop" i]',
    'button[aria-label^="Stop " i]',
    'button[aria-label*="Stop generating" i]',
    'button[aria-label*="Stop response" i]',
    'button[aria-label*="Arrêter" i]',
  ].join(', '),
  // A user turn is <user-query>, whose message sits in <user-query-content>
  // (".query-text" on older builds). These let content.js confirm a delivery
  // from the page when a send could not be observed.
  userTurnSelector: 'user-query',
  userTurnTextSelector: 'user-query-content, .query-text',
  // A fresh signed-in chat lives at /app and moves to /app/<id> on the first
  // send, so the id segment appears after the page is loaded. "/app" is scoped
  // as a prefix, not as one path, so the whole window — before and after the id
  // — resolves to the same id in the tab. Scoping only "/app" would change the
  // id at that move, which orphans the goal and makes a delivered result read
  // as "Conversation changed".
  sessionScopedRoot: true,
  sessionScopedPaths: [''],
  sessionScopedPrefixes: ['/app'],
});
