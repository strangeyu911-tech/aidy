class ThreadStateStore {
  constructor() {
    this.stateByThreadId = new Map();
    this.latestContextByRuntime = new Map();
  }

  applyRuntimeEvent(event) {
    if (event?.type === "runtime.context.updated") {
      const updatedAt = new Date().toISOString();
      const runtimeId = normalizeRuntimeId(event?.payload?.runtimeId);
      const snapshot = {
        ...event.payload,
        updatedAt,
      };
      if (runtimeId) {
        this.latestContextByRuntime.set(runtimeId, snapshot);
      }
      const threadId = normalizeThreadId(event?.payload?.threadId);
      if (threadId) {
        const current = this.stateByThreadId.get(threadId) || createEmptyThreadState(threadId);
        this.stateByThreadId.set(threadId, {
          ...current,
          context: snapshot,
          updatedAt,
        });
      }
      return;
    }
    if (!event || !event.payload || !event.payload.threadId) {
      return;
    }

    const threadId = event.payload.threadId;
    const current = this.stateByThreadId.get(threadId) || createEmptyThreadState(threadId);
    const next = {
      ...current,
      updatedAt: new Date().toISOString(),
    };

    switch (event.type) {
      case "runtime.turn.started":
        next.status = "running";
        next.turnId = event.payload.turnId || next.turnId;
        next.lastError = "";
        break;
      case "runtime.reply.delta":
        next.status = "running";
        next.turnId = event.payload.turnId || next.turnId;
        next.lastReplyText = event.payload.text || next.lastReplyText;
        break;
      case "runtime.reply.completed":
        next.status = "running";
        next.turnId = event.payload.turnId || next.turnId;
        next.lastReplyText = event.payload.text || next.lastReplyText;
        break;
      case "runtime.approval.requested":
        next.status = "waiting_approval";
        next.pendingApproval = {
          kind: event.payload.kind || "command",
          requestId: event.payload.requestId ?? null,
          reason: event.payload.reason || "",
          command: event.payload.command || "",
          commandTokens: Array.isArray(event.payload.commandTokens) ? event.payload.commandTokens : [],
          filePath: event.payload.filePath || "",
          filePaths: Array.isArray(event.payload.filePaths) ? event.payload.filePaths.slice() : [],
          elicitation: event.payload.elicitation || null,
          responseTemplate: event.payload.responseTemplate || null,
        };
        break;
      case "runtime.turn.completed":
        next.status = "idle";
        next.turnId = event.payload.turnId || next.turnId;
        next.pendingApproval = null;
        if (event.payload.profileId && event.payload.usage) {
          next.usage = mergeUsageAttribution(next.usage, {
            kind: "main",
            operationId: event.payload.turnId || "",
            turnId: event.payload.turnId || "",
            profileId: event.payload.profileId,
            tokens: event.payload.usage,
          });
        }
        break;
      case "runtime.turn.failed":
        next.status = "failed";
        next.turnId = event.payload.turnId || next.turnId;
        next.lastError = event.payload.text || "❌ Execution failed";
        next.pendingApproval = null;
        break;
      default:
        break;
    }

    this.stateByThreadId.set(threadId, next);
  }

  getThreadState(threadId) {
    return this.stateByThreadId.get(threadId) || null;
  }

  recordUsage(threadId, attribution) {
    const normalizedThreadId = normalizeThreadId(threadId);
    const profileId = normalizeProfileId(attribution?.profileId);
    if (!normalizedThreadId || !profileId) return null;
    const current = this.stateByThreadId.get(normalizedThreadId) || createEmptyThreadState(normalizedThreadId);
    const next = {
      ...current,
      usage: mergeUsageAttribution(current.usage, { ...attribution, profileId }),
      updatedAt: new Date().toISOString(),
    };
    this.stateByThreadId.set(normalizedThreadId, next);
    return next.usage;
  }

  resolveApproval(threadId, status = "running") {
    const current = this.stateByThreadId.get(threadId);
    if (!current) {
      return null;
    }
    const next = {
      ...current,
      status,
      pendingApproval: null,
      updatedAt: new Date().toISOString(),
    };
    this.stateByThreadId.set(threadId, next);
    return next;
  }

  /**
   * True when the thread claims to be running but has produced no event for
   * longer than `ttlMs`.
   *
   * `status === "running"` is set by `runtime.turn.started` and cleared by a
   * terminal event. When that terminal event is lost (runtime killed, SSE frame
   * dropped, process crash) the status stays "running" forever — and
   * `isTurnDispatchBlocked` treats that as "a turn is in flight", so every later
   * message is queued and never sent. The bot reads and never answers (P0-09).
   */
  isRunningStale(threadId, { ttlMs = 10 * 60_000, now = Date.now() } = {}) {
    const normalizedThreadId = normalizeThreadId(threadId);
    if (!normalizedThreadId) return false;
    const state = this.stateByThreadId.get(normalizedThreadId);
    if (!state || state.status !== "running") return false;
    const updatedAtMs = Date.parse(state.updatedAt || "");
    // A running state without a readable timestamp cannot be aged; treat it as
    // stale rather than letting it block the scope forever.
    if (!Number.isFinite(updatedAtMs)) return true;
    return now - updatedAtMs > ttlMs;
  }

  /**
   * Flip a stale `running` state back to `idle`. Returns true when it changed
   * something, so the caller can log the recovery once instead of on every poll.
   */
  resetStaleRunning(threadId, { ttlMs = 10 * 60_000, now = Date.now() } = {}) {
    if (!this.isRunningStale(threadId, { ttlMs, now })) return false;
    const normalizedThreadId = normalizeThreadId(threadId);
    const current = this.stateByThreadId.get(normalizedThreadId);
    this.stateByThreadId.set(normalizedThreadId, {
      ...current,
      status: "idle",
      updatedAt: new Date(now).toISOString(),
      // Surfaced by the control center: the turn did not fail loudly, it simply
      // never reported back, and the user deserves to know which one.
      lastError: (typeof current?.lastError === "string" ? current.lastError.trim() : "") || "TURN_EVENT_LOST",
    });
    return true;
  }

  snapshot() {
    return Array.from(this.stateByThreadId.values()).map((entry) => ({ ...entry }));
  }

  getLatestContext(runtimeId) {
    const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
    if (!normalizedRuntimeId) {
      return null;
    }
    const snapshot = this.latestContextByRuntime.get(normalizedRuntimeId);
    return snapshot ? { ...snapshot } : null;
  }
}

function createEmptyThreadState(threadId) {
  return {
    threadId,
    turnId: "",
    status: "idle",
    lastReplyText: "",
    lastError: "",
    context: null,
    pendingApproval: null,
    usage: emptyUsage(),
    updatedAt: new Date().toISOString(),
  };
}

function mergeUsageAttribution(current, attribution) {
  const usage = current && typeof current === "object" ? current : emptyUsage();
  const profileId = normalizeProfileId(attribution?.profileId);
  if (!profileId) return usage;
  const tokens = normalizeUsage(attribution?.tokens);
  const byProfile = { ...(usage.byProfile || {}) };
  byProfile[profileId] = addUsage(byProfile[profileId], tokens);
  return {
    total: addUsage(usage.total, tokens),
    byProfile,
    operations: [
      ...(Array.isArray(usage.operations) ? usage.operations : []),
      {
        kind: normalizeProfileId(attribution?.kind) || "model",
        operationId: normalizeThreadId(attribution?.operationId),
        turnId: normalizeThreadId(attribution?.turnId),
        parentTurnId: normalizeThreadId(attribution?.parentTurnId),
        profileId,
        tokens,
      },
    ],
  };
}

function emptyUsage() {
  return { total: { inputTokens: 0, outputTokens: 0 }, byProfile: {}, operations: [] };
}

function addUsage(left, right) {
  return {
    inputTokens: normalizeTokenCount(left?.inputTokens) + normalizeTokenCount(right?.inputTokens),
    outputTokens: normalizeTokenCount(left?.outputTokens) + normalizeTokenCount(right?.outputTokens),
  };
}

function normalizeUsage(value) {
  return {
    inputTokens: normalizeTokenCount(value?.inputTokens),
    outputTokens: normalizeTokenCount(value?.outputTokens),
  };
}

function normalizeTokenCount(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizeProfileId(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeRuntimeId(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function normalizeThreadId(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { ThreadStateStore };
