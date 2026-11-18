const fs = require("fs");
const path = require("path");

const { quarantineCorruptFile, renameWithRetry, withFileLock } = require("./atomic-json-store");
const { isStaleTimeSensitiveSystemMessage } = require("./supervision-policy");

class SystemMessageQueueStore {
  constructor({ filePath, resolveSupervisionKey = null, onCorrupt = null } = {}) {
    this.filePath = filePath;
    this.resolveSupervisionKey = typeof resolveSupervisionKey === "function" ? resolveSupervisionKey : null;
    this.onCorrupt = onCorrupt;
    this.state = { messages: [] };
    this.ensureParentDirectory();
    this.load();
  }

  ensureParentDirectory() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
  }

  load() {
    const snapshot = this._readState();
    this.state = snapshot.state;
    if (snapshot.needsRepair) this._repairPersistedNormalisation();
    return this.state;
  }

  /**
   * Normalises whatever is on disk into a queue, without writing anything.
   *
   * `needsRepair` means the bytes on disk are not what normalisation would write
   * back — a legacy field order, an expired quiet-hours checkpoint, a set of
   * duplicate checkpoints that coalesce into one. Restart recovery depends on
   * that being persisted, but persisting it here would be a snapshot of a file
   * read *outside* the lock, written later — see `_repairPersistedNormalisation`.
   */
  _readState() {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
      const normalizedMessages = messages
        .map((message) => normalizeSystemMessage(message, this.resolveSupervisionKey))
        .filter(Boolean)
        .filter((message) => !isStaleTimeSensitiveSystemMessage(message));
      const coalescedMessages = coalesceSystemMessages(normalizedMessages);
      const state = { messages: coalescedMessages.sort(compareSystemMessages) };
      return { state, needsRepair: JSON.stringify(messages) !== JSON.stringify(state.messages) };
    } catch (error) {
      // This store already writes atomically, so it cannot corrupt itself — but a
      // file damaged by anything else (an older build, a crash in another
      // process, a manual edit) used to be reported as "the queue is empty", and
      // the next enqueue saved that empty queue over it. Keep the bytes and say
      // so, exactly like the other queues.
      quarantineCorruptFile({ filePath: this.filePath, error, onCorrupt: this.onCorrupt, fsImpl: fs });
      // Never repair what could not be parsed: overwriting it would destroy the
      // evidence the copy above exists to preserve.
      return { state: { messages: [] }, needsRepair: false };
    }
  }

  /**
   * Persists the normalised form of the queue — but only if it is *still* the
   * normalised form of the file once the lock is held.
   *
   * This used to be an unconditional `save()` inside `load()`, and that is a
   * lost update across processes: acquiring the lock can block, so the write
   * lands after everything the snapshot was based on is gone. Reproduced with a
   * drainer and four enqueuers — the drainer empties the queue, the pending
   * repair then writes back the 800 messages it read a moment earlier, and every
   * check-in enqueued in between disappears. Those messages had already been
   * delivered, so the queue ends up disagreeing with what the user was told.
   */
  _repairPersistedNormalisation() {
    withFileLock(this.filePath, () => {
      const fresh = this._readState();
      this.state = fresh.state;
      // Either another process repaired it first, or it was drained/enqueued
      // into and there is nothing left to repair. Either way: write nothing.
      if (!fresh.needsRepair) return;
      this._saveUnlocked();
    });
  }

  setSupervisionKeyResolver(resolveSupervisionKey) {
    this.resolveSupervisionKey = typeof resolveSupervisionKey === "function" ? resolveSupervisionKey : null;
    this.load();
    return this.state.messages.slice();
  }

  save() {
    withFileLock(this.filePath, () => this._saveUnlocked());
  }

  _saveUnlocked() {
    // Atomic write: serialize to a sibling temp file, then rename into place.
    // `rename` is atomic on the target path, so a concurrent reader (e.g. the
    // bridge subprocess draining the queue) never observes a half-written file,
    // and a crash mid-write leaves the previous complete file intact. The rename
    // itself is retried because on Windows a concurrent rename onto the same
    // path fails with EPERM, which used to crash the writer outright.
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(this.state, null, 2), "utf8");
    try {
      renameWithRetry(temporaryPath, this.filePath, fs);
    } catch (error) {
      try {
        fs.rmSync(temporaryPath, { force: true });
      } catch {
        // Ignore cleanup failure and preserve the original error.
      }
      throw error;
    }
  }

  /**
   * Runs a read-modify-write against the queue file under the cross-process lock.
   *
   * `load()` and `save()` are safe on their own — save renames a fully written
   * temp file into place — but the *pair* is not. The bridge enqueues a check-in
   * while the desktop drains the queue: both read the same document, and
   * whichever renames second erases the other's change. The check-in had already
   * been reported as queued, so nothing anywhere says it was dropped.
   */
  mutate(operation) {
    return withFileLock(this.filePath, () => {
      this.load();
      return operation();
    });
  }

  enqueue(message) {
    const normalized = normalizeSystemMessage(message, this.resolveSupervisionKey);
    if (!normalized) {
      throw new Error("invalid system message");
    }
    this.mutate(() => {
      const existingIndex = this.state.messages.findIndex((item) => item.id === normalized.id);
      if (existingIndex >= 0) {
        this.state.messages[existingIndex] = normalized;
      } else {
        this.state.messages.push(normalized);
      }
      this.state.messages = coalesceSystemMessages(this.state.messages).sort(compareSystemMessages);
      this.save();
    });
    return normalized;
  }

  drainForAccount(accountId, nowMs = Date.now()) {
    const normalizedAccountId = normalizeText(accountId);
    return this.mutate(() => {
      const drained = [];
      const pending = [];

      for (const message of this.state.messages) {
        const nextAttemptMs = Date.parse(message.nextAttemptAt || "") || 0;
        if (message.accountId === normalizedAccountId && nextAttemptMs <= nowMs) {
          drained.push(message);
        } else {
          pending.push(message);
        }
      }

      if (drained.length) {
        this.state.messages = pending;
        this.save();
      }

      return drained;
    });
  }

  hasPendingForAccount(accountId) {
    this.load();
    const normalizedAccountId = normalizeText(accountId);
    return this.state.messages.some((message) => message.accountId === normalizedAccountId);
  }

  /**
   * Re-points queued messages at the current account when the WeChat account id
   * changed since they were enqueued.
   *
   * drainForAccount matches on accountId exactly, and a re-scan mints a new
   * ilink_bot_id, so messages enqueued under the previous id became
   * unreachable: they waited for an accountId that would never poll again.
   * Three manual check-ins sat in exactly that state for three days. The
   * senderId (WeChat openid) is stable across scans, so it is the reliable key
   * for deciding what to adopt — same rule the session store uses.
   */
  inheritMessagesFromPriorAccounts({ accountId, senderId } = {}) {
    const normalizedAccountId = normalizeText(accountId);
    const normalizedSenderId = normalizeText(senderId);
    if (!normalizedAccountId || !normalizedSenderId) {
      return [];
    }
    return this.mutate(() => {
      const adopted = [];
      for (const message of this.state.messages) {
        if (message.senderId !== normalizedSenderId) continue;
        if (message.accountId === normalizedAccountId) continue;
        adopted.push(message.id);
        message.accountId = normalizedAccountId;
        message.updatedAt = new Date().toISOString();
        // The old account never drained this, so any backoff recorded against it
        // is meaningless now. Reset so the new account can pick it up promptly.
        message.nextAttemptAt = "";
      }
      if (!adopted.length) {
        return [];
      }
      this.save();
      return adopted;
    });
  }
}

function normalizeSystemMessage(message, resolveSupervisionKey = null) {
  if (!message || typeof message !== "object") {
    return null;
  }

  const id = normalizeText(message.id);
  const accountId = normalizeText(message.accountId);
  const senderId = normalizeText(message.senderId);
  const workspaceRoot = normalizeText(message.workspaceRoot);
  const text = normalizeText(message.text);
  const createdAt = normalizeIsoTime(message.createdAt);
  const nextAttemptAt = normalizeIsoTime(message.nextAttemptAt);
  const dueAt = normalizeIsoTime(message.dueAt);
  const updatedAt = normalizeIsoTime(message.updatedAt);
  const attempt = normalizeAttempt(message.attempt);
  const lastErrorCode = normalizeText(message.lastErrorCode);
  const taskType = normalizeText(message.taskType) || inferTaskType(id);
  const source = normalizeText(message.source);
  const sendTrigger = normalizeText(message.sendTrigger) || inferSendTrigger(id, taskType);
  const priority = message.priority === undefined
    ? inferPriority(source, taskType)
    : normalizePriority(message.priority);
  const resolvedSupervisionKey = normalizeText(message.supervisionKey)
    || normalizeText(resolveSupervisionKey?.({ ...message, id, accountId, senderId, workspaceRoot, text, createdAt, dueAt, taskType, source, sendTrigger }))
    || inferLegacySupervisionKey(id, dueAt || createdAt, taskType);

  if (!id || !accountId || !senderId || !workspaceRoot || !text) {
    return null;
  }

  return {
    id,
    accountId,
    senderId,
    workspaceRoot,
    text,
    createdAt: createdAt || new Date().toISOString(),
    updatedAt: updatedAt || createdAt || new Date().toISOString(),
    dueAt,
    taskType,
    source,
    priority,
    supervisionKey: resolvedSupervisionKey,
    sendTrigger,
    attempt,
    nextAttemptAt,
    lastErrorCode,
  };
}

function coalesceSystemMessages(messages) {
  const result = [];
  const indexByIdentity = new Map();
  const indexById = new Map();

  for (const message of Array.isArray(messages) ? messages : []) {
    const id = message.id;
    if (indexById.has(id)) {
      const index = indexById.get(id);
      result[index] = message;
      continue;
    }

    const identity = buildSystemMessageIdentity(message);
    if (!identity || !indexByIdentity.has(identity)) {
      const index = result.length;
      result.push(message);
      indexById.set(id, index);
      if (identity) indexByIdentity.set(identity, index);
      continue;
    }

    const existingIndex = indexByIdentity.get(identity);
    const existing = result[existingIndex];
    const winner = isNewerSystemMessage(message, existing) ? message : existing;
    const merged = mergeCoalescedSystemMessage(existing, winner);
    result[existingIndex] = merged;
    indexById.delete(existing.id);
    indexById.set(merged.id, existingIndex);
  }

  return result.filter(Boolean);
}

function buildSystemMessageIdentity(message) {
  const supervisionKey = normalizeText(message?.supervisionKey);
  if (!supervisionKey) return "";
  return [
    normalizeText(message?.accountId),
    normalizeText(message?.senderId),
    normalizeText(message?.workspaceRoot).toLowerCase(),
    normalizeText(message?.taskType).toLowerCase(),
    supervisionKey,
  ].join("\u0000");
}

function isNewerSystemMessage(left, right) {
  const leftCreated = Date.parse(left?.createdAt || "") || 0;
  const rightCreated = Date.parse(right?.createdAt || "") || 0;
  if (leftCreated !== rightCreated) return leftCreated > rightCreated;
  const leftUpdated = Date.parse(left?.updatedAt || "") || 0;
  const rightUpdated = Date.parse(right?.updatedAt || "") || 0;
  if (leftUpdated !== rightUpdated) return leftUpdated > rightUpdated;
  return String(left?.id || "").localeCompare(String(right?.id || "")) > 0;
}

function mergeCoalescedSystemMessage(existing, winner) {
  const existingPriority = Number.isSafeInteger(Number(existing?.priority)) ? Number(existing.priority) : 0;
  const winnerPriority = Number.isSafeInteger(Number(winner?.priority)) ? Number(winner.priority) : 0;
  return {
    ...winner,
    priority: Math.max(existingPriority, winnerPriority),
  };
}

function inferTaskType(id) {
  const normalized = normalizeText(id).toLowerCase();
  if (normalized.startsWith("supervision:") || normalized.startsWith("checkin:")) return "supervision";
  if (normalized.startsWith("reminder:")) return "reminder";
  if (normalized.startsWith("location:")) return "location";
  if (normalized.startsWith("integration-notice:")) return "integration_notice";
  return "system";
}

function inferSendTrigger(id, taskType) {
  const normalized = normalizeText(id).toLowerCase();
  if (normalized.startsWith("checkin:")) return "checkin_poller";
  if (normalized.startsWith("supervision:")) return "scheduler";
  if (normalized.startsWith("reminder:")) return "reminder_poller";
  if (taskType === "location") return "location_trigger";
  return "system_queue";
}

function inferLegacySupervisionKey(id, dateValue, taskType) {
  if (taskType !== "supervision") return "";
  const normalized = normalizeText(id);
  const planningMatch = normalized.match(/^supervision:zhijiantime-planning:(\d{4}-\d{2}-\d{2}):/);
  if (planningMatch) return `daily_plan:${planningMatch[1]}`;
  if (normalized.startsWith("checkin:") || normalized.startsWith("supervision:random:")) {
    const parsed = Date.parse(normalizeText(dateValue));
    if (!Number.isFinite(parsed)) return "";
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date(parsed));
    const get = (type) => parts.find((part) => part.type === type)?.value || "";
    return `daily_plan:${get("year")}-${get("month")}-${get("day")}`;
  }
  return "";
}

function normalizeAttempt(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizePriority(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function inferPriority(source, taskType) {
  const normalized = normalizeText(source).toLowerCase();
  if (normalized === "conversation") return 40;
  if (normalized === "zhijiantime") return 30;
  if (normalized === "context") return 20;
  if (normalized === "system_report") return 10;
  return taskType === "supervision" ? 0 : 0;
}

function normalizeIsoTime(value) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return "";
  }
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    return "";
  }
  return new Date(parsed).toISOString();
}

function compareSystemMessages(left, right) {
  const leftTime = Date.parse(left?.createdAt || "") || 0;
  const rightTime = Date.parse(right?.createdAt || "") || 0;
  if (leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  return String(left?.id || "").localeCompare(String(right?.id || ""));
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = {
  SystemMessageQueueStore,
  normalizeSystemMessage,
  coalesceSystemMessages,
  buildSystemMessageIdentity,
};
