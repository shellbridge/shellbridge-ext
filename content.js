// ShellBridge content script. Wrapped in an IIFE so the file is safe to execute
// twice in the same isolated world: re-injection takes over from the prior instance.
(() => {
  // Firefox exposes callback-style chrome.* methods; browser.* returns promises in both engines.
  const api = globalThis.browser ?? globalThis.chrome;
  const protocol = window.ShellBridgeProtocol;
  const adapter = window.ShellBridgeAdapter;
  // Failures are logged to this page's console, prefixed [ShellBridge:content]. A page where the
  // logger itself failed to load still runs, just without the lines.
  const log = window.ShellBridgeLog ?? { error() {}, warn() {} };
  if (!protocol || !adapter) {
    // protocol.js / base.js / the provider file must load first.
    log.error('content', 'protocol.js, base.js or the provider adapter did not load; the content script is inert');
    return;
  }

  const HEALTH_INTERVAL_MS = 5000;
  const SCAN_DEBOUNCE_MS = 200;
  const RESPONSE_WINDOW = 3;
  const MAX_CONVERSATIONS = 20;
  const EXECUTED_KEY = 'executed';
  // Conversations whose core prompt was sent: the panel then offers Stop instead of Send Core Prompt.
  const PROMPTED_KEY = 'promptedConversations';
  const CORE_PROMPT_KEY = 'corePrompt';
  const USER_INSTRUCTIONS_KEY = 'userInstructions';
  // The local day (YYYY-MM-DD) the update check was last sent; see protocol.buildFirstPrompt.
  const UPDATE_CHECK_KEY = 'update_check';
  // The first-turn prompt; the popup can replace it, see resolveCorePrompt.
  let corePrompt = protocol.DEFAULT_CORE_PROMPT;
  // Added after the core prompt on the first turn, see composePrompt.
  let userInstructions = '';
  let lastUpdateCheck = '';

  // Take over from a live prior instance in this isolated world, then remove any
  // leftover host element (including a dead instance's notice) before mounting.
  try {
    window.__shellbridgeContent?.stop?.();
  } catch (error) {
    // The prior instance is unreachable; removing its host below is enough.
    log.error('content', 'A prior content-script instance failed to stop; taking over anyway', error);
  }
  document.getElementById('shellbridge-root')?.remove();

  const myHost = document.createElement('div');
  myHost.id = 'shellbridge-root';
  document.documentElement.appendChild(myHost);
  const shadow = myHost.attachShadow({ mode: 'closed' });

  shadow.innerHTML = `
    <style>
      :host { all: initial }
      .shellbridge-panel {
        position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
        width: fit-content; max-width: 320px; box-sizing: border-box;
        color: #e8eaed; background: #202124; border: 1px solid #5f6368;
        border-radius: 14px; padding: 10px; font: 13px Arial, sans-serif;
        box-shadow: 0 8px 28px rgba(0,0,0,.35);
      }
      .shellbridge-panel.hidden { display: none; }
      .shellbridge-notice {
        position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
        max-width: 280px; box-sizing: border-box;
        color: #fdd663; background: #202124; border: 1px solid #fbbc04;
        border-radius: 12px; padding: 10px 12px; font: 13px Arial, sans-serif;
        box-shadow: 0 8px 28px rgba(0,0,0,.35);
      }
      .shellbridge-notice.hidden { display: none; }
      .row { display:flex; align-items:center; gap:8px; }
      button { border:0; border-radius:8px; padding:7px 9px; cursor:pointer; }
      button[hidden] { display:none; }
      .insert { margin-left:auto; background:#3c4043; color:#e8eaed; }
      .stop { margin-left:auto; background:#a50e0e; color:#fff; }
      .status { margin-left:4px; color:#bdc1c6; }
      .status-dot { width:10px; height:10px; border-radius:50%; flex-shrink:0; background:#ea4335; }
      .status-dot.connected { background:#34a853; }
      .status-dot.disabled { background:#9aa0a6; }
      .card { display:none; margin-top:9px; padding:9px; background:#303134;
        border:1px solid #fbbc04; border-radius:9px; }
      .card.visible { display:block; }
      .reason { color:#fdd663; white-space:pre-wrap; max-height:70px; overflow:auto; }
      .cmd { margin:6px 0; white-space:pre-wrap; max-height:90px; overflow:auto;
        color:#fff; background:#202124; padding:6px; border-radius:6px; }
      .actions { display:flex; gap:8px; justify-content:flex-end; }
      .approve { background:#1e8e3e; color:#fff; }
      .deny { background:#a50e0e; color:#fff; }
      .whitelist { background:#795548; color:#fff; }
      .card.running { border-color:#8ab4f8; }
      .run-head { display:flex; align-items:center; gap:8px; }
      .spinner { width:12px; height:12px; flex-shrink:0; box-sizing:border-box;
        border:2px solid #5f6368; border-top-color:#8ab4f8; border-radius:50%;
        animation: spin .9s linear infinite; }
      @keyframes spin { to { transform: rotate(360deg); } }
      .elapsed { margin-left:auto; color:#bdc1c6; font-variant-numeric: tabular-nums; }
      .meta { color:#bdc1c6; font-size:12px; }
    </style>
    <div class="shellbridge-panel hidden" id="panel">
      <div class="row">
        <span class="status-dot" id="statusIndicator" title="ShellBridge OFF"></span>
        <span class="status" id="status">Idle</span>
        <button class="insert" id="insert">Send Core Prompt</button>
        <button class="stop" id="stop" hidden>Stop</button>
      </div>
      <div class="card" id="approval">
        <strong>Approval required</strong>
        <div class="reason" id="reasons"></div>
        <div class="cmd" id="cmd"></div>
        <div class="actions">
          <button class="deny" id="deny">Deny</button>
          <button class="whitelist" id="whitelist">Whitelist This Path</button>
          <button class="approve" id="approve">Approve &amp; Run</button>
        </div>
      </div>
      <div class="card running" id="running">
        <div class="run-head"><span class="spinner"></span><strong>Running</strong><span class="elapsed" id="elapsed"></span></div>
        <div class="cmd" id="runningCmd"></div>
        <div class="meta" id="runningMeta"></div>
      </div>
    </div>
    <div class="shellbridge-notice hidden" id="notice">
      ShellBridge was updated or disabled. Reload this page to reconnect.
    </div>
  `;

  const panel = shadow.getElementById('panel');
  const notice = shadow.getElementById('notice');
  const statusIndicator = shadow.getElementById('statusIndicator');
  const statusLabel = shadow.getElementById('status');
  const approvalCard = shadow.getElementById('approval');
  const reasonsLabel = shadow.getElementById('reasons');
  const cmdLabel = shadow.getElementById('cmd');
  const runningCard = shadow.getElementById('running');
  const runningCmdLabel = shadow.getElementById('runningCmd');
  const runningMeta = shadow.getElementById('runningMeta');
  const elapsedLabel = shadow.getElementById('elapsed');
  const insertButton = shadow.getElementById('insert');
  const stopButton = shadow.getElementById('stop');

  const state = { enabled: false };
  // How often the goal check looks at the session; the idle rule itself lives in protocol.goalReminderDue.
  const GOAL_TICK_MS = 2000;
  // How long the newest reply must hold still before a goal check may paste into the chat. A long
  // generation keeps repainting spinners and timers, so equality is never reached: growth decides.
  const LLM_SETTLE_MS = 6000;
  const RESPONSE_GROWTH_MIN_CHARS = 12;
  // How long a Stop keeps retrying a goal clear the daemon could not confirm (it may be restarting).
  const FORCED_CLEAR_MS = 60_000;
  let daemonConnected = false;
  let inFlight = false;
  let approvalResolve = null;
  let debounceTimer = null;
  let healthTimer = null;
  let goalTimer = null;
  let goalPending = false;
  // Any streaming, command, result or goal check resets this; a goal check waits for a full cooldown of quiet.
  let lastActivityAt = Date.now();
  let runningTicker = null;
  let runningSince = 0;
  let observer = null;
  let dead = false;
  // The in-page claim this instance owns, so it is only ever cleared by its owner.
  let currentClaim = null;
  // The whole-transcript goal-call scan, cached on the transcript shape and reset by every record.
  let goalScanCache = null;
  // A core prompt is being sent; both panel buttons stay disabled until it resolves.
  let sendingPrompt = false;
  // The newest reply's sample, fed to protocol.llmSettled on every tick.
  let responseSample = null;
  // The model's `<shell_goal action="set">` this instance applied, so a later clear can be placed after it.
  let goalOrigin = null;
  // Reminder backoff per conversation: { goalText, count }. In memory only, so a reload restarts the
  // 20 s cooldown — the safe direction.
  let reminderState = {};
  // Response keys already looked at for a <shell_call>, per conversation. Its first look records what
  // is already there, so a reload does not treat the transcript's history as new.
  let inspectedBlocks = {};
  // Conversations whose newest reply issued a <shell_call> while a goal was set, and the length
  // reminder is not yet sent. Cleared when the reminder goes out, or when the goal ends.
  let shellCallPending = {};
  // A Stop the daemon has not confirmed yet: the goal is read back rather than assumed cleared.
  let forcedClear = null;
  // Whether the daemon has a goal for the conversation at hand. Stop is enabled only while one is
  // set, and it is the goal — not the prompted map — that a clear removes.
  let goalActive = false;
  // A Stop clicked mid-batch: the rest of the snapshot is recorded 'aborted' and nothing is delivered.
  let abortBatch = false;
  // A Stop landed while a batch was running: its collected results are not pasted back.
  let stopped = false;
  // A core prompt was sent to a fresh chat path (/new, /app); once the route carries the real
  // conversation id, that id is marked prompted too, so the panel does not offer to send it again.
  let promptSentWatch = null;
  // Conversation ids whose core prompt was sent, persisted: { [conversationId]: { at } }.
  let prompted = {};

  // Several calls of one batch may share one block node, so the claim is a list
  // of signatures rather than one: claiming a call appends to it, and clearing
  // only takes back the signatures this instance claimed.
  function claimSignatures(node) {
    const value = node?.dataset?.shellbridgeClaim;
    return value ? String(value).split(' ') : [];
  }

  function claimCall(candidate) {
    const node = candidate.node;
    if (!node?.dataset) return;
    const signatures = currentClaim?.node === node ? currentClaim.signatures : claimSignatures(node);
    if (!signatures.includes(candidate.signature)) signatures.push(candidate.signature);
    node.dataset.shellbridgeClaim = signatures.join(' ');
    currentClaim = { node, signatures };
  }

  function clearClaim() {
    if (!currentClaim) return;
    const { node, signatures } = currentClaim;
    currentClaim = null;
    const remaining = claimSignatures(node).filter((signature) => !signatures.includes(signature));
    if (remaining.length) node.dataset.shellbridgeClaim = remaining.join(' ');
    else delete node.dataset.shellbridgeClaim;
  }

  // Persisted executed-set: conversationId -> { signature: { at, status } }.
  let executed = {};

  // Token identifying the current set of pending calls, for the stability gate.
  let lastCallToken = null;

  function contextAlive() {
    try {
      return Boolean(api?.runtime?.id);
    } catch {
      return false;
    }
  }

  function setStatus(value) {
    statusLabel.textContent = value;
  }

  function updateIndicator() {
    panel.classList.toggle('hidden', !state.enabled);
    statusIndicator.classList.toggle('connected', daemonConnected);
    statusIndicator.classList.toggle('disabled', !state.enabled);
    if (!state.enabled) statusIndicator.title = 'ShellBridge OFF';
    else statusIndicator.title = daemonConnected ? 'Daemon connected' : 'Daemon disconnected';
    renderPanelButton();
  }

  // Whether this conversation already has its core prompt, so the panel offers Stop instead.
  function promptSentHere() {
    return Boolean(prompted[adapter.getConversationId()]);
  }

  // The panel shows one button at a time: Send Core Prompt until the core prompt is sent, then Stop,
  // which stays for the whole conversation and is enabled only while a goal is set. A Stop the daemon
  // has not confirmed yet keeps saying so, so the user is never told it worked.
  function renderPanelButton() {
    const button = protocol.panelButtonState({
      prompted: promptSentHere(),
      goalActive,
      sendingPrompt,
      forcedClear: Boolean(forcedClear),
    });
    const showsStop = button.show === 'stop';
    insertButton.hidden = showsStop;
    stopButton.hidden = !showsStop;
    // Only the visible button carries state; the hidden one is reset so a disabled flag can never
    // linger onto it and leave the panel's only button dead.
    insertButton.disabled = showsStop ? false : button.disabled;
    stopButton.disabled = showsStop ? button.disabled : false;
    const target = showsStop ? stopButton : insertButton;
    target.textContent = button.label;
    // A disabled Stop says why it cannot be pressed instead of only looking dead.
    if (button.title) stopButton.title = button.title;
    else stopButton.removeAttribute('title');
  }

  function showNotice() {
    panel.classList.add('hidden');
    notice.classList.remove('hidden');
  }

  function releaseWork() {
    clearTimeout(debounceTimer);
    clearInterval(healthTimer);
    clearInterval(goalTimer);
    clearInterval(runningTicker);
    clearTimeout(deliveryTimer);
    debounceTimer = null;
    healthTimer = null;
    goalTimer = null;
    runningTicker = null;
    deliveryTimer = null;
    // A dead instance cannot confirm a delivery; its placeholder entries stay
    // recorded as 'pending_delivery', which never re-offers the call.
    pendingDeliveries.length = 0;
    // A released instance owns no run state; the persisted `prompted` map is what survives it, and
    // `goalActive` is left alone until the next instance re-reads the goal.
    forcedClear = null;
    abortBatch = false;
    stopped = false;
    responseSample = null;
    goalOrigin = null;
    promptSentWatch = null;
    observer?.disconnect();
    observer = null;
    // Chrome strips `storage` (and parts of `runtime`) from an orphaned content script, which is the
    // very state markDead() releases from: a missing event is the expected shape there, not a failure,
    // and the dead extension cannot see these listeners anyway.
    try {
      api.storage?.onChanged?.removeListener(onStorageChanged);
      api.runtime?.onMessage?.removeListener(onRuntimeMessage);
    } catch (error) {
      log.error('content', 'Removing listeners during release failed', error);
    }
    if (approvalResolve) {
      approvalResolve('deny');
      approvalResolve = null;
    }
  }

  // Chrome drops runtime.id in an orphaned content script; the notice is the
  // honest final state when re-injection cannot happen.
  function markDead() {
    if (dead) return;
    log.warn('content', 'The extension context is gone (extension reloaded, updated or disabled); this page is orphaned until it is reloaded');
    dead = true;
    releaseWork();
    if (myHost.isConnected) showNotice();
    if (window.__shellbridgeContent?.stop === stop) delete window.__shellbridgeContent;
  }

  function stop() {
    if (dead && !myHost.isConnected) return;
    dead = true;
    releaseWork();
    myHost.remove();
    if (window.__shellbridgeContent?.stop === stop) delete window.__shellbridgeContent;
  }

  function isContextInvalidError(error) {
    const detail = error instanceof Error ? error.message : String(error);
    return /Extension context invalidated|message port closed/i.test(detail);
  }

  // A failure is the lost context when the runtime id is gone (Chrome strips `storage` and `runtime`
  // from an orphaned page, so the failure is often a TypeError rather than a message) or when the
  // extension says so itself.
  function isOrphanedFailure(error) {
    return !contextAlive() || isContextInvalidError(error);
  }

  // Every failed call into the extension goes through here. A failure caused by the lost context is
  // the orphaned state, which markDead() reports once; anything else is a real failure and is logged.
  function reportFailure(error, scope, message) {
    if (isOrphanedFailure(error)) {
      markDead();
      return;
    }
    log.error(scope, message, error);
  }

  async function sendMessage(message) {
    try {
      return await api.runtime.sendMessage(message);
    } catch (error) {
      if (isOrphanedFailure(error)) {
        markDead();
      } else {
        // The background listener itself threw, or the message could not be routed.
        log.error('content', `The ${message?.type} message to the background script failed`, error);
      }
      throw error;
    }
  }

  // A daemon that is down is logged once per outage: the health check runs every few seconds, and a
  // line per poll would bury everything else.
  let healthFailureLogged = false;

  async function checkDaemonHealth() {
    if (dead || !contextAlive()) {
      if (!dead) markDead();
      return;
    }
    try {
      const response = await sendMessage({ type: 'TEST_HEALTH' });
      daemonConnected = Boolean(response?.ok);
      if (!daemonConnected && !healthFailureLogged) {
        healthFailureLogged = true;
        log.error('health', `Daemon health check failed: ${response?.error || 'no reply'}`, response);
      } else if (daemonConnected) {
        healthFailureLogged = false;
      }
    } catch (error) {
      daemonConnected = false;
      if (!healthFailureLogged) {
        healthFailureLogged = true;
        log.error('health', 'Daemon health check threw', error);
      }
    }
    updateIndicator();
    // Nothing else tells a freshly loaded page whether a goal is still set, so the goal is read on
    // the same cadence that proves the daemon is there to answer.
    if (daemonConnected) refreshGoalState();
  }

  // Learns from the daemon whether this conversation has a goal, which a freshly loaded page cannot
  // know on its own. A daemon that does not answer leaves the state alone: a blip must never remove
  // the Stop the user is relying on.
  async function refreshGoalState() {
    if (dead || goalPending || !contextAlive()) return;
    goalPending = true;
    try {
      const goal = await sendMessage({ type: 'GOAL_GET', conversation_id: adapter.getConversationId() });
      if (dead || !goal?.ok) return;
      goalActive = Boolean(goal.set);
      renderPanelButton();
    } catch (error) {
      // Unreachable daemon: the next health tick asks again.
      log.error('goal', 'Reading the goal for the panel failed; Stop keeps its current state', error);
    } finally {
      goalPending = false;
    }
  }

  function entryAt(entry) {
    return entry && typeof entry === 'object' ? Number(entry.at) || 0 : 0;
  }

  function pruneExecuted() {
    const ids = Object.keys(executed);
    if (ids.length <= MAX_CONVERSATIONS) return;
    const newest = (bucket) => Math.max(0, ...Object.values(bucket || {}).map(entryAt));
    ids.sort((a, b) => newest(executed[b]) - newest(executed[a]));
    for (const id of ids.slice(MAX_CONVERSATIONS)) delete executed[id];
  }

  function persistExecuted() {
    if (!contextAlive()) return;
    try {
      // The executed set is what stops a command running twice after a reload; losing a write is serious.
      api.storage.local.set({ [EXECUTED_KEY]: executed }).catch((error) => {
        reportFailure(error, 'storage', 'Saving the executed-call set failed; a reload may run an already-run call again');
      });
    } catch (error) {
      reportFailure(error, 'storage', 'Writing the executed-call set threw');
    }
  }

  function recordExecuted(conversationId, key, status) {
    const bucket = executed[conversationId] || (executed[conversationId] = {});
    bucket[key] = { at: Date.now(), status };
    // The whole-transcript goal scan answers with these recorded states, so its cache goes with them.
    goalScanCache = null;
    pruneExecuted();
    persistExecuted();
  }

  function persistPrompted() {
    if (!contextAlive()) return;
    try {
      api.storage.local.set({ [PROMPTED_KEY]: prompted }).catch((error) => {
        reportFailure(error, 'storage', 'Saving the prompted-conversations map failed; the panel may offer Send Core Prompt again');
      });
    } catch (error) {
      reportFailure(error, 'storage', 'Writing the prompted-conversations map threw');
    }
  }

  // Records that `conversationId` has its core prompt, and starts the loop fresh for that session:
  // a new prompt means a new task, so no stale origin, claim, backoff or settle sample survives it.
  function markPromptSent(conversationId) {
    prompted[conversationId] = { at: Date.now() };
    prompted = protocol.prunePrompted(prompted, Date.now());
    delete reminderState[conversationId];
    goalOrigin = null;
    abortBatch = false;
    stopped = false;
    forcedClear = null;
    // A new prompt is a new run: whatever goal the previous one left is not this one's.
    goalActive = false;
    responseSample = null;
    lastCallToken = null;
    // A fresh chat moves to its own URL on the first message; the id it lands on is prompted too.
    promptSentWatch = conversationId ? { from: conversationId } : null;
    persistPrompted();
    renderPanelButton();
  }

  // The URL moved a fresh chat to its own conversation id (/new -> /chat/<uuid>, /app -> /app/<id>).
  // The id the chat landed on is the one prompted and the fresh path it left is not: leaving both
  // would offer Stop on a path that no longer holds the conversation. The watch covers one hop only,
  // so what survives a reload and a multi-hop route change is the transcript check below.
  function followRoute() {
    if (!promptSentWatch) return;
    const conversationId = adapter.getConversationId();
    if (!conversationId || conversationId === promptSentWatch.from) return;
    const { from } = promptSentWatch;
    promptSentWatch = null;
    if (!prompted[conversationId]) prompted[conversationId] = { at: Date.now() };
    delete prompted[from];
    prompted = protocol.prunePrompted(prompted, Date.now());
    persistPrompted();
  }

  // How often a conversation the map does not know is re-read from the transcript. The check walks
  // every user turn, so it is not run on every mutation; it must anyway be slow enough that a
  // thousand-character prompt scrolling into view cannot be missed between two checks — and only an
  // unprompted conversation pays it.
  const PROMPT_PROBE_MS = 2000;
  // A just-sent prompt may not be rendered in the transcript yet; a fresh chat's map entry is dropped only after this.
  const FRESH_PROMPT_GRACE_MS = 30000;
  const lastPromptProbe = {};

  // The transcript is the authority on whether this conversation has its core prompt; the URL map is
  // only the fast path. Adopting from the transcript is what makes Stop survive a reload on a path
  // the map never saw (/uc/<uuid>), a route that moved more than once, and a fresh tab opened on an
  // existing conversation. It is not a new run, so nothing is reset the way markPromptSent resets it.
  function confirmPromptedFromTranscript() {
    if (dead) return;
    const conversationId = adapter.getConversationId();
    const mapped = promptSentHere();
    // A real conversation's map entry is trusted; a fresh chat's id is shared by every anonymous chat in this tab.
    const fresh = adapter.isFreshChat?.() === true;
    if (mapped && !fresh) return;
    const now = Date.now();
    if (now - (lastPromptProbe[conversationId] ?? 0) < PROMPT_PROBE_MS) return;
    lastPromptProbe[conversationId] = now;
    let hasPrompt = null;
    try {
      hasPrompt = adapter.hasCorePrompt?.() ?? null;
    } catch (error) {
      log.error('content', 'Reading the transcript for the core prompt threw; the persisted map decides', error);
      hasPrompt = null;
    }
    if (hasPrompt === true) {
      if (mapped) return;
      prompted[conversationId] = { at: now };
      prompted = protocol.prunePrompted(prompted, now);
      persistPrompted();
      renderPanelButton();
      return;
    }
    // The transcript shows no core prompt on this fresh chat after the grace period, so the entry was left
    // by another anonymous chat in this tab: it is not this chat's prompt.
    if (mapped && hasPrompt === false && now - prompted[conversationId].at > FRESH_PROMPT_GRACE_MS) {
      delete prompted[conversationId];
      persistPrompted();
      renderPanelButton();
    }
  }

  // Runs on every scan and goal tick: follow a fresh chat's move, then let the transcript correct the map.
  function syncRoute() {
    followRoute();
    confirmPromptedFromTranscript();
    renderPanelButton();
  }

  // Call ids share the conversation's executed bucket under an "id:" key. Signatures are hex, so the two never collide.
  const idKey = (id) => `id:${id}`;

  // Any streaming, command, result or goal check counts as activity for the goal check's idle rule.
  function touchActivity() {
    lastActivityAt = Date.now();
  }

  // `step`/`total` stay on the panel while the card asks, so a flagged call in a
  // batch still shows which step it is holding.
  function askForApproval(challenge, step = null, total = null) {
    reasonsLabel.textContent = challenge.reasons.join('\n');
    cmdLabel.textContent = [step && total ? `Running ${step}/${total}` : null, `cwd: ${challenge.resolved_cwd}`, challenge.cmd]
      .filter(Boolean)
      .join('\n');
    approvalCard.classList.add('visible');
    setStatus('Approval Needed');
    return new Promise((resolve) => {
      approvalResolve = resolve;
    });
  }

  // The running card shows the command in flight with a live elapsed time. `since` keeps the clock
  // running across an approval, so the time reflects the whole call rather than the last run.
  // `step`/`total` place the call in its batch ("Running 2/3"); a lone call has no step.
  function renderElapsed() {
    elapsedLabel.textContent = protocol.formatElapsed(Date.now() - runningSince);
  }

  function showRunning(candidate, since, step = null, total = null) {
    runningSince = since;
    runningCmdLabel.textContent = protocol.truncateCommand(candidate.cmd);
    runningMeta.textContent = [
      step && total ? `Running ${step}/${total}` : null,
      `cwd: ${candidate.cwd}`,
      `id: ${candidate.id}`,
      candidate.timeout ? `timeout: ${candidate.timeout}s` : null,
    ].filter(Boolean).join(' · ');
    renderElapsed();
    clearInterval(runningTicker);
    runningTicker = setInterval(renderElapsed, 1000);
    runningCard.classList.add('visible');
  }

  function hideRunning() {
    clearInterval(runningTicker);
    runningTicker = null;
    runningCard.classList.remove('visible');
  }

  shadow.getElementById('approve').addEventListener('click', () => {
    approvalCard.classList.remove('visible');
    if (approvalResolve) approvalResolve('approve');
    approvalResolve = null;
  });

  shadow.getElementById('deny').addEventListener('click', () => {
    approvalCard.classList.remove('visible');
    if (approvalResolve) approvalResolve('deny');
    approvalResolve = null;
  });

  shadow.getElementById('whitelist').addEventListener('click', () => {
    approvalCard.classList.remove('visible');
    if (approvalResolve) approvalResolve('whitelist');
    approvalResolve = null;
  });

  // The responses whose calls a batch had to leave behind, and how the chat
  // looked at that moment. Calls past a batch limit are deferred until a newer
  // model response exists: without that, the leftovers would run and be
  // answered before the model had seen the first batch's results.
  let deferral = null;

  // The key the adapter gives a response, or its index when it gives none.
  function responseKeyOf(response, index) {
    return adapter.responseKey?.(response) ?? index;
  }

  // Holds the calls of the given responses until a newer model response exists.
  function deferCalls(keys, scan) {
    const held = keys.filter((key) => key !== undefined && key !== null).map(String);
    if (held.length) deferral = { keys: held, responseCount: scan.responseCount, newestKey: scan.newestKey };
  }

  // Pending calls in the response window, in document order. "Pending" means
  // not yet recorded in the executed set, not claimed by another instance, and
  // not deferred by an overflowed batch. Also reports what the scan saw — the
  // response count and the newest key — so a batch can remember its deferral.
  function pendingCalls(conversationId) {
    const responses = adapter.getModelResponses();
    const start = Math.max(0, responses.length - RESPONSE_WINDOW);
    const newestKey = responses.length ? responseKeyOf(responses[responses.length - 1], responses.length - 1) : null;
    const scan = { responseCount: responses.length, newestKey };
    // The reply the batch produced is a newer model response: the held calls are
    // now free to run, after the model has seen the batch's results.
    if (deferral) {
      const grew = responses.length > deferral.responseCount;
      const moved = deferral.newestKey !== null && newestKey !== deferral.newestKey;
      if (grew || moved) deferral = null;
    }
    // A scan filters by the deferral it started with, even while clearing it.
    const heldKeys = deferral ? deferral.keys : [];
    const bucket = executed[conversationId] || {};
    const pending = [];
    for (let index = start; index < responses.length; index += 1) {
      const calls = adapter.findShellCalls(responses[index]);
      // A virtualized message list shifts array positions as old turns unmount,
      // so the adapter's stable message id is preferred over the index; the
      // index remains the fallback for providers whose turns carry no id.
      const key = responseKeyOf(responses[index], index);
      if (heldKeys.includes(String(key))) continue;
      for (let ordinal = 0; ordinal < calls.length; ordinal += 1) {
        const call = calls[ordinal];
        const signature = protocol.signatureOf(conversationId, key, ordinal, call.cmd, call.cwd);
        if (bucket[signature]) continue;
        if (claimSignatures(call.node).includes(signature)) continue;
        // A reused id is skipped silently: no command runs and no result is sent. Recording the
        // signature keeps the skipped call from being judged again on every scan.
        if (call.id !== null && bucket[idKey(call.id)]) {
          recordExecuted(conversationId, signature, 'duplicate');
          continue;
        }
        pending.push({ ...call, signature, responseIndex: index, responseKey: key, ordinal });
      }
    }
    // One call rendered twice reaches a scan as two pending calls, because the
    // executed set is only written once a call has run. Judging them apart sent
    // the model two results for one goal clear.
    return { pending: protocol.uniqueCalls(pending), responseCount: responses.length, newestKey };
  }

  // Stability gate: a call is executed only once the set of pending calls has
  // been identical across two consecutive scans. Keying on the calls rather than
  // on the response's raw text is what makes the last call of a turn executable:
  // ChatGPT keeps streaming non-response DOM churn (spinners, timers, controls)
  // into the bubble, so its textContent never stabilizes even after the model
  // finished, and the gate would starve. A call that is still being written is
  // absent or different from the previous scan, so the gate still holds.
  // Returns null when there is nothing pending to judge.
  function pendingSettled(conversationId) {
    const scan = pendingCalls(conversationId);
    const { pending } = scan;
    if (!pending.length) {
      lastCallToken = null;
      return null;
    }
    const token = pending.map((c) => `${c.signature}:${c.cmd}:${c.cwd}`).join('\u0001');
    const settled = token === lastCallToken;
    lastCallToken = token;
    return { settled, pending, responseCount: scan.responseCount, newestKey: scan.newestKey };
  }

  // Sends one message into the chat. Every provider keeps its own conversation
  // history, so `text` goes to the composer unchanged.
  async function sendToChat(text) {
    let sent;
    try {
      sent = await adapter.insertAndSend(text);
    } catch (error) {
      // The adapter threw instead of returning { ok:false }: a page build its selectors no longer match.
      log.error('send', `Inserting a ${String(text || '').length}-char message threw inside the ${adapter.name} adapter`, error);
      throw error;
    }
    // The facts ride in the message text too: a line copied as text keeps them, where the trailing
    // object would show up as [object Object].
    if (!sent?.ok && !sent?.busy) {
      let facts = '';
      try {
        facts = sent?.facts ? ` facts=${JSON.stringify(sent.facts)}` : '';
      } catch {
        facts = ' facts=[unserialisable]';
      }
      log.error('send', `The ${adapter.name} composer did not take the message: ${sent?.error || 'no error given'}${facts}`, sent);
    }
    return sent;
  }

  // `adapter.composerReady()` answers null when the page has no discoverable
  // control; a provider method that is missing entirely is equally unknown.
  function composerReady() {
    return typeof adapter.composerReady === 'function' ? adapter.composerReady() : null;
  }

  function draftText() {
    return typeof adapter.draftText === 'function' ? adapter.draftText() : '';
  }

  // Whether the model is genuinely busy with something a reminder would derail: a stream, a result
  // still on its way to the chat, a draft in the composer (the user typing, or a stalled result), or
  // a composer a stream is holding. Every provider that cannot tell must not be read as busy.
  // `ignoreDraft` lets a caller that owns the draft (its own leftover text) wait on everything else.
  function llmBusyNow({ ignoreDraft = false } = {}) {
    if (adapter.isStreaming()) return true;
    if (deliveryBusy || pendingDeliveries.length) return true;
    if (!ignoreDraft && draftText().trim()) return true;
    if (composerReady() === false) return true;
    return false;
  }

  // Samples the newest reply on every tick, even when no reminder is due, so the settle window starts
  // the moment its growth stops rather than when the cooldown expires.
  function responseSettled() {
    const sample = adapter.newestResponseSample?.() || null;
    if (!sample) {
      responseSample = null;
      // No reply at all: nothing can be mid-stream in the transcript, and a stream is caught elsewhere.
      return true;
    }
    const verdict = protocol.llmSettled({
      prev: responseSample,
      count: sample.count,
      key: sample.key,
      length: sample.length,
      now: Date.now(),
      settleMs: LLM_SETTLE_MS,
      minGrowth: RESPONSE_GROWTH_MIN_CHARS,
    });
    responseSample = verdict.sample;
    return verdict.settled;
  }

  // Looks at the reply blocks added since the last look, once each. A block that issued a <shell_call>
  // marks the conversation pending, but only while a goal is set: the reminder waits for idle in goalTick.
  // Runs only on settled replies, so a block is never judged while its call is still being written.
  function noteNewShellCallBlocks(conversationId) {
    const responses = adapter.getModelResponses();
    const keys = responses.map((el, index) => String(responseKeyOf(el, index)));
    const seen = inspectedBlocks[conversationId];
    if (!seen) {
      inspectedBlocks[conversationId] = new Set(keys);
      return;
    }
    responses.forEach((el, index) => {
      if (seen.has(keys[index])) return;
      seen.add(keys[index]);
      if (goalActive && adapter.findShellCalls(el).some((call) => call.kind === 'exec')) {
        shellCallPending[conversationId] = true;
      }
    });
  }

  // Every goal call in the transcript, in document order, each with the signature the executed set
  // would key it by. Only the goal calls matter here, so the expensive walk over a turn's
  // descendants is skipped for the ~99 % of turns that carry no goal tag. The result is cached on
  // the transcript shape, so an unchanged chat is walked once per cooldown at most.
  function scanGoalCalls() {
    const conversationId = adapter.getConversationId();
    const responses = adapter.getModelResponses();
    const sample = adapter.newestResponseSample?.() || null;
    const cacheKey = `${conversationId}\u0000${responses.length}\u0000${sample ? sample.key : ''}\u0000${sample ? sample.length : 0}`;
    if (goalScanCache && goalScanCache.key === cacheKey) return goalScanCache.calls;
    const bucket = executed[conversationId] || {};
    const calls = [];
    for (let index = 0; index < responses.length; index += 1) {
      const el = responses[index];
      if (!/<shell_goal\b/i.test(el.textContent || '')) continue;
      const key = responseKeyOf(el, index);
      adapter.findShellCalls(el).forEach((call, ordinal) => {
        if (call.kind !== 'goal') return;
        const signature = protocol.signatureOf(conversationId, key, ordinal, call.cmd, call.cwd);
        calls.push({ ...call, signature, executed: Boolean(bucket[signature]) });
      });
    }
    goalScanCache = { key: cacheKey, calls };
    return calls;
  }

  // Executes a goal call the transcript already carries but this instance never answered — a clear
  // it missed, which is why the reminder is not sent. It is claimed before the first await and
  // recorded before delivery, so two live instances can never answer one call twice — the same
  // duplicate-safety pattern the batch loop uses.
  async function executeClear(call, conversationId) {
    // The model gets nothing for this one: a second <shell_result> for a clear it already saw is the
    // bug this file must never reintroduce. The recording is what stops it being offered again.
    if (call.id !== null) recordExecuted(conversationId, idKey(call.id), 'done');
    recordExecuted(conversationId, call.signature, 'done');
    claimCall(call);
    try {
      await replyFor(call, conversationId);
    } catch (error) {
      // The daemon was unreachable. The call stays recorded: it was the model's own clear, and a
      // second answer would be a duplicate. GOAL_GET stays the authority on whether a goal is set.
      log.error('goal', `Executing the transcript's own <shell_goal action="clear"> failed; it stays recorded`, error);
    } finally {
      clearClaim();
    }
  }

  // A delivery whose send could not be confirmed is not reported as a failure:
  // the retry below decides from the transcript whether the message landed, so
  // a recovered send never leaves a red status behind. Any other failure is
  // final and says so.
  async function deliverResult(text) {
    const sent = await sendToChat(text);
    if (!sent.ok && !sent.retryable) setStatus(`Error: ${sent.error}`);
    return sent;
  }

  // How long a second negative transcript check waits, so a turn that is still
  // rendering when the first check ran is not read as absent.
  const DELIVERY_RECHECK_MS = 1200;

  // Results whose send was not confirmed, oldest first. Each entry holds the
  // text that was sent, so a retry re-sends the identical message.
  const pendingDeliveries = [];
  let deliveryTimer = null;
  let deliveryBusy = false;

  // One self-rescheduling timer, not an interval: the queue is empty most of the
  // time, and a retry waits on work already in flight.
  function scheduleDeliveryRetry(delay) {
    if (dead) return;
    clearTimeout(deliveryTimer);
    deliveryTimer = setTimeout(deliveryRetryTick, delay);
  }

  // A batch records one signature per call, each with the outcome of its own
  // reply; the delivery status only decides what happens to those that have none.
  function settleDelivery(entry, status) {
    // Refresh the stored entries: the delivery status replaces the placeholder,
    // and `at` moves forward so pruning cannot drop rows this retry still owns.
    for (const signature of entry.signatures) {
      recordExecuted(entry.conversationId, signature, entry.statuses?.[signature] ?? status);
    }
  }

  // Kept as its own function so each recheck can re-run it.
  function deliveryHolds(entry) {
    return (
      !dead &&
      state.enabled &&
      !inFlight &&
      !approvalResolve &&
      !adapter.isStreaming() &&
      pendingDeliveries.includes(entry)
    );
  }

  async function deliveryRetryTick() {
    deliveryTimer = null;
    if (dead || deliveryBusy || !pendingDeliveries.length) return;
    if (!contextAlive()) {
      markDead();
      return;
    }
    const entry = pendingDeliveries[0];
    // Waiting is normal: a streaming reply means the model is answering the
    // message, and an in-flight command or approval owns the loop.
    if (!deliveryHolds(entry)) {
      scheduleDeliveryRetry(1000);
      return;
    }
    const landed = adapter.hasUserTurn(entry.text);
    // The page may have moved to another conversation (a first message opens
    // its own URL). Its transcript can still prove the message landed, but
    // nothing may be re-pasted into a chat the result was not addressed to.
    const sameConversation = adapter.getConversationId() === entry.conversationId;
    const decision = sameConversation
      ? protocol.retryDelivery({
        landed,
        streaming: adapter.isStreaming(),
        attempts: entry.attempts,
        maxAttempts: 1,
        confirmed: entry.confirmed,
      })
      : landed === true
        ? 'done'
        : 'give-up';
    if (decision === 'wait') {
      if (landed === false) entry.confirmed = true;
      scheduleDeliveryRetry(DELIVERY_RECHECK_MS);
      return;
    }
    if (decision === 'done') {
      pendingDeliveries.shift();
      settleDelivery(entry, 'pending_delivery');
      // The false error a retryable failure left behind is cleared here.
      setStatus('Idle');
      if (pendingDeliveries.length) scheduleDeliveryRetry(0);
      return;
    }
    if (decision === 'give-up') {
      pendingDeliveries.shift();
      settleDelivery(entry, 'failed');
      log.error(
        'delivery',
        sameConversation
          ? `Gave up delivering a ${entry.signatures.length}-call result after ${entry.attempts} retr${entry.attempts === 1 ? 'y' : 'ies'}: the composer never took it and the transcript does not show it`
          : 'Gave up delivering a result: the page moved to another conversation before it could be confirmed',
        { conversationId: entry.conversationId, landed },
      );
      // Final either way: the provider cannot tell (the composer still holding
      // the draft is the only evidence, and it says failure), the retry failed
      // too, or the page has left the conversation the result belongs to.
      setStatus(sameConversation ? 'Error: Composer did not submit' : 'Error: Conversation changed');
      if (pendingDeliveries.length) scheduleDeliveryRetry(0);
      return;
    }
    // decision === 'retry' — one attempt on the same message.
    entry.attempts += 1;
    setStatus('Retrying…');
    deliveryBusy = true;
    let sent;
    try {
      sent = await adapter.insertAndSend(entry.text);
    } catch (error) {
      log.error('delivery', 'The delivery retry threw inside the adapter', error);
      sent = { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      deliveryBusy = false;
    }
    // The page may have gone away under the attempt, and releaseWork empties
    // the queue: the entry stays recorded as 'pending_delivery', which never
    // re-offers the call, and there is nothing left to settle here.
    const index = pendingDeliveries.indexOf(entry);
    if (index === -1) return;
    // The adapter refuses to touch a composer that is generating. That is a
    // wait, not a failed attempt: the attempt is handed back and the same
    // message is tried again once the stream ends.
    if (sent.busy) {
      entry.attempts -= 1;
      setStatus('Waiting for the reply to finish');
      scheduleDeliveryRetry(DELIVERY_RECHECK_MS);
      return;
    }
    pendingDeliveries.splice(index, 1);
    settleDelivery(entry, sent.ok ? 'pending_delivery' : 'failed');
    setStatus(sent.ok ? 'Idle' : `Error: ${sent.error || 'Composer did not submit'}`);
    if (pendingDeliveries.length) scheduleDeliveryRetry(0);
  }

  // Queues a retryable delivery. The signatures are already recorded, so the scan
  // never re-offers the calls; this queue is the only thing allowed to deliver
  // them again.
  function queueDelivery(entry) {
    const first = entry.signatures[0];
    const existing = pendingDeliveries.find(
      (queued) => queued.conversationId === entry.conversationId && queued.signatures[0] === first,
    );
    if (existing) return;
    pendingDeliveries.push(entry);
    // The queue owns the status from here until it resolves: a send that may
    // still be confirmed must not keep showing the "Idle" the command set.
    setStatus('Retrying…');
    scheduleDeliveryRetry(0);
  }

  // Sends one result (a batch is one message) and records what became of it —
  // once per call it answers. An unconfirmed send is recorded as
  // 'pending_delivery' — recorded all the same, so the scan never re-offers the
  // calls — and handed to the retry queue, which either confirms the whole
  // message from the transcript or sends it one more time.
  // `outcomes` maps each signature to the status of its own reply.
  async function deliverAndRecord(text, { conversationId, signatures, outcomes }) {
    const sent = await deliverResult(text);
    if (sent.ok) {
      settleDelivery({ conversationId, signatures, statuses: outcomes }, 'pending_delivery');
    } else if (sent.retryable) {
      for (const signature of signatures) recordExecuted(conversationId, signature, 'pending_delivery');
      queueDelivery({
        conversationId,
        signatures,
        statuses: outcomes,
        text,
        attempts: 0,
        confirmed: false,
      });
    } else {
      for (const signature of signatures) recordExecuted(conversationId, signature, 'failed');
    }
  }

  // Sets or clears the conversation goal. Returns what the model reads back. The backoff and the
  // origin follow only a confirmed change: the same goal text keeps its reminder count, so a model
  // re-emitting an identical <shell_goal action="set"> cannot reset its own backoff.
  async function applyGoal(candidate, conversationId) {
    if (!candidate.action) {
      return { exitCode: 1, output: 'Unknown goal action: use action="set" or action="clear".', status: 'error' };
    }
    const reply = candidate.action === 'set'
      ? await sendMessage({ type: 'GOAL_SET', conversation_id: conversationId, goal: candidate.cmd })
      : await sendMessage({ type: 'GOAL_CLEAR', conversation_id: conversationId });
    if (!reply?.ok) {
      return { exitCode: 1, output: reply?.error || 'ShellBridge request failed', status: 'error' };
    }
    if (candidate.action === 'set') {
      reminderState[conversationId] = protocol.reminderCounter(reminderState[conversationId], candidate.cmd);
      goalOrigin = {
        conversationId,
        id: candidate.id,
        signature: candidate.signature,
        goalText: candidate.cmd,
      };
      goalActive = true;
    } else {
      delete reminderState[conversationId];
      goalOrigin = null;
      goalActive = false;
    }
    renderPanelButton();
    return {
      exitCode: 0,
      output: candidate.action === 'set' ? `Goal set: ${candidate.cmd}` : 'Goal cleared.',
      status: 'done',
    };
  }

  // Runs one <shell_call> through the daemon, including the approval round trip. `step`/`total`
  // place the call in its batch on the running card; a lone call passes neither. Hiding the card
  // belongs to the batch loop, so the panel cannot blink between calls. Returns null when this
  // instance was released mid-call, so nothing is delivered for it.
  async function runExec(candidate, conversationId, step = null, total = null) {
    const since = Date.now();
    const baseRequest = {
      id: candidate.id,
      cmd: candidate.cmd,
      cwd: candidate.cwd,
      provider: adapter.name,
      conversation_id: conversationId,
      ...(candidate.timeout ? { timeout: candidate.timeout } : {}),
    };

    setStatus('Running');
    showRunning(candidate, since, step, total);
    let execution = await sendMessage({ type: 'EXEC_SHELL', ...baseRequest });
    if (dead) return null;

    if (execution?.ok && execution.result?.status === 'needs_approval') {
      hideRunning();
      const decision = await askForApproval(execution.result, step, total);
      if (dead) return null;
      if (decision === 'deny') {
        execution = {
          ok: true,
          result: { status: 'executed', exit_code: 126, output: 'Command denied by user (HITL).' },
        };
      } else {
        const challenge = execution.result;
        showRunning(candidate, since, step, total);
        execution = await sendMessage({
          type: 'EXEC_SHELL',
          ...baseRequest,
          approval_id: challenge.approval_id,
          whitelist_cwd: decision === 'whitelist',
          // The background script stores this path when the user whitelists it.
          resolved_cwd: challenge.resolved_cwd,
        });
        if (dead) return null;
      }
    }

    if (execution?.status === 'license_required') {
      daemonConnected = true;
      updateIndicator();
      setStatus('Blocked');
      return { exitCode: 1, output: execution.error || 'ShellBridge license required.', status: 'license' };
    }

    if (!execution?.ok) {
      daemonConnected = false;
      updateIndicator();
      setStatus('Error');
      log.error('exec', `The ${execution?.status === 'license_required' ? 'license check' : 'daemon'} refused <shell_call id="${candidate.id}">`, execution?.error);
      return { exitCode: 1, output: execution?.error || 'ShellBridge request failed', status: 'error' };
    }

    daemonConnected = true;
    updateIndicator();
    setStatus('Idle');
    // The batch loop was stopped while this call ran: its own report would overwrite the Stop's.
    if (stopped) return null;
    return {
      exitCode: execution.result?.exit_code ?? 1,
      output: execution.result?.output || '',
      status: 'done',
    };
  }

  // The reply for one call: a call without a usable id is refused with one error and never runs.
  function replyFor(candidate, conversationId, step = null, total = null) {
    if (candidate.id === null) {
      setStatus('Error');
      return Promise.resolve({ exitCode: 1, output: protocol.MISSING_ID_MESSAGE, status: 'invalid' });
    }
    return candidate.kind === 'goal'
      ? applyGoal(candidate, conversationId)
      : runExec(candidate, conversationId, step, total);
  }

  async function processPending() {
    debounceTimer = null;
    if (dead) return;
    if (!contextAlive()) {
      markDead();
      return;
    }
    if (inFlight) {
      scheduleScan(1000);
      return;
    }
    // The panel follows a fresh chat's move to its own URL, which can happen while a scan runs.
    syncRoute();
    if (!state.enabled) return;
    if (adapter.isStreaming()) {
      lastCallToken = null;
      touchActivity();
      scheduleScan(1000);
      return;
    }

    const conversationId = adapter.getConversationId();
    const outcome = pendingSettled(conversationId);
    if (outcome === null) return;
    if (!outcome.settled) {
      scheduleScan(1000);
      return;
    }

    // One batch: the calls of this response, in arrival order, up to the call
    // limit. Everything past it stays pending and is deferred until the model
    // has replied to this batch.
    const snapshot = outcome.pending.slice(0, protocol.BATCH_MAX_CALLS);
    if (!snapshot.length) return;
    // Calls past the call limit are already waiting behind the snapshot.
    const capped = outcome.pending.length > snapshot.length;

    inFlight = true;
    touchActivity();
    // Synchronous in-page claims, set before the first await, so a second
    // MutationObserver tick cannot start the same command twice.
    for (const candidate of snapshot) claimCall(candidate);

    try {
      const results = [];
      const outcomes = {};
      let chars = 0;
      let exhausted = false;
      // Stop can land while this batch runs: its card closes and its report becomes moot, but the
      // outcome is still worth recording, so the loop finishes the calls it already started.
      stopped = false;
      for (let index = 0; index < snapshot.length; index += 1) {
        const candidate = snapshot[index];
        // The output limit ends the batch where it is reached: this call and the
        // rest keep their unexecuted state and run after the next reply.
        if (chars >= protocol.BATCH_MAX_RESULT_CHARS) {
          exhausted = true;
          break;
        }
        let reply;
        try {
          reply = await replyFor(candidate, conversationId, index + 1, snapshot.length);
          if (dead) return;
          if (abortBatch) {
            // Stop was clicked mid-batch: every call still outstanding is recorded 'aborted' so the
            // scan never runs it, and nothing at all is delivered. The loop is left here, not
            // returned from, so the instance's own release still runs.
            for (const rest of snapshot.slice(index)) {
              recordExecuted(conversationId, rest.signature, 'aborted');
            }
            abortBatch = false;
            exhausted = true;
            break;
          }
          if (!reply) {
            // The instance was released mid-call: nothing is delivered and the
            // call stays unrecorded, exactly as one call was handled before.
            exhausted = true;
            break;
          }
        } catch (error) {
          daemonConnected = false;
          updateIndicator();
          setStatus('Error');
          log.error('exec', `Running <shell_call id="${candidate.id}"> threw; the batch continues with this call as its own error result`, error);
          const output = error instanceof Error ? error.message : String(error);
          // If the context died, deliverResult cannot work and the call must stay
          // unrecorded so it is retried after the page or extension reloads.
          if (dead || !contextAlive()) return;
          // A failed call does not cancel its batch: the rest still runs and the
          // model gets this error as the call's own result.
          reply = { exitCode: 1, output, status: 'error' };
        }
        // The id is recorded before delivery: if the send fails, the same id must still not run again.
        if (candidate.id !== null) recordExecuted(conversationId, idKey(candidate.id), reply.status);
        outcomes[candidate.signature] = reply.status;
        results.push({ exitCode: reply.exitCode, output: reply.output, id: candidate.id });
        chars += String(reply.output || '').length;
        touchActivity();
      }

      // A call that never ran leaves its id unrecorded, so it can run after the
      // next reply. The responses still holding calls are held until a newer
      // one exists, so the leftovers cannot run before the model sees this batch.
      // A stopped batch delivers nothing: its report is about a run the user ended. The calls it did
      // finish are still recorded, so no later scan runs them a second time.
      if (stopped) {
        if (results.length) {
          settleDelivery(
            { conversationId, signatures: snapshot.slice(0, results.length).map((candidate) => candidate.signature), statuses: outcomes },
            'aborted',
          );
        }
      } else {
        if (exhausted || capped) {
          deferCalls(outcome.pending.slice(results.length).map((candidate) => candidate.responseKey), outcome);
        }
        if (results.length) {
          await deliverAndRecord(protocol.formatShellResults(results), {
            conversationId,
            signatures: snapshot.slice(0, results.length).map((candidate) => candidate.signature),
            outcomes,
          });
        }
      }
    } finally {
      hideRunning();
      clearClaim();
      inFlight = false;
      touchActivity();
      // Another call in the same response may still be waiting.
      if (!dead) scheduleScan();
    }
  }

  // The goal is proven gone: the run is over, so Stop becomes disabled. The conversation keeps its
  // core prompt, so the button stays Stop rather than returning to Send Core Prompt, and the
  // reminder state for the stopped conversation goes with the goal.
  function confirmStopped(conversationId) {
    forcedClear = null;
    goalActive = false;
    delete reminderState[conversationId];
    goalOrigin = null;
    renderPanelButton();
  }

  // Reads the goal back after a clear rather than trusting the clear: the daemon may be restarting, so
  // "cleared" is only proven by a read that finds no goal. A successful read is also what the panel's
  // enabled state follows, since it is the same question. Gives up after FORCED_CLEAR_MS and returns
  // true when the goal is gone.
  function goalRead(reply) {
    return reply?.ok ? Boolean(reply.set) : null;
  }

  async function retryForcedClear() {
    if (!forcedClear) return true;
    const { conversationId, until } = forcedClear;
    try {
      const goal = await sendMessage({ type: 'GOAL_GET', conversation_id: conversationId });
      if (dead) return false;
      const reading = goalRead(goal);
      if (reading !== null) goalActive = reading;
      if (reading === false) {
        confirmStopped(conversationId);
        return true;
      }
      if (reading === true) {
        const cleared = await sendMessage({ type: 'GOAL_CLEAR', conversation_id: conversationId });
        if (dead) return false;
        if (cleared?.ok) {
          const check = await sendMessage({ type: 'GOAL_GET', conversation_id: conversationId });
          if (dead) return false;
          const recheck = goalRead(check);
          if (recheck !== null) goalActive = recheck;
          if (recheck === false) {
            confirmStopped(conversationId);
            return true;
          }
        }
      }
    } catch (error) {
      // Daemon unreachable: the tick keeps retrying until the deadline.
      log.error('goal', 'Reading or clearing the goal after Stop threw; retrying until the deadline', error);
    }
    if (Date.now() >= until) {
      forcedClear = null;
      setStatus('Error: goal could not be cleared');
      log.error('goal', `Stop could not confirm the goal is cleared after ${Math.round(FORCED_CLEAR_MS / 1000)} s; the daemon is likely down`);
      renderPanelButton();
      return false;
    }
    return false;
  }

  // The Stop button: force-clears the goal and halts shell work now. Nothing is sent to the chat's
  // own stop control — the goal is gone from the daemon, so every later <shell_call> is already
  // refused with "No goal set", which is exactly what the core prompt documents.
  async function forceStop() {
    const conversationId = adapter.getConversationId();
    responseSample = null;
    deferral = null;
    lastCallToken = null;
    // Only meaningful mid-batch: the loop reads `abortBatch` right after a reply and `stopped`
    // before pasting a report back.
    abortBatch = inFlight;
    stopped = inFlight;
    approvalCard.classList.remove('visible');
    if (approvalResolve) {
      approvalResolve('deny');
      approvalResolve = null;
    }
    // Queued results are dropped (their entries stay recorded, so they are never re-sent) and the
    // unsent exec calls of the window are recorded 'aborted', so a scan cannot re-offer them: a
    // command the model cannot drive any more must not run. A goal call is left to the loop — a
    // clear is still useful after a Stop, and a set is refused for lack of a goal anyway.
    pendingDeliveries.length = 0;
    clearTimeout(deliveryTimer);
    deliveryTimer = null;
    for (const call of pendingCalls(conversationId).pending) {
      if (call.kind === 'exec') recordExecuted(conversationId, call.signature, 'aborted');
    }
    hideRunning();
    forcedClear = { conversationId, until: Date.now() + FORCED_CLEAR_MS };
    setStatus('Stopping…');
    renderPanelButton();
    const cleared = await retryForcedClear();
    if (dead) return;
    setStatus(cleared ? 'Stopped' : 'Goal still set — retrying');
    renderPanelButton();
    touchActivity();
  }

  // Asks the model to finish or clear a goal it has left set. Runs on a timer. A reminder goes out
  // only when the model is genuinely idle: nothing streaming, no settled reply still growing, no
  // command, approval, queued result or draft in the way, after a per-conversation backoff. A clear
  // the transcript already answers is honoured first, wherever it sits in the transcript.
  async function goalTick() {
    if (dead) return;
    syncRoute();
    // A Stop the daemon never confirmed keeps being retried before anything else happens.
    if (forcedClear) {
      await retryForcedClear();
      renderPanelButton();
      return;
    }
    if (!state.enabled) return;
    // Never paste into a background tab: a hidden page's timers are throttled and its composer is stale.
    if (document.visibilityState !== 'visible') return;
    if (inFlight || approvalResolve || goalPending) return;
    if (adapter.isStreaming()) {
      responseSample = null;
      touchActivity();
      return;
    }
    if (!responseSettled()) return;
    const conversationId = adapter.getConversationId();
    noteNewShellCallBlocks(conversationId);
    if (llmBusyNow()) return;
    if (pendingCalls(conversationId).pending.length) {
      // A call is about to run: the batch loop owns the session, not a reminder.
      scheduleScan(0);
      return;
    }
    // A reply that issued a <shell_call> while a goal is set gets the length reminder once the session
    // has been idle for SHELL_CALL_IDLE_MS. It guards against a model that keeps generating past its call
    // (a loop, or a reply the Stop button then cannot end). Cleared before the await so it is sent once.
    if (shellCallPending[conversationId] && goalActive && Date.now() - lastActivityAt >= protocol.SHELL_CALL_IDLE_MS) {
      shellCallPending[conversationId] = false;
      try {
        const sent = await sendToChat(protocol.buildShellCallReminder());
        if (sent?.ok) touchActivity();
        else setStatus(`Error: ${sent?.error}`);
      } catch (error) {
        log.error('goal', 'The shell-call length reminder threw; the reply that issued the call gets no reminder', error);
      }
      return;
    }

    const cooldownMs = protocol.goalReminderCooldown(reminderState[conversationId]?.count ?? 0);
    if (!protocol.goalReminderDue({
      now: Date.now(),
      lastActivityAt,
      cooldownMs,
      enabled: state.enabled,
      goalPending,
      streaming: false,
      inFlight,
      awaitingApproval: false,
      llmBusy: false,
      pendingWork: false,
      composing: false,
      hidden: false,
    })) return;

    goalPending = true;
    try {
      const goal = await sendMessage({ type: 'GOAL_GET', conversation_id: conversationId });
      if (dead) return;
      // A daemon that is down or restarting answers "no goal" without knowing one: it must never
      // remove the stop the user is relying on. Only a successful read decides.
      const reading = goalRead(goal);
      if (reading === null) return;
      if (reading !== goalActive) {
        goalActive = reading;
        renderPanelButton();
      }
      if (!reading) {
        // No goal: the run is over (the model cleared it, or another tab did), so Stop is disabled.
        // The conversation keeps its core prompt, so the button stays Stop, and the backoff entry
        // goes with the goal.
        delete reminderState[conversationId];
        delete shellCallPending[conversationId];
        goalOrigin = null;
        return;
      }
      // Re-check everything the await could have invalidated, the Stop included.
      if (adapter.isStreaming() || llmBusyNow() || !responseSettled() || forcedClear) return;
      const next = protocol.reminderCounter(reminderState[conversationId], goal.goal);
      if (Date.now() - lastActivityAt < protocol.goalReminderCooldown(next.count)) return;

      // A clear the model already issued is answered instead of being nagged about. Its recorded
      // state decides delivery only: either way the reminder is not sent. A refusal is not this
      // instance's clear: another instance owns the goal, so the backoff goes on as usual.
      const verdict = protocol.goalClearQualifies({ calls: scanGoalCalls(), origin: goalOrigin });
      // Adopt the goal this instance could not place: without the DOM's own last set as the origin,
      // every later tick would re-answer the same stale clear. A stale origin starts over the same way.
      if (verdict.notMine) goalOrigin = null;
      if (!goalOrigin && verdict.origin) goalOrigin = { ...verdict.origin, conversationId };
      if (verdict.clear) {
        if (!verdict.clear.executed) await executeClear(verdict.clear, conversationId);
        return;
      }

      const sent = await sendToChat(protocol.buildGoalCheck(goal.goal));
      if (sent.ok) {
        reminderState[conversationId] = { goalText: goal.goal, count: next.count + 1 };
        touchActivity();
      } else {
        setStatus(`Error: ${sent.error}`);
      }
    } catch (error) {
      // Daemon unreachable: the next check waits another cooldown.
      log.error('goal', 'The goal check threw; the next check waits another cooldown', error);
    } finally {
      goalPending = false;
    }
  }

  // Leading-edge debounce: the first mutation starts the timer and later ones
  // let it run. Resetting the timer on every mutation (classic debounce) starves
  // the loop on a page that mutates continuously — ChatGPT keeps timers and
  // spinners churning in the assistant bubble — so a scan would never fire.
  function scheduleScan(delay = SCAN_DEBOUNCE_MS) {
    if (dead || debounceTimer !== null) return;
    debounceTimer = setTimeout(scanGuard, delay);
  }

  // A retry owns the composer while it runs, so the scan is deferred rather
  // than allowed to paste a result into a draft that is being written.
  function scanGuard() {
    if (deliveryBusy) {
      scheduleScan(1000);
      return;
    }
    processPending();
  }

  function observe() {
    observer = new MutationObserver(() => scheduleScan());
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'disabled', 'aria-hidden', 'aria-label', 'aria-disabled'],
    });
    scheduleScan();
  }

  function onStorageChanged(changes, areaName) {
    if (dead || areaName !== 'local') return;
    if (changes[CORE_PROMPT_KEY]) {
      corePrompt = protocol.resolveCorePrompt(changes[CORE_PROMPT_KEY].newValue);
    }
    if (changes[USER_INSTRUCTIONS_KEY]) {
      userInstructions = changes[USER_INSTRUCTIONS_KEY].newValue;
    }
    if (changes[UPDATE_CHECK_KEY]) {
      lastUpdateCheck = typeof changes[UPDATE_CHECK_KEY].newValue === 'string' ? changes[UPDATE_CHECK_KEY].newValue : '';
    }
    if (changes[PROMPTED_KEY]) {
      prompted = protocol.prunePrompted(changes[PROMPTED_KEY].newValue, Date.now());
      renderPanelButton();
    }
    if (!changes.enabled) return;
    const nextEnabled = Boolean(changes.enabled.newValue);
    if (nextEnabled === state.enabled) return;
    state.enabled = nextEnabled;
    updateIndicator();
    if (state.enabled) {
      lastCallToken = null;
      checkDaemonHealth();
    } else {
      // A held batch is a session detail; switching off must not leave it stuck.
      deferral = null;
    }
    scheduleScan();
  }

  // The model has no way to learn the machine it is driving, so the first
  // prompt carries what the daemon reports: OS, shell, working directory and
  // user. An unreachable daemon yields the bare prompt — the environment is
  // context, never a precondition for sending. The daily update check rides
  // along when the daemon answers and no check was sent today.
  async function buildFirstPrompt(basePrompt) {
    let health = null;
    try {
      const response = await sendMessage({ type: 'TEST_HEALTH' });
      if (response?.ok) health = response.health;
      else log.error('prompt', `The first prompt goes out without the <environment> block: ${response?.error || 'the daemon did not answer'}`, response);
    } catch (error) {
      // Daemon unreachable: the bare prompt goes out.
      log.error('prompt', 'The health read for the <environment> block threw; the bare prompt goes out', error);
    }
    return protocol.buildFirstPrompt({
      basePrompt,
      health,
      lastCheckDate: lastUpdateCheck,
      today: protocol.localDateKey(new Date()),
    });
  }

  // How often, and for how long, the update check waits for the model to finish answering the core prompt.
  const UPDATE_CHECK_POLL_MS = 1500;
  const UPDATE_CHECK_MAX_WAIT_MS = 180000;

  // Sends the daily update check as its own user message, once the model has answered the core prompt.
  // `baseline` is the count of model replies when the core prompt went out: the check waits for one more
  // reply to appear and finish, so it never lands on top of a stream or ahead of the reply it follows.
  // The day is stored only after the send, and a check that never found a quiet moment is dropped
  // without using up the day.
  function scheduleUpdateCheck(text, day, baseline) {
    if (!text) return;
    let conversationId = adapter.getConversationId();
    const startedFresh = adapter.isFreshChat?.() === true;
    const deadline = Date.now() + UPDATE_CHECK_MAX_WAIT_MS;
    // A send the composer swallowed (retryable, not ok) leaves its own text in the box. That draft is ours:
    // the next attempt re-inserts over it, so it must not block the check. A draft the user typed still does.
    let leftover = false;
    const busy = () => llmBusyNow({ ignoreDraft: leftover && draftText().trim() === text.trim() });
    const tick = async () => {
      if (dead || !state.enabled) return;
      const currentId = adapter.getConversationId();
      const answered = adapter.getModelResponses().length > baseline;
      if (conversationId && currentId !== conversationId) {
        // A fresh chat (session-scoped id) moves to its own URL when the first reply arrives in the same tab.
        // That is the same conversation, so follow it; any other move is a real switch and the check is dropped.
        if (!(startedFresh && answered)) {
          log.error('prompt', 'The update check was dropped: the conversation changed before the model answered the core prompt');
          return;
        }
        conversationId = currentId;
      }
      if (Date.now() > deadline) {
        log.error('prompt', 'The update check was dropped: the model did not finish answering the core prompt in time');
        return;
      }
      if (!answered || busy() || !responseSettled() || inFlight) {
        setTimeout(tick, UPDATE_CHECK_POLL_MS);
        return;
      }
      leftover = false;
      try {
        const sent = await sendToChat(text);
        if (dead) return;
        if (sent.ok) {
          rememberUpdateCheck(day);
        } else if (sent.retryable) {
          leftover = true;
          setTimeout(tick, UPDATE_CHECK_POLL_MS);
        } else {
          log.error('prompt', `The update check did not send: ${sent.error}`, sent);
        }
      } catch (error) {
        log.error('prompt', 'Sending the update check threw', error);
      }
    };
    setTimeout(tick, UPDATE_CHECK_POLL_MS);
  }

  // Stores the day of a sent update check, so the next first prompt on this day omits it.
  // Written only after a successful send: a failed insert must not use up the day.
  function rememberUpdateCheck(day) {
    if (!day || !contextAlive()) return;
    lastUpdateCheck = day;
    try {
      api.storage.local.set({ [UPDATE_CHECK_KEY]: day }).catch((error) => {
        reportFailure(error, 'storage', 'Saving the update-check day failed; the check may run twice today');
      });
    } catch (error) {
      reportFailure(error, 'storage', 'Writing the update-check day threw');
    }
  }

  // Landing pages whose send control cannot work under a scripted click hand
  // the prompt off to the real chat origin instead. The prompt is carried in the
  // URL fragment, which the chat page's adapter picks up on load.
  // The update check, when due, rides along as a second fragment parameter and goes out as its own message.
  function handoffUrl(text, update) {
    const target = adapter.handoffUrl?.();
    if (!target) return null;
    const url = new URL(target);
    const fields = { shellbridge_prompt: text };
    if (update?.text) {
      fields.shellbridge_update = update.text;
      fields.shellbridge_update_day = update.day;
    }
    url.hash = new URLSearchParams(fields).toString();
    return url.toString();
  }

  // Reads a pending handoff, if any, and consumes it so a reload of the chat page never re-sends an old
  // bootstrap prompt. `update` is the separate update-check message the handoff carries, or null.
  function takeHandoff() {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const text = params.get('shellbridge_prompt');
    if (!text) return null;
    const updateText = params.get('shellbridge_update');
    const updateDay = params.get('shellbridge_update_day');
    history.replaceState(null, '', window.location.pathname + window.location.search);
    return { text, update: updateText && updateDay ? { text: updateText, day: updateDay } : null };
  }

  // Every first-turn send goes through here so the environment block is built
  // once, in this script: the panel button, the popup's SEND_PROMPT and the
  // install prompt all end up carrying the same context. `mark` records the
  // conversation as prompted — the core prompt does, the popup's install steps
  // do not; a handoff marks the receiving chat page, never the marketing page.
  async function sendFirstPrompt(basePrompt, { mark = true } = {}) {
    setStatus('Sending…');
    const built = await buildFirstPrompt(basePrompt);
    if (dead) return { ok: false, error: 'ShellBridge disconnected' };
    // A prompt sent mid-stream would land on the stop control's composer; refuse
    // rather than queue, since the user asked for this send now.
    if (adapter.isStreaming()) return { ok: false, error: 'LLM is still generating' };
    const url = handoffUrl(built.text, built.updateText ? { text: built.updateText, day: built.checkedOn } : null);
    if (url) {
      window.location.href = url;
      return { ok: true, handedOff: true, url };
    }
    const baseline = adapter.getModelResponses().length;
    const sent = await sendToChat(built.text);
    if (sent.ok) {
      if (mark) markPromptSent(adapter.getConversationId());
      // Only the core prompt is answered by the model; a popup install step is its own conversation turn
      // and carries no update check, so the check follows the core prompt alone.
      if (mark) scheduleUpdateCheck(built.updateText, built.checkedOn, baseline);
    }
    return sent;
  }

  insertButton.addEventListener('click', async () => {
    sendingPrompt = true;
    renderPanelButton();
    try {
      const sent = await sendFirstPrompt(protocol.composePrompt(corePrompt, userInstructions));
      setStatus(sent.ok ? 'Prompt sent' : `Error: ${sent.error}`);
      if (!sent.ok) log.error('prompt', `Sending the core prompt from the panel failed: ${sent.error}`, sent);
    } catch (error) {
      setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
      log.error('prompt', 'Sending the core prompt from the panel threw', error);
    } finally {
      if (!dead) {
        sendingPrompt = false;
        renderPanelButton();
      }
    }
  });

  stopButton.addEventListener('click', () => {
    if (forcedClear) return;
    forceStop().catch((error) => {
      log.error('goal', 'Stop threw', error);
      if (!dead) setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
    });
  });

  function onRuntimeMessage(message, _sender, sendResponse) {
    if (message?.type === 'PING') {
      sendResponse({ ok: true, provider: adapter.name });
      return;
    }
    if (message?.type === 'SEND_PROMPT') {
      // A prompt sent by the popup as text is its own message (an install step), so it must not
      // claim the conversation's core prompt.
      const composed = typeof message.prompt !== 'string';
      const prompt = composed ? protocol.composePrompt(corePrompt, userInstructions) : message.prompt;
      sendFirstPrompt(prompt, { mark: composed })
        .then((sent) => {
          setStatus(sent.ok ? 'Prompt sent' : `Error: ${sent.error}`);
          if (!sent.ok) log.error('prompt', `The popup's SEND_PROMPT failed: ${sent.error}`, sent);
          sendResponse({ ok: sent.ok, error: sent.error, handedOff: sent.handedOff === true, url: sent.url });
        })
        .catch((error) => {
          const detail = error instanceof Error ? error.message : String(error);
          setStatus(`Error: ${detail}`);
          log.error('prompt', 'The popup\'s SEND_PROMPT threw', error);
          sendResponse({ ok: false, error: detail });
        });
      return true;
    }
    return false;
  }

  function init() {
    try {
      api.storage.onChanged.addListener(onStorageChanged);
      api.runtime.onMessage.addListener(onRuntimeMessage);
    } catch (error) {
      reportFailure(error, 'content', 'Registering listeners failed on load');
      markDead();
      return;
    }

    window.__shellbridgeContent = { stop };

    let initial;
    try {
      initial = api.storage.local.get({
        enabled: false,
        [EXECUTED_KEY]: {},
        [PROMPTED_KEY]: {},
        [CORE_PROMPT_KEY]: '',
        [USER_INSTRUCTIONS_KEY]: '',
        [UPDATE_CHECK_KEY]: '',
      });
    } catch (error) {
      reportFailure(error, 'storage', 'Reading the initial settings failed');
      markDead();
      return;
    }

    initial
      .then((stored) => {
        if (dead) return;
        state.enabled = Boolean(stored.enabled);
        corePrompt = protocol.resolveCorePrompt(stored[CORE_PROMPT_KEY]);
        userInstructions = stored[USER_INSTRUCTIONS_KEY];
        lastUpdateCheck = typeof stored[UPDATE_CHECK_KEY] === 'string' ? stored[UPDATE_CHECK_KEY] : '';
        const saved = stored[EXECUTED_KEY];
        executed = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
        prompted = protocol.prunePrompted(stored[PROMPTED_KEY], Date.now());
        updateIndicator();
        // A reloaded page knows the conversation had its core prompt from the map or the transcript,
        // but not whether a goal is still set: Stop's enabled state is read from the daemon.
        syncRoute();
        checkDaemonHealth();
        if (promptSentHere()) refreshGoalState();
        observe();
        const handoff = takeHandoff();
        if (handoff) {
          setStatus('Sending…');
          const baseline = adapter.getModelResponses().length;
          sendToChat(handoff.text).then((sent) => {
            if (dead) return;
            setStatus(sent.ok ? 'Prompt sent' : `Error: ${sent.error}`);
            if (!sent.ok) log.error('prompt', `The handed-off prompt did not send: ${sent.error}`, sent);
            // This is the chat page the marketing page handed the core prompt to: it is the one
            // that was prompted, so the panel here offers Stop.
            if (sent.ok) {
              markPromptSent(adapter.getConversationId());
              if (handoff.update) scheduleUpdateCheck(handoff.update.text, handoff.update.day, baseline);
            }
          }).catch((error) => {
            log.error('prompt', 'Sending the handed-off prompt threw', error);
            if (!dead) setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      })
      .catch((error) => {
        // Storage failed; still observe so the panel and the loop keep working.
        if (isOrphanedFailure(error)) {
          markDead();
          return;
        }
        log.error('storage', 'The initial settings read failed; the panel starts with defaults', error);
        if (dead) return;
        updateIndicator();
        observe();
      });

    healthTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        checkDaemonHealth();
      }
    }, HEALTH_INTERVAL_MS);

    goalTimer = setInterval(goalTick, GOAL_TICK_MS);
  }

  init();
})();
