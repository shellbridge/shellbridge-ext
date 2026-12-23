// ShellBridge content script. Wrapped in an IIFE so the file is safe to execute
// twice in the same isolated world: re-injection takes over from the prior instance.
(() => {
  // Firefox exposes callback-style chrome.* methods; browser.* returns promises in both engines.
  const api = globalThis.browser ?? globalThis.chrome;
  const protocol = window.ShellBridgeProtocol;
  const adapter = window.ShellBridgeAdapter;
  if (!protocol || !adapter) {
    // protocol.js / base.js / the provider file must load first.
    return;
  }

  const HEALTH_INTERVAL_MS = 5000;
  const SCAN_DEBOUNCE_MS = 200;
  const RESPONSE_WINDOW = 3;
  const MAX_CONVERSATIONS = 20;
  const EXECUTED_KEY = 'executed';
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
  } catch {
    // The prior instance is unreachable; removing its host below is enough.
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
      .insert { margin-left:auto; background:#3c4043; color:#e8eaed; }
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

  const state = { enabled: false };
  // How often the goal check looks at the session; the idle rule itself lives in protocol.goalCheckDue.
  const GOAL_TICK_MS = 2000;
  let daemonConnected = false;
  let inFlight = false;
  let approvalResolve = null;
  let debounceTimer = null;
  let healthTimer = null;
  let goalTimer = null;
  let goalPending = false;
  // Any streaming, command, result or goal check resets this; a goal check waits for GOAL_IDLE_MS of quiet.
  let lastActivityAt = Date.now();
  let runningTicker = null;
  let runningSince = 0;
  let observer = null;
  let dead = false;
  // The in-page claim this instance owns, so it is only ever cleared by its owner.
  let currentClaim = null;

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
    observer?.disconnect();
    observer = null;
    try {
      api.storage.onChanged.removeListener(onStorageChanged);
      api.runtime.onMessage.removeListener(onRuntimeMessage);
    } catch {
      // Orphaned context: the dead extension cannot see these listeners anyway.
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

  async function sendMessage(message) {
    try {
      return await api.runtime.sendMessage(message);
    } catch (error) {
      if (isContextInvalidError(error)) markDead();
      throw error;
    }
  }

  async function checkDaemonHealth() {
    if (dead || !contextAlive()) {
      if (!dead) markDead();
      return;
    }
    try {
      const response = await sendMessage({ type: 'TEST_HEALTH' });
      daemonConnected = Boolean(response?.ok);
    } catch {
      daemonConnected = false;
    }
    updateIndicator();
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
      api.storage.local.set({ [EXECUTED_KEY]: executed }).catch(() => {});
    } catch {
      // Dead context; nothing to persist.
    }
  }

  function recordExecuted(conversationId, key, status) {
    const bucket = executed[conversationId] || (executed[conversationId] = {});
    bucket[key] = { at: Date.now(), status };
    pruneExecuted();
    persistExecuted();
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
    return { pending, responseCount: responses.length, newestKey };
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

  // Sends one message into the chat. A provider whose backend forwards only the
  // newest message (the signed-out Gemini chat) gets the whole conversation
  // replayed in front of it; every other provider receives `text` unchanged.
  // The transcript is read here, at send time, so it includes the reply the
  // result is answering. The built prompt is returned so a retry re-sends
  // exactly the message a first attempt may have delivered.
  async function sendToChat(text) {
    const prompt = adapter.buildPrompt(text);
    return { ...(await adapter.insertAndSend(prompt)), prompt };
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
  // prompt that was sent, so a retry re-sends the identical message.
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
    const landed = adapter.hasUserTurn(entry.prompt);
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
      // Final either way: the provider cannot tell (the composer still holding
      // the draft is the only evidence, and it says failure), the retry failed
      // too, or the page has left the conversation the result belongs to.
      setStatus(sameConversation ? 'Error: Composer did not submit' : 'Error: Conversation changed');
      if (pendingDeliveries.length) scheduleDeliveryRetry(0);
      return;
    }
    // decision === 'retry' — one attempt on the same prompt.
    entry.attempts += 1;
    setStatus('Retrying…');
    deliveryBusy = true;
    let sent;
    try {
      sent = await adapter.insertAndSend(entry.prompt);
    } catch (error) {
      sent = { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      deliveryBusy = false;
    }
    // The page may have gone away under the attempt, and releaseWork empties
    // the queue: the entry stays recorded as 'pending_delivery', which never
    // re-offers the call, and there is nothing left to settle here.
    const index = pendingDeliveries.indexOf(entry);
    if (index === -1) return;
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
        prompt: sent.prompt,
        attempts: 0,
        confirmed: false,
      });
    } else {
      for (const signature of signatures) recordExecuted(conversationId, signature, 'failed');
    }
  }

  // Sets or clears the conversation goal. Returns what the model reads back.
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
      return { exitCode: 1, output: execution?.error || 'ShellBridge request failed', status: 'error' };
    }

    daemonConnected = true;
    updateIndicator();
    setStatus('Idle');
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
    } finally {
      hideRunning();
      clearClaim();
      inFlight = false;
      touchActivity();
      // Another call in the same response may still be waiting.
      if (!dead) scheduleScan();
    }
  }

  // Asks the model to finish or clear a goal it has left set. Runs on a timer; the idle rule is in
  // protocol.goalCheckDue, and a check counts as activity, so the next one waits another idle period.
  async function goalTick() {
    if (dead) return;
    const due = protocol.goalCheckDue({
      now: Date.now(),
      lastActivityAt,
      idleMs: protocol.GOAL_IDLE_MS,
      streaming: adapter.isStreaming(),
      inFlight,
      awaitingApproval: approvalResolve !== null,
      enabled: state.enabled,
      goalPending,
    });
    if (!due) return;
    goalPending = true;
    try {
      const goal = await sendMessage({ type: 'GOAL_GET', conversation_id: adapter.getConversationId() });
      if (dead) return;
      if (goal?.ok && goal.set) {
        const sent = await sendToChat(protocol.buildGoalCheck(goal.goal));
        if (!sent.ok) setStatus(`Error: ${sent.error}`);
      }
    } catch {
      // Daemon unreachable: the next check waits for another idle period.
    } finally {
      goalPending = false;
      touchActivity();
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
    } catch {
      // Daemon unreachable: the bare prompt goes out.
    }
    return protocol.buildFirstPrompt({
      basePrompt,
      health,
      lastCheckDate: lastUpdateCheck,
      today: protocol.localDateKey(new Date()),
    });
  }

  // Stores the day of a sent update check, so the next first prompt on this day omits it.
  // Written only after a successful send: a failed insert must not use up the day.
  function rememberUpdateCheck(day) {
    if (!day || !contextAlive()) return;
    lastUpdateCheck = day;
    try {
      api.storage.local.set({ [UPDATE_CHECK_KEY]: day }).catch(() => {});
    } catch {
      // Dead context; the check simply runs again next time.
    }
  }

  // Landing pages whose send control cannot work under a scripted click hand
  // the prompt off to the real chat origin instead. The prompt is carried in the
  // URL fragment, which the chat page's adapter picks up on load.
  function handoffUrl(text) {
    const target = adapter.handoffUrl?.();
    if (!target) return null;
    const url = new URL(target);
    url.hash = new URLSearchParams({ shellbridge_prompt: text }).toString();
    return url.toString();
  }

  // Reads a pending handoff prompt, if any, and consumes it so a reload of the
  // chat page never re-sends an old bootstrap prompt.
  function takeHandoffPrompt() {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const text = params.get('shellbridge_prompt');
    if (!text) return null;
    history.replaceState(null, '', window.location.pathname + window.location.search);
    return text;
  }

  // Every first-turn send goes through here so the environment block is built
  // once, in this script: the panel button, the popup's SEND_PROMPT and the
  // install prompt all end up carrying the same context.
  async function sendFirstPrompt(basePrompt) {
    setStatus('Sending…');
    const built = await buildFirstPrompt(basePrompt);
    if (dead) return { ok: false, error: 'ShellBridge disconnected' };
    const url = handoffUrl(built.text);
    if (url) {
      rememberUpdateCheck(built.checkedOn);
      window.location.href = url;
      return { ok: true, handedOff: true, url };
    }
    const sent = await sendToChat(built.text);
    if (sent.ok) rememberUpdateCheck(built.checkedOn);
    return sent;
  }

  shadow.getElementById('insert').addEventListener('click', async () => {
    try {
      const sent = await sendFirstPrompt(protocol.composePrompt(corePrompt, userInstructions));
      setStatus(sent.ok ? 'Prompt sent' : `Error: ${sent.error}`);
    } catch (error) {
      setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  function onRuntimeMessage(message, _sender, sendResponse) {
    if (message?.type === 'PING') {
      sendResponse({ ok: true, provider: adapter.name });
      return;
    }
    if (message?.type === 'SEND_PROMPT') {
      const prompt = typeof message.prompt === 'string'
        ? message.prompt
        : protocol.composePrompt(corePrompt, userInstructions);
      sendFirstPrompt(prompt)
        .then((sent) => {
          setStatus(sent.ok ? 'Prompt sent' : `Error: ${sent.error}`);
          sendResponse({ ok: sent.ok, error: sent.error, handedOff: sent.handedOff === true, url: sent.url });
        })
        .catch((error) => {
          const detail = error instanceof Error ? error.message : String(error);
          setStatus(`Error: ${detail}`);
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
    } catch {
      markDead();
      return;
    }

    window.__shellbridgeContent = { stop };

    let initial;
    try {
      initial = api.storage.local.get({
        enabled: false,
        [EXECUTED_KEY]: {},
        [CORE_PROMPT_KEY]: '',
        [USER_INSTRUCTIONS_KEY]: '',
        [UPDATE_CHECK_KEY]: '',
      });
    } catch {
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
        updateIndicator();
        checkDaemonHealth();
        observe();
        const handoff = takeHandoffPrompt();
        if (handoff) {
          setStatus('Sending…');
          sendToChat(handoff).then((sent) => {
            if (dead) return;
            setStatus(sent.ok ? 'Prompt sent' : `Error: ${sent.error}`);
          });
        }
      })
      .catch(() => {
        // Storage failed; still observe so the panel and the loop keep working.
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
