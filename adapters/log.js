// Error logging shared by every ShellBridge context: content scripts (whose lines land in the page's
// console), the background service worker and the popup. Only failures are logged — this is the
// debugging channel for bug reports, not a trace, so a healthy session writes nothing.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.ShellBridgeLog = api;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // A failure that persists (a daemon that stays down, a composer that keeps refusing) must not flood
  // the console someone opened for another bug: one line per distinct failure per window.
  const REPEAT_WINDOW_MS = 10_000;
  const MAX_TRACKED = 200;

  let enabled = true;
  // `${scope}\0${message}\0${detail}` -> when it was last written.
  const lastSeen = new Map();

  // What makes two failures "the same" for the repeat window. An Error contributes its message, an
  // object its JSON; anything unreadable falls back to a placeholder so logging never throws.
  function detailKey(detail) {
    if (detail == null) return '';
    if (typeof detail === 'string') return detail.slice(0, 200);
    if (typeof detail === 'object') {
      if (typeof detail.message === 'string') return `${detail.name || 'Error'}: ${detail.message}`.slice(0, 200);
      try {
        return JSON.stringify(detail).slice(0, 200);
      } catch {
        // A circular detail still has to be loggable.
        return '[object]';
      }
    }
    return String(detail);
  }

  function prune(now) {
    for (const [key, at] of lastSeen) {
      if (now - at >= REPEAT_WINDOW_MS) lastSeen.delete(key);
    }
    if (lastSeen.size <= MAX_TRACKED) return;
    // More distinct failures than the cap can happen under a mutation storm; the oldest go.
    let drop = lastSeen.size - MAX_TRACKED;
    for (const key of lastSeen.keys()) {
      lastSeen.delete(key);
      if (--drop === 0) break;
    }
  }

  function write(level, scope, message, detail) {
    if (!enabled) return;
    const target = typeof console !== 'undefined' ? console : null;
    if (!target || typeof target[level] !== 'function') return;
    const now = Date.now();
    const key = `${level}\u0000${scope}\u0000${message}\u0000${detailKey(detail)}`;
    const seenAt = lastSeen.get(key);
    if (seenAt !== undefined && now - seenAt < REPEAT_WINDOW_MS) return;
    lastSeen.set(key, now);
    if (lastSeen.size > MAX_TRACKED) prune(now);
    const prefix = `[ShellBridge:${scope}]`;
    if (detail === undefined) target[level](prefix, message);
    else target[level](prefix, message, detail);
  }

  // Records one failure under `scope` — content, exec, delivery, goal, prompt, storage, health,
  // native, background, popup, or adapter:<provider>. `detail` is the Error or the extra data
  // devtools should show next to the line; an object is passed through so a stack stays clickable.
  function error(scope, message, detail) {
    write('error', scope, message, detail);
  }

  // A state the extension expects and handles, which the reader should know about but which is not
  // a failure: an orphaned page after the extension was reloaded, for instance.
  function warn(scope, message, detail) {
    write('warn', scope, message, detail);
  }

  // The test suites exercise failure paths on purpose; their output must stay test output, so they
  // switch the channel off.
  function setEnabled(next) {
    enabled = Boolean(next);
  }

  return { error, warn, setEnabled };
});
