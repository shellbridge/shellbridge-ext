// Pure <shell_call> parsing helpers shared by the adapters and content script.
// DOM-free and UMD-style so node:test can require it directly.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.ShellBridgeProtocol = api;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const CALL_PATTERN = /<shell_call\b([^>]*)>([\s\S]*?)<\/shell_call>/gi;
  const CWD_PATTERN = /\bcwd\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
  const PLACEHOLDER_CMD = 'command here';

  // Returns the first complete call in `text`, or null. Tolerates attribute
  // order/case/quoting, extra attributes and multi-line bodies.
  function parseShellCall(text) {
    if (typeof text !== 'string') return null;
    CALL_PATTERN.lastIndex = 0;
    const match = CALL_PATTERN.exec(text);
    if (!match) return null;

    const attrMatch = CWD_PATTERN.exec(match[1] || '');
    const rawCwd = attrMatch
      ? (attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? '')
      : '';
    const cwd = rawCwd.trim() || '.';

    return {
      cwd,
      cmd: match[2].trim(),
      raw: match[0],
    };
  }

  // The bootstrap prompt itself contains `<shell_call cwd=".">command here</shell_call>`.
  // A model quoting the prompt must never cause `command here` to run.
  function isPlaceholder(call) {
    const cmd = typeof call === 'string' ? call : call && call.cmd;
    return typeof cmd === 'string' && cmd.trim() === PLACEHOLDER_CMD;
  }

  // FNV-1a (32-bit) hex over the joined parts.
  function signatureOf(conversationId, responseIndex, ordinal, cmd, cwd) {
    const input = [conversationId, responseIndex, ordinal, cmd, cwd].join('\u0000');
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  }

  // The first prompt tells the model which machine its commands run on, so it
  // stops guessing the OS, shell and working directory. Only fields the daemon
  // actually reported are rendered; a health payload with nothing usable, or no
  // payload at all (daemon unreachable), yields an empty string.
  function environmentBlock(health) {
    if (!health || typeof health !== 'object') return '';
    const text = (value) => (typeof value === 'string' ? value.trim() : '');
    const os = text(health.os);
    const arch = text(health.arch);
    const lines = [];
    if (os || arch) lines.push(`OS: ${[os, arch && `(${arch})`].filter(Boolean).join(' ')}`);
    const shell = text(health.shell);
    if (shell) lines.push(`Shell: ${shell}`);
    const workspace = text(health.workspace);
    if (workspace) lines.push(`Working directory: ${workspace}`);
    const user = text(health.user);
    if (user) lines.push(`User: ${user}`);
    if (!lines.length) return '';
    return ['<environment>', ...lines.map((line) => `- ${line}`), '</environment>'].join('\n');
  }

  // Appends the environment block to the given prompt. Without a reported
  // environment the prompt is returned unchanged, so a daemon outage never
  // blocks the first turn.
  function appendEnvironment(basePrompt, health) {
    const block = environmentBlock(health);
    if (!block) return basePrompt;
    return `${basePrompt}\n\n${block}`;
  }

  return { parseShellCall, isPlaceholder, signatureOf, environmentBlock, appendEnvironment };
});
