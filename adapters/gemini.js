// Gemini Web adapter. Gemini is the free provider: commands always run without a license.
window.ShellBridgeAdapter = window.ShellBridgeAdapterBase.create({
  name: 'gemini',
  responseSelector: 'model-response',
  editorSelector: '.ql-editor',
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
});
