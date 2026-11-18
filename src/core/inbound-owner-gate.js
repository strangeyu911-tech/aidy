const path = require("path");

const { AtomicJsonStore } = require("./atomic-json-store");

/**
 * Inbound owner gate.
 *
 * The product serves exactly one person: whoever owns the WeChat account Aidy is
 * logged into. Everything Aidy can do — read the workspace, run shell tools,
 * send files back — is scoped to that person. So "which inbound messages may
 * drive a turn" is a security boundary, not a preference.
 *
 * Before this gate existed the answer was "all of them". `classifyInboundOwnership`
 * and `normalizeInboundMessage({ owner })` were both written and both tested, but
 * the production path (`weixin/index.js` -> `normalizeIncomingMessage`) never
 * passed an owner, so that code only ever ran in tests. Combined with
 * `cyberboss_channel_send_file` accepting any absolute path and auto-approval
 * (P0-03), that made a complete exfiltration chain: anyone who could reach the
 * bot could ask it to read `~/.cyberboss/accounts/*.json` and send it back.
 *
 * Why not simply fail closed
 * -------------------------
 * `config.ownerUserId` and `config.allowedUserIds` come from environment
 * variables. A normal install has neither, and the very first message is what
 * creates the session binding that records who the user is. Refusing every
 * message until an env var is set would mean no new install can ever say hello.
 *
 * So the rule is **lock on first use, then never widen**:
 *
 *   1. `config.ownerUserId` wins outright (explicit operator intent);
 *   2. otherwise `config.allowedUserIds` (multi-user allowlist);
 *   3. otherwise a previously persisted lock for this account;
 *   4. otherwise the single sender that already has a session binding
 *      (i.e. an upgrade of an existing install — silently correct);
 *   5. otherwise, only when there is *no* binding at all, the first message is
 *      allowed and its sender is persisted as the owner.
 *
 * Step 5 is the only permissive branch, and it closes behind itself. Two or more
 * existing bindings with no lock is treated as ambiguous and refused, because at
 * that point we cannot tell the owner from a past intruder — and a wrong guess
 * here fails open forever.
 */

const NO_OWNERSHIP_SOURCES = new Set(["none", "ambiguous"]);

class InboundOwnerGate {
  constructor({ config, sessionStore, getSessionStore, stateDir, filePath, logger } = {}) {
    this.config = config;
    this.sessionStore = sessionStore;
    // The session store lives on the runtime adapter, which is created lazily
    // (`ensureRuntimeAdapter`). A getter keeps the gate constructible at app
    // startup without forcing the runtime to boot just to answer "who is this".
    this.getSessionStore = typeof getSessionStore === "function" ? getSessionStore : null;
    this.logger = logger;
    this.store = new AtomicJsonStore({
      filePath: filePath || path.join(stateDir, "inbound-owner.json"),
      defaultValue: { schemaVersion: 1, owners: {} },
      normalize: normalizeOwnerFile,
    });
  }

  /**
   * Decide whether this inbound message may drive a turn.
   *
   * Returns `{ allowed, verified, reason, ownerUserId }`. `reason` is a fixed
   * enum and never carries message content, so it is safe to log.
   */
  check({ accountId = "", senderId = "" } = {}) {
    const normalizedSenderId = normalizeText(senderId);
    const normalizedAccountId = normalizeText(accountId) || "_default";
    if (!normalizedSenderId) {
      return { allowed: false, verified: false, reason: "missing_sender", ownerUserId: "" };
    }

    const owner = this.resolveOwner(normalizedAccountId);

    if (owner.source === "ambiguous") {
      // Refuse rather than guess. Nothing has been locked yet, so the operator
      // can still resolve it by setting CYBERBOSS_OWNER_USER_ID.
      this.logger?.warn("inbound.owner_ambiguous", {
        accountId: normalizedAccountId,
        candidateCount: owner.candidates.length,
      });
      return { allowed: false, verified: false, reason: "ambiguous_bindings_requires_config", ownerUserId: "" };
    }

    if (owner.ownerUserId) {
      if (owner.allowedUserIds.length) {
        const allowed = owner.allowedUserIds.includes(normalizedSenderId);
        return {
          allowed,
          verified: true,
          reason: allowed ? "sender_matches_owner" : "sender_not_owner",
          ownerUserId: owner.ownerUserId,
        };
      }
      const allowed = normalizedSenderId === owner.ownerUserId;
      return {
        allowed,
        verified: true,
        reason: allowed ? "sender_matches_owner" : "sender_not_owner",
        ownerUserId: owner.ownerUserId,
      };
    }

    // No ownership information anywhere: this is the first message of a fresh
    // install. Lock it in so the second message is already gated.
    this.lock(normalizedAccountId, normalizedSenderId, owner.source);
    return {
      allowed: true,
      verified: false,
      reason: "owner_locked_on_first_use",
      ownerUserId: normalizedSenderId,
    };
  }

  /** Resolve who owns `accountId` without mutating anything. */
  resolveOwner(accountId) {
    const configuredOwner = normalizeText(this.config?.ownerUserId);
    if (configuredOwner) {
      return { ownerUserId: configuredOwner, allowedUserIds: [], source: "config" };
    }

    const configuredAllowed = toIdList(this.config?.allowedUserIds);
    if (configuredAllowed.length) {
      return { ownerUserId: configuredAllowed[0], allowedUserIds: configuredAllowed, source: "config" };
    }

    const locked = this.store.read().owners[accountId];
    const lockedOwner = normalizeText(locked?.ownerUserId);
    if (lockedOwner) {
      return { ownerUserId: lockedOwner, allowedUserIds: [], source: "lock" };
    }

    const bindingSenders = this.listBindingSenderIds(accountId);
    if (bindingSenders.length === 1) {
      return { ownerUserId: bindingSenders[0], allowedUserIds: [], source: "binding" };
    }
    if (bindingSenders.length > 1) {
      return { ownerUserId: "", allowedUserIds: [], source: "ambiguous", candidates: bindingSenders };
    }
    return { ownerUserId: "", allowedUserIds: [], source: "none" };
  }

  /** Persist `senderId` as the owner of `accountId`. Idempotent; never overwrites. */
  lock(accountId, senderId, source = "") {
    const normalizedAccountId = normalizeText(accountId) || "_default";
    const normalizedSenderId = normalizeText(senderId);
    if (!normalizedSenderId) return null;
    let written = null;
    this.store.update((file) => {
      const existing = normalizeText(file.owners[normalizedAccountId]?.ownerUserId);
      if (existing) {
        written = file.owners[normalizedAccountId];
        return file;
      }
      written = {
        ownerUserId: normalizedSenderId,
        lockedAt: new Date().toISOString(),
        source: normalizeText(source) || "first_use",
      };
      return { ...file, owners: { ...file.owners, [normalizedAccountId]: written } };
    });
    if (written) {
      this.logger?.info("inbound.owner_locked", {
        accountId: normalizedAccountId,
        source: written.source,
      });
    }
    return written;
  }

  listBindingSenderIds(accountId) {
    const store = this.getSessionStore ? this.getSessionStore() : this.sessionStore;
    if (!store || typeof store.getBinding !== "function") return [];
    const workspaceId = normalizeText(this.config?.workspaceId);
    const senderIds = new Set();
    for (const binding of Object.values(store.state?.bindings || {})) {
      if (normalizeText(binding?.accountId) !== accountId) continue;
      const bindingWorkspaceId = normalizeText(binding?.workspaceId);
      if (workspaceId && bindingWorkspaceId && bindingWorkspaceId !== workspaceId) continue;
      const senderId = normalizeText(binding?.senderId);
      if (senderId) senderIds.add(senderId);
    }
    return Array.from(senderIds).sort((left, right) => left.localeCompare(right));
  }
}

function normalizeOwnerFile(value) {
  const owners = value && typeof value === "object" && value.owners && typeof value.owners === "object"
    ? value.owners
    : {};
  const normalized = {};
  for (const [accountId, entry] of Object.entries(owners)) {
    const key = normalizeText(accountId) || "_default";
    const ownerUserId = normalizeText(entry?.ownerUserId);
    if (!ownerUserId) continue;
    normalized[key] = {
      ownerUserId,
      lockedAt: normalizeIso(entry?.lockedAt),
      source: normalizeText(entry?.source) || "first_use",
    };
  }
  return { schemaVersion: 1, owners: normalized };
}

function toIdList(value) {
  return Array.isArray(value) ? value.map((item) => normalizeText(item)).filter(Boolean) : [];
}

function normalizeIso(value) {
  const parsed = Date.parse(normalizeText(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { InboundOwnerGate, normalizeOwnerFile, NO_OWNERSHIP_SOURCES };
