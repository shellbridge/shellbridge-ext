// Gemini Web adapter. Gemini is the free provider: commands always run without a license.
//
// The signed-out chat keeps no conversation on the server: every request
// carries only the message just submitted, so each result the extension pastes
// back arrives without the collapse of turns that pasted it again and again,
// and the model loses the task it was working on. The adapter therefore replays
// the whole conversation in front of every message (base.js reads the turns,
// protocol.js fences them); the signed-in chat already keeps its own history
// and must not receive copies of it.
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
  codeSelector: 'pre code, code-block code, code-block pre, pre',
  // Replay only while the page shows a "Sign in" entry point: the signed-in
  // app renders the same composer and turns but keeps the conversation itself.
  replayWhenSelector: 'a[aria-label="Sign in" i], a[href*="accounts.google.com/ServiceLogin"]',
  replayTurnSelector: 'user-query, model-response',
  replayUserTurnSelector: 'user-query',
  replayUserTextSelector: 'user-query-content, .query-text',
  replayAssistantTextSelector: 'message-content, .markdown',
});
