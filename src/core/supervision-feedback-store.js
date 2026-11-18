const path = require("path");

const { AtomicJsonStore } = require("./atomic-json-store");

/**
 * The single piece of state the random check-in backoff needs: when did the user
 * last actually talk to Aidy?
 *
 * Why a separate file
 * -------------------
 * The backoff multiplier is computed in the desktop process (the scheduler),
 * but the timestamp can only be produced by the bridge process (the one that
 * receives messages). `desktop-state.json` is written by the desktop process on
 * every settings change and `sessions.json` carries conversation pointers;
 * putting a high-frequency signal in either of them would add a second writer
 * to a store that has no locking yet (P0-07). A dedicated file has exactly one
 * writer, one reader, and a two-field schema, so it cannot lose an update that
 * matters.
 *
 * Why it exists at all
 * --------------------
 * Before this, "unanswered" was inferred purely from checkpoint lifecycle:
 * a random checkpoint that reached `completed` counted as an ignored knock. But
 * the dispatcher marks `completed` the moment it enqueues, before the model has
 * decided whether to speak and long before the user might reply. So a healthy,
 * responsive user produced exactly the same history as an absent one, and the
 * multiplier climbed 1 -> 2 -> 4 -> 8 until check-ins were 2-6 hours apart.
 * The product's core promise ("it pokes me when I drift") quietly decayed the
 * longer it worked (P0-06).
 */

const DEFAULT_FEEDBACK = Object.freeze({
  schemaVersion: 1,
  lastUserReplyAt: "",
  updatedAt: "",
});

class SupervisionFeedbackStore {
  constructor({ stateDir, filePath } = {}) {
    this.store = new AtomicJsonStore({
      filePath: filePath || path.join(stateDir, "supervision-feedback.json"),
      defaultValue: DEFAULT_FEEDBACK,
      normalize: normalizeFeedback,
    });
  }

  /** ISO timestamp of the last inbound message from the owner, or "" if none. */
  getLastUserReplyAt() {
    return this.store.read().lastUserReplyAt;
  }

  /**
   * Record that the owner just spoke. Writes only when the timestamp moves
   * forward, so a burst of messages costs one write rather than one per message.
   */
  markUserReply(at = new Date()) {
    const iso = normalizeIso(at instanceof Date ? at.toISOString() : at);
    if (!iso) return this.store.read().lastUserReplyAt;
    const current = this.store.read().lastUserReplyAt;
    if (current && Date.parse(current) >= Date.parse(iso)) return current;
    this.store.update((state) => ({ ...state, lastUserReplyAt: iso, updatedAt: iso }));
    return iso;
  }
}

function normalizeFeedback(value) {
  const input = value && typeof value === "object" ? value : {};
  return {
    schemaVersion: 1,
    lastUserReplyAt: normalizeIso(input.lastUserReplyAt),
    updatedAt: normalizeIso(input.updatedAt),
  };
}

function normalizeIso(value) {
  const parsed = Date.parse(typeof value === "string" ? value.trim() : "");
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

module.exports = { SupervisionFeedbackStore, DEFAULT_FEEDBACK, normalizeFeedback };
