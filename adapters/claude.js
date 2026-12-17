// Claude stub adapter. License-gated provider: the daemon refuses commands
// with 402 license_required until a license is activated.
// TODO(stub): verify these selectors against the live claude.ai DOM.
window.ShellBridgeAdapter = window.ShellBridgeAdapterBase.create({
  name: 'claude',
  responseSelector: '.font-claude-response, [data-is-streaming]',
  editorSelector: 'div.ProseMirror[contenteditable="true"]',
  sendButtonSelector: 'button[aria-label="Send message" i]',
  stopButtonSelector: 'button[aria-label="Stop response" i]',
});
