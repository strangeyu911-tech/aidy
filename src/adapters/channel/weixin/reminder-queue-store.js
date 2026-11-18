const { AtomicJsonStore } = require("../../../core/atomic-json-store");

// A queue of pending reminders is user-visible state: losing it means a reminder
// the user asked for never arrives. It used to be loaded with a bare
// `catch { state = { reminders: [] } }` and then written back with a plain
// `writeFileSync`, which turns one truncated write into permanent data loss:
//
//   crash mid-write -> truncated JSON -> next load() swallows the parse error and
//   reports an empty queue -> the next enqueue() saves that empty queue, and every
//   reminder that was in the file is gone with no trace.
//
// AtomicJsonStore fixes both halves: writes go through a temp file + rename so a
// crash cannot leave a truncated file, and an unreadable file is copied to
// `.corrupt-<ts>` (once per version) before anything overwrites it.
class ReminderQueueStore {
  constructor({ filePath, onCorrupt = null }) {
    this.filePath = filePath;
    this.store = new AtomicJsonStore({
      filePath,
      defaultValue: { reminders: [] },
      normalize: normalizeDocument,
      onCorrupt,
    });
    this.state = this.store.read();
  }

  load() {
    this.state = this.store.read();
    return this.state;
  }

  /** Overwrites the file with `this.state`. Prefer `enqueue`/`listDue`: this
   *  writes whatever was last loaded, which goes stale as soon as another
   *  process touches the queue. */
  save() {
    this.state = this.store.write(this.state);
  }

  enqueue(reminder) {
    const normalized = normalizeReminder(reminder);
    if (!normalized) {
      throw new Error("invalid reminder");
    }
    this.state = this.store.update((current) => ({
      reminders: [...current.reminders, normalized].sort(compareReminders),
    }));
    return normalized;
  }

  listDue(nowMs = Date.now()) {
    let due = [];
    // `updateIfChanged` keeps the polling path write-free when nothing is due:
    // this method runs on a timer, and an unconditional write per tick is both
    // disk churn and a fresh chance for a scanner to hold the file open.
    this.state = this.store.updateIfChanged((current) => {
      const pending = [];
      const collected = [];
      for (const reminder of current.reminders) {
        if (reminder.dueAtMs <= nowMs) collected.push(reminder);
        else pending.push(reminder);
      }
      // Assigned, not appended: the mutator is re-run on fresh data when the file
      // changed underneath it, and appending would report the same reminders twice.
      due = collected;
      return { reminders: pending };
    });
    return due;
  }

  peekNextDueAtMs() {
    this.load();
    const first = this.state.reminders[0];
    return Number.isFinite(first?.dueAtMs) ? first.dueAtMs : 0;
  }
}

function normalizeDocument(parsed) {
  const reminders = Array.isArray(parsed?.reminders) ? parsed.reminders : [];
  return {
    reminders: reminders
      .map(normalizeReminder)
      .filter(Boolean)
      .sort(compareReminders),
  };
}

function compareReminders(left, right) {
  return left.dueAtMs - right.dueAtMs;
}

function normalizeReminder(reminder) {
  if (!reminder || typeof reminder !== "object") {
    return null;
  }
  const id = typeof reminder.id === "string" ? reminder.id.trim() : "";
  const accountId = typeof reminder.accountId === "string" ? reminder.accountId.trim() : "";
  const senderId = typeof reminder.senderId === "string" ? reminder.senderId.trim() : "";
  const contextToken = typeof reminder.contextToken === "string" ? reminder.contextToken.trim() : "";
  const text = typeof reminder.text === "string" ? reminder.text.trim() : "";
  const dueAtMs = Number(reminder.dueAtMs);
  const createdAt = typeof reminder.createdAt === "string" ? reminder.createdAt.trim() : "";
  if (!id || !accountId || !senderId || !contextToken || !text || !Number.isFinite(dueAtMs) || dueAtMs <= 0) {
    return null;
  }
  return {
    id,
    accountId,
    senderId,
    contextToken,
    text,
    dueAtMs,
    createdAt: createdAt || new Date().toISOString(),
  };
}

module.exports = { ReminderQueueStore };
