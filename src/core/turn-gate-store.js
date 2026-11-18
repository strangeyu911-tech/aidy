const TURN_GATE_TTL_MS = 10 * 60 * 1000;

class TurnGateStore {
  constructor({ turnGateTtlMs = TURN_GATE_TTL_MS, onExpire = null } = {}) {
    this.scopeByThreadId = new Map();
    this.pendingScopeKeys = new Set();
    // scopeKey -> epoch ms when the pending turn began, used for TTL expiry.
    this.scopeStartedAt = new Map();
    // scopeKey -> { bindingKey, workspaceRoot }. Kept so an expiry callback can
    // act on the real scope (stop typing, flush the queued message) without
    // re-parsing a key whose separator may also appear inside a Windows path.
    this.scopeMeta = new Map();
    this.turnGateTtlMs = turnGateTtlMs;
    /**
     * Called when a scope is released by the TTL rather than by the turn
     * finishing. Without a listener the release still happens; the host just
     * cannot react (flush the queued message, stop the typing indicator, mark
     * the UI yellow).
     */
    this.onExpire = typeof onExpire === "function" ? onExpire : null;
  }

  begin(bindingKey, workspaceRoot) {
    const scopeKey = buildTurnScopeKey(bindingKey, workspaceRoot);
    if (!scopeKey) {
      return "";
    }
    this.pendingScopeKeys.add(scopeKey);
    this.scopeStartedAt.set(scopeKey, Date.now());
    this.scopeMeta.set(scopeKey, {
      bindingKey: normalizeText(bindingKey),
      workspaceRoot: normalizeText(workspaceRoot),
    });
    return scopeKey;
  }

  attachThread(scopeKey, threadId) {
    const normalizedScopeKey = normalizeText(scopeKey);
    const normalizedThreadId = normalizeText(threadId);
    if (!normalizedScopeKey || !normalizedThreadId) {
      return;
    }
    this.scopeByThreadId.set(normalizedThreadId, normalizedScopeKey);
  }

  releaseScope(bindingKey, workspaceRoot) {
    const scopeKey = buildTurnScopeKey(bindingKey, workspaceRoot);
    if (!scopeKey) {
      return;
    }
    this.pendingScopeKeys.delete(scopeKey);
    this.scopeStartedAt.delete(scopeKey);
    this.scopeMeta.delete(scopeKey);
    for (const [threadId, boundScope] of this.scopeByThreadId) {
      if (boundScope === scopeKey) this.scopeByThreadId.delete(threadId);
    }
  }

  releaseThread(threadId) {
    const normalizedThreadId = normalizeText(threadId);
    if (!normalizedThreadId) {
      return;
    }
    const scopeKey = this.scopeByThreadId.get(normalizedThreadId) || "";
    if (scopeKey) {
      this.pendingScopeKeys.delete(scopeKey);
      this.scopeStartedAt.delete(scopeKey);
      this.scopeMeta.delete(scopeKey);
      this.scopeByThreadId.delete(normalizedThreadId);
    }
  }

  /**
   * Whether a turn is currently in flight for this scope.
   *
   * Lazy expiry: if the recorded turn is older than the TTL it is released here
   * and the answer is "not pending". This matters because the gate is the only
   * thing blocking new inbound messages — a turn whose terminal event was lost
   * (runtime crash, dropped SSE frame, killed app-server) would otherwise keep
   * the scope blocked forever, and the user would see a bot that reads messages
   * and never answers. Expiring on read means the very next message recovers the
   * scope instead of requiring a restart (P0-09).
   */
  isPending(bindingKey, workspaceRoot) {
    const scopeKey = buildTurnScopeKey(bindingKey, workspaceRoot);
    if (!scopeKey || !this.pendingScopeKeys.has(scopeKey)) {
      return false;
    }
    if (this.expireScopeIfStale(scopeKey, Date.now())) {
      return false;
    }
    return true;
  }

  /**
   * Release `scopeKey` when its turn has outlived the TTL.
   * Returns true when it was released.
   */
  expireScopeIfStale(scopeKey, now = Date.now(), onExpire = null) {
    if (!this.pendingScopeKeys.has(scopeKey)) {
      return false;
    }
    const startedAt = this.scopeStartedAt.get(scopeKey);
    if (startedAt === undefined) {
      // A pending key without a start time cannot be aged; treat it as stale
      // rather than letting it block the scope indefinitely.
      this.releaseScopeKey(scopeKey, { startedAt: 0, now, onExpire });
      return true;
    }
    if (now - startedAt <= this.turnGateTtlMs) {
      return false;
    }
    this.releaseScopeKey(scopeKey, { startedAt, now, onExpire });
    return true;
  }

  releaseScopeKey(scopeKey, { startedAt = 0, now = Date.now(), onExpire = null } = {}) {
    const meta = this.scopeMeta.get(scopeKey) || {};
    this.pendingScopeKeys.delete(scopeKey);
    this.scopeStartedAt.delete(scopeKey);
    this.scopeMeta.delete(scopeKey);
    for (const [threadId, boundScope] of this.scopeByThreadId) {
      if (boundScope === scopeKey) this.scopeByThreadId.delete(threadId);
    }
    const notify = onExpire || this.onExpire;
    if (typeof notify === "function") {
      notify({
        code: "TURN_GATE_TIMEOUT",
        scopeKey,
        bindingKey: meta.bindingKey || "",
        workspaceRoot: meta.workspaceRoot || "",
        startedAt,
        expiredAt: now,
      });
    }
  }

  /**
   * Release every scope that has been held longer than the TTL.
   *
   * Prefer this over `isPending` when the caller wants a heartbeat: `isPending`
   * only ages the scope it is asked about, so a scope nobody asks about (because
   * the turn died and no new message arrived) would never be cleaned up and the
   * diagnostic counters would keep lying.
   */
  expireStale({ now = Date.now(), onExpire = null } = {}) {
    const released = [];
    for (const scopeKey of [...this.pendingScopeKeys]) {
      if (this.expireScopeIfStale(scopeKey, now, onExpire)) {
        released.push(scopeKey);
      }
    }
    return released;
  }

  // Diagnostics for the desktop UI: how many scopes are currently pending and the
  // longest time any of them has been waiting (ms).
  pendingDiagnostics({ now = Date.now() } = {}) {
    let longestWaitMs = 0;
    for (const scopeKey of this.pendingScopeKeys) {
      const startedAt = this.scopeStartedAt.get(scopeKey);
      if (startedAt === undefined) continue;
      const wait = now - startedAt;
      if (wait > longestWaitMs) longestWaitMs = wait;
    }
    return { pendingCount: this.pendingScopeKeys.size, longestWaitMs };
  }
}

function buildTurnScopeKey(bindingKey, workspaceRoot) {
  const normalizedBindingKey = normalizeText(bindingKey);
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  if (!normalizedBindingKey || !normalizedWorkspaceRoot) {
    return "";
  }
  return `${normalizedBindingKey}::${normalizedWorkspaceRoot}`;
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { TurnGateStore };
