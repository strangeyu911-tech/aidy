const crypto = require("node:crypto");
const { sanitizeProtocolLeakText } = require("../adapters/runtime/codex/protocol-leak-monitor");
const {
  createActionEvidenceLedger,
  enforceActionClaimReply,
  normalizeActionRequest,
  recordRuntimeToolEvent,
  finalizeActionEvidence,
} = require("../adapters/runtime/shared/action-evidence");
const { OutboundMessageBoundary } = require("./outbound-message-boundary");

class StreamDelivery {
  constructor({ channelAdapter, sessionStore, runtimeId = "", logger, onDeferredSystemReply, onSystemReplyDelivered, systemReplyRetryScheduleMs, sameTokenRetryDelayMs }) {
    this.channelAdapter = channelAdapter;
    this.outboundBoundary = new OutboundMessageBoundary({ channelAdapter });
    this.sessionStore = sessionStore;
    this.runtimeId = normalizeRuntimeId(runtimeId);
    this.logger = logger;
    this.systemReplyPolicy = createSystemReplyPolicy(this.runtimeId);
    this.onDeferredSystemReply = typeof onDeferredSystemReply === "function" ? onDeferredSystemReply : null;
    this.onSystemReplyDelivered = typeof onSystemReplyDelivered === "function" ? onSystemReplyDelivered : null;
    this.systemReplyRetryScheduleMs = Array.isArray(systemReplyRetryScheduleMs) && systemReplyRetryScheduleMs.length
      ? systemReplyRetryScheduleMs.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value >= 0)
      : [1_500, 2_500, 4_000, 6_000];
    this.sameTokenRetryDelayMs = Number.isFinite(sameTokenRetryDelayMs) && sameTokenRetryDelayMs >= 0
      ? sameTokenRetryDelayMs
      : 800;
    this.replyTargetByBindingKey = new Map();
    this.replyTargetByTurnKey = new Map();
    this.replyTargetQueueByThreadId = new Map();
    this.deferredReplyPrefixByBindingKey = new Map();
    this.stateByRunKey = new Map();
    this.runSequence = 0;
  }

  setReplyTarget(bindingKey, target) {
    if (!bindingKey || !target?.userId || !target?.contextToken) {
      return;
    }
    this.replyTargetByBindingKey.set(bindingKey, {
      userId: String(target.userId).trim(),
      contextToken: String(target.contextToken).trim(),
      provider: normalizeText(target.provider),
    });
  }

  /**
   * The last known delivery target for a binding, or null.
   *
   * Exists so recovery paths can reach the chat that a dead turn was talking to —
   * specifically, to switch off a typing indicator that will otherwise stay on
   * until the WeChat client times it out.
   */
  getReplyTargetForBinding(bindingKey) {
    const target = this.replyTargetByBindingKey.get(normalizeText(bindingKey));
    return target ? { ...target } : null;
  }

  queueReplyTargetForThread(threadId, target) {
    const normalizedThreadId = normalizeText(threadId);
    const normalizedTarget = normalizeReplyTarget(target);
    if (!normalizedThreadId || !normalizedTarget) {
      return;
    }
    const queue = this.replyTargetQueueByThreadId.get(normalizedThreadId) || [];
    queue.push(normalizedTarget);
    this.replyTargetQueueByThreadId.set(normalizedThreadId, queue);
    this.bindQueuedReplyTargetsToActiveThreadRuns(normalizedThreadId);
  }

  bindReplyTargetForTurn({ threadId = "", turnId = "", target = null } = {}) {
    const normalizedThreadId = normalizeText(threadId);
    const normalizedTurnId = normalizeText(turnId);
    const normalizedTarget = normalizeReplyTarget(target);
    if (!normalizedThreadId || !normalizedTurnId || !normalizedTarget) {
      this.queueReplyTargetForThread(normalizedThreadId, target);
      return;
    }

    const runKey = buildRunKey(normalizedThreadId, normalizedTurnId);
    this.replyTargetByTurnKey.set(runKey, normalizedTarget);
    const activeState = this.stateByRunKey.get(runKey);
    if (activeState) {
      this.applyThreadReplyTarget(activeState, normalizedTarget);
    }
  }

  setDeferredReplyPrefix(bindingKey, text) {
    const normalizedBindingKey = normalizeText(bindingKey);
    const normalizedText = trimOuterBlankLines(normalizeLineEndings(text));
    if (!normalizedBindingKey || !normalizedText) {
      return;
    }
    this.deferredReplyPrefixByBindingKey.set(normalizedBindingKey, normalizedText);
  }

  resolveReplyTargetForRun({ threadId = "", turnId = "" } = {}) {
    const normalizedThreadId = normalizeText(threadId);
    const normalizedTurnId = normalizeText(turnId);
    if (!normalizedThreadId) {
      return null;
    }

    const runKey = buildRunKey(normalizedThreadId, normalizedTurnId);
    const state = this.stateByRunKey.get(runKey);
    if (state?.replyTarget) {
      return normalizeReplyTarget(state.replyTarget);
    }

    const exactTurnTarget = this.replyTargetByTurnKey.get(runKey);
    if (exactTurnTarget) {
      return normalizeReplyTarget(exactTurnTarget);
    }

    const queuedTargets = this.replyTargetQueueByThreadId.get(normalizedThreadId);
    if (Array.isArray(queuedTargets) && queuedTargets.length > 0) {
      return normalizeReplyTarget(queuedTargets[0]);
    }

    const linked = this.sessionStore.findBindingForThreadId(normalizedThreadId);
    if (!linked?.bindingKey) {
      return null;
    }
    return normalizeReplyTarget(this.replyTargetByBindingKey.get(linked.bindingKey));
  }

  async handleRuntimeEvent(event, { checkin = false } = {}) {
    const threadId = normalizeText(event?.payload?.threadId);
    const turnId = normalizeText(event?.payload?.turnId);
    if (!threadId) {
      return;
    }

    switch (event.type) {
      case "runtime.turn.started": {
        const state = this.ensureRunState(threadId, turnId);
        state.turnId = turnId || state.turnId;
        this.captureTurnCorrelation(state, event.payload);
        state.actionRequest = normalizeActionRequest(event.payload?.actionRequest);
        state.actionEvidenceLedger = createActionEvidenceLedger(state.actionRequest);
        state.startedAt = state.startedAt || Date.now();
        this.attachReplyTarget(state);
        return;
      }
      case "runtime.tool.started":
      case "runtime.tool.completed": {
        const state = this.ensureRunState(threadId, turnId);
        recordRuntimeToolEvent(state.actionEvidenceLedger, event);
        return;
      }
      case "runtime.reply.delta": {
        const state = this.ensureRunState(threadId, turnId);
        this.captureTurnCorrelation(state, event.payload);
        this.upsertItem(state, {
          itemId: normalizeText(event.payload.itemId) || `item-${state.itemOrder.length + 1}`,
          text: normalizeLineEndings(event.payload.text),
          completed: false,
        });
        return;
      }
      case "runtime.reply.completed": {
        const state = this.ensureRunState(threadId, turnId);
        this.captureTurnCorrelation(state, event.payload);
        this.upsertItem(state, {
          itemId: normalizeText(event.payload.itemId) || `item-${state.itemOrder.length + 1}`,
          text: normalizeLineEndings(event.payload.text),
          completed: true,
        });
        if (!state.actionRequest.requiresEvidence) {
          await this.flush(state, { force: false });
        }
        return;
      }
      case "runtime.turn.completed": {
        const state = this.ensureRunState(threadId, turnId);
        state.turnId = turnId || state.turnId;
        this.captureTurnCorrelation(state, event.payload);
        state.actionEvidence = event.payload?.actionEvidence || finalizeActionEvidence(state.actionEvidenceLedger, state.actionRequest);
        this.captureTurnCompletionText(state, event.payload.text);
        state.checkin = checkin;
        await this.flush(state, { force: true });
        this.disposeRunState(state.runKey);
        return state.systemOutcome;
      }
      case "runtime.turn.failed": {
        const state = this.ensureRunState(threadId, turnId);
        this.captureTurnCorrelation(state, event.payload);
        this.logReplySkipped(state, "runtime_failed", "runtime.turn.failed");
        this.disposeRunState(buildRunKey(threadId, turnId));
        return;
      }
      default:
        return;
    }
  }

  ensureRunState(threadId, turnId = "") {
    const runKey = buildRunKey(threadId, turnId);
    const existing = this.stateByRunKey.get(runKey);
    if (existing) {
      return existing;
    }

    const created = {
      runKey,
      threadId,
      bindingKey: "",
      replyTarget: null,
      deferredReplyPrefix: "",
      actionRequest: normalizeActionRequest(null),
      actionEvidenceLedger: createActionEvidenceLedger(),
      actionEvidence: null,
      turnId: normalizeText(turnId),
      turnCorrelation: "",
      startedAt: Date.now(),
      itemOrder: [],
      items: new Map(),
      sentItemIds: new Set(),
      sendChain: Promise.resolve(),
      flushPromise: null,
      sequence: this.runSequence += 1,
      threadReplyTargetAttached: false,
    };
    this.stateByRunKey.set(runKey, created);
    this.attachReplyTarget(created);
    return created;
  }

  attachReplyTarget(state) {
    if (!state.threadReplyTargetAttached && state.turnId) {
      const exactTurnTarget = this.replyTargetByTurnKey.get(buildRunKey(state.threadId, state.turnId)) || null;
      if (exactTurnTarget) {
        this.applyThreadReplyTarget(state, exactTurnTarget);
      }
    }
    if (!state.threadReplyTargetAttached) {
      const threadTarget = this.consumeQueuedReplyTarget(state.threadId);
      if (threadTarget) {
        this.applyThreadReplyTarget(state, threadTarget);
      }
    }
    const linked = this.sessionStore.findBindingForThreadId(state.threadId);
    if (!linked?.bindingKey) {
      return;
    }
    state.bindingKey = linked.bindingKey;
    if (!state.replyTarget) {
      const target = this.replyTargetByBindingKey.get(linked.bindingKey);
      state.replyTarget = target;
    }
  }

  /**
   * A deferred system reply is only ever prepended to a *user* reply, so it is
   * adopted lazily on the plain-reply path instead of at attach time. Proactive
   * turns now share the user's binding key (route A), and adopting at attach
   * time let a proactive turn swallow the batch: the batch is already drained
   * from the store when the prefix is set, so consuming it there loses it.
   */
  adoptBindingDeferredPrefix(state) {
    if (state.deferredReplyPrefix || !state.bindingKey) {
      return;
    }
    const prefix = this.deferredReplyPrefixByBindingKey.get(state.bindingKey) || "";
    if (!prefix) {
      return;
    }
    state.deferredReplyPrefix = prefix;
    this.deferredReplyPrefixByBindingKey.delete(state.bindingKey);
  }

  captureTurnCompletionText(state, text) {
    const normalized = trimOuterBlankLines(normalizeLineEndings(text));
    if (!normalized || state.itemOrder.length > 0) {
      return;
    }
    this.upsertItem(state, {
      itemId: `result-${state.turnId || state.threadId}`,
      text: normalized,
      completed: true,
    });
  }

  upsertItem(state, { itemId, text, completed }) {
    if (!text) {
      return;
    }
    if (!state.items.has(itemId)) {
      state.itemOrder.push(itemId);
      state.items.set(itemId, {
        currentText: "",
        completedText: "",
        completed: false,
      });
    }

    const current = state.items.get(itemId);
    if (completed) {
      current.currentText = text;
      current.completedText = text;
      current.completed = true;
      return;
    }

    current.currentText = appendStreamingText(current.currentText, text);
  }

  setItemText(state, itemId, text, completed) {
    if (!text) {
      return;
    }
    if (!state.items.has(itemId)) {
      state.itemOrder.push(itemId);
      state.items.set(itemId, {
        currentText: "",
        completedText: "",
        completed: false,
      });
    }

    const current = state.items.get(itemId);
    current.currentText = text;
    if (completed) {
      current.completedText = text;
    }
    current.completed = Boolean(completed);
  }

  async flush(state, { force }) {
    const previous = state.flushPromise || Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(() => this.flushNow(state, { force }));
    const tracked = current.finally(() => {
      const latestState = this.stateByRunKey.get(state.runKey);
      if (latestState && latestState.flushPromise === tracked) {
        latestState.flushPromise = null;
      }
    });
    state.flushPromise = tracked;
    await tracked;
  }

  async flushNow(state, { force }) {
    if (!state.replyTarget) {
      this.logReplySkipped(state, "missing_target", "reply_dispatch");
      return;
    }

    if (state.replyTarget.provider === "system") {
      await this.flushSystemReply(state, { force });
      return;
    }

    this.adoptBindingDeferredPrefix(state);

    const pendingDeliveries = collectPendingReplyDeliveries(state, { force });
    if (!pendingDeliveries.length) {
      this.logReplySkipped(state, state.itemOrder.length ? "empty_after_filter" : "empty_reply", "reply_dispatch");
      return;
    }

    const usableDeliveries = pendingDeliveries.filter((delivery) => delivery?.kind === "plain" || delivery?.kind === "action");
    if (usableDeliveries.length) {
      const replyText = usableDeliveries.map(buildDeliveryPreviewText).join("\n\n");
      this.logDiagnostic("reply.prepared", {
        ...this.stateDiagnosticContext(state),
        replyPresent: true,
        charLength: replyText.length,
        byteLength: Buffer.byteLength(replyText, "utf8"),
        channel: normalizeText(state.replyTarget.provider) || "unknown",
        targetFingerprint: fingerprintIdentifier(state.replyTarget.userId),
        messageCount: usableDeliveries.length,
      });
    }
    for (const delivery of pendingDeliveries.filter((item) => item?.kind === "silent" || item?.kind === "invalid_action")) {
      this.logReplySkipped(state, delivery.kind === "silent" ? "silent" : normalizeSuppressionReason(delivery.reason), "reply_filter");
    }

    if (usableDeliveries.length) {
      this.logDiagnostic("sender.enqueued", {
        ...this.stateDiagnosticContext(state),
        channel: normalizeText(state.replyTarget.provider) || "unknown",
        targetFingerprint: fingerprintIdentifier(state.replyTarget.userId),
        messageCount: usableDeliveries.length,
      });
    }
    state.sendChain = state.sendChain.then(async () => {
      for (let index = 0; index < pendingDeliveries.length; index += 1) {
        const delivery = pendingDeliveries[index];
        await this.sendReplyDelivery(state, delivery, {
          prependDeferredPrefix: index === 0 && Boolean(state.deferredReplyPrefix),
        });
        state.sentItemIds.add(delivery.itemId);
        if (index === 0 && state.deferredReplyPrefix) {
          state.deferredReplyPrefix = "";
        }
      }
    }).catch((error) => {
      const failedDelivery = pendingDeliveries[0];
      const failedText = buildDeliveryPreviewText(failedDelivery);
      void this.deferSystemReply(state, buildEffectiveReplyText(state.deferredReplyPrefix, failedText), error, "plain_reply");
      console.error(`[cyberboss] failed to deliver reply thread=${state.threadId}: ${error.message}`);
    });

    await state.sendChain;
  }

  async flushSystemReply(state, { force }) {
    if (!force) {
      return;
    }

    const replyText = buildReplyText(state, { completedOnly: false });
    state.systemOutcome = "send_failed";
    const resolved = resolveSystemReplyDelivery(replyText, this.systemReplyPolicy);
    if (resolved.kind === "silent") {
      state.systemOutcome = "silent";
      this.markAllItemsSent(state);
      this.logReplySkipped(state, "silent", "system_reply");
      return;
    }

    if (resolved.kind !== "send_message") {
      state.systemOutcome = "invalid_reply";
      this.logReplySkipped(state, normalizeSuppressionReason(resolved.reason), "system_reply");
      return;
    }
    const guardedMessage = enforceActionClaimReply(resolved.message, {
      actionRequest: state.actionRequest,
      actionEvidence: state.actionEvidence || finalizeActionEvidence(state.actionEvidenceLedger, state.actionRequest),
    });

    this.logDiagnostic("reply.prepared", {
      ...this.stateDiagnosticContext(state),
      replyPresent: true,
      charLength: guardedMessage.length,
      byteLength: Buffer.byteLength(guardedMessage, "utf8"),
      channel: normalizeText(state.replyTarget.provider) || "unknown",
      targetFingerprint: fingerprintIdentifier(state.replyTarget.userId),
      messageCount: 1,
    });
    this.logDiagnostic("sender.enqueued", {
      ...this.stateDiagnosticContext(state),
      channel: normalizeText(state.replyTarget.provider) || "unknown",
      targetFingerprint: fingerprintIdentifier(state.replyTarget.userId),
      messageCount: 1,
    });

    state.sendChain = state.sendChain.then(async () => {
      await this.sendSystemReply(state, guardedMessage);
      this.markAllItemsSent(state);
    }).catch(() => {
      this.logDiagnostic("system.delivery_failed", { ...this.stateDiagnosticContext(state), outcome: state.systemOutcome });
    });

    await state.sendChain;
  }

  async sendReplyDelivery(state, delivery, { prependDeferredPrefix = false } = {}) {
    if (!delivery || !state.replyTarget) {
      return;
    }

    if (delivery.kind === "silent") {
      return;
    }

    if (delivery.kind === "invalid_action") {
      console.error(
        `[cyberboss] invalid structured action item thread=${state.threadId} reason=${delivery.reason} preview=${JSON.stringify((delivery.sourceText || "").slice(0, 160))}`
      );
      return;
    }

    const baseText = delivery.kind === "action" ? delivery.message : delivery.text;
    if (!baseText) {
      return;
    }

    const payload = {
      userId: state.replyTarget.userId,
      text: prependDeferredPrefix ? buildEffectiveReplyText(state.deferredReplyPrefix, baseText) : baseText,
      contextToken: state.replyTarget.contextToken,
    };
    if (prependDeferredPrefix) {
      payload.preserveBlock = true;
    }
    await this.sendTextWithRetry(state, payload, { kind: "plain_reply", deliveryKey: `${state.runKey}:${delivery.itemId}` });
  }

  async sendSystemReply(state, text) {
    const initialTarget = state.replyTarget;
    const payload = {
      userId: initialTarget.userId,
      text,
      contextToken: initialTarget.contextToken,
    };
    await this.sendTextWithRetry(state, payload, { kind: "system_reply", deliveryKey: `${state.runKey}:system` });
  }

  async sendTextWithRetry(state, payload, { kind, deliveryKey = "" }) {
    const initialTarget = state.replyTarget;
    let attempt = 0;
    const send = async (target, retry = false) => {
      attempt += 1;
      const startedAt = Date.now();
      const base = {
        ...this.stateDiagnosticContext(state),
        channel: normalizeText(target.provider) || "unknown",
        targetFingerprint: fingerprintIdentifier(target.userId),
        attempt,
        retry,
        dedupeKeyFingerprint: fingerprintIdentifier(deliveryKey || state.runKey),
      };
      this.logDiagnostic("sender.started", base);
      try {
        const result = await this.outboundBoundary.send(toFinalAssistantEnvelope({ ...payload, userId: target.userId, contextToken: target.contextToken }, kind));
        this.logDiagnostic("sender.succeeded", {
          ...base,
          latencyMs: Date.now() - startedAt,
          apiStatus: summarizeProviderResult(result),
          ...(providerMessageFingerprint(result) ? { providerMessageIdFingerprint: providerMessageFingerprint(result) } : {}),
        });
        return result;
      } catch (error) {
        this.logDiagnostic("sender.failed", {
          ...base,
          latencyMs: Date.now() - startedAt,
          failureClass: normalizeText(error?.name) || "Error",
          failureCode: normalizeText(error?.code) || normalizeNumericCode(error?.ret) || normalizeNumericCode(error?.errcode) || (/^[A-Z_]{3,40}$/.test(error?.cause?.code) && error.cause.code) || "SEND_FAILED",
          httpStatus: Number.isInteger(error?.httpStatus) ? error.httpStatus : null,
          apiStatus: summarizeProviderResult(error),
        });
        throw error;
      }
    };
    try {
      await send(initialTarget);
      this.notifySystemReplyDelivered(state, payload.text, kind, initialTarget);
      return;
    } catch (error) {
      let retryTarget = error?.sentChunks > 0 ? null : this.resolveRetriableReplyTarget(initialTarget, error);
      // Only retry a pre-connect failure for the first chunk. A lost response
      // could mean the provider already accepted the message.
      if (!retryTarget && state.checkin && error?.sentChunks === 0
          && ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(error?.cause?.code)) {
        await new Promise(resolve => setTimeout(resolve, this.sameTokenRetryDelayMs));
        retryTarget = initialTarget;
      }
      if (state.checkin && isSystemReplyContextFailure(error)) state.systemOutcome = "context_expired";
      if (!retryTarget) {
        const deferred = await this.deferSystemReply(state, payload.text, error, kind);
        if (deferred) {
          return;
        }
        throw error;
      }
      try {
        await send(retryTarget, true);
        state.replyTarget = retryTarget;
        if (state.bindingKey) {
          this.replyTargetByBindingKey.set(state.bindingKey, {
            userId: retryTarget.userId,
            contextToken: retryTarget.contextToken,
            provider: retryTarget.provider,
          });
        }
        this.notifySystemReplyDelivered(state, payload.text, kind, retryTarget);
      } catch (retryError) {
        if (state.checkin) state.systemOutcome = isSystemReplyContextFailure(retryError) ? "context_expired" : "send_failed";
        const deferred = await this.deferSystemReply(state, payload.text, retryError, kind);
        if (deferred) {
          return;
        }
        throw retryError;
      }
    }
  }

  /**
   * Fires only after the provider accepted the message. A reply that was
   * deferred for a later context token never reaches this point, so the
   * delivery log can never claim a message the user has not seen.
   */
  notifySystemReplyDelivered(state, text, kind, target) {
    if (kind !== "system_reply") {
      return;
    }
    state.systemOutcome = "delivered";
    try {
      this.onSystemReplyDelivered?.({
        threadId: normalizeText(state?.threadId),
        userId: normalizeText(target?.userId) || normalizeText(state?.replyTarget?.userId),
        text: normalizeText(text),
        kind,
      });
    } catch (error) {
      // Delivery logging must never affect the send path.
      console.warn(`[cyberboss] system reply delivery log failed: ${error?.message || error}`);
    }
  }

  captureTurnCorrelation(state, payload) {
    const correlation = normalizeText(payload?.turnCorrelation);
    if (correlation) state.turnCorrelation = correlation;
  }

  stateDiagnosticContext(state) {
    return {
      turnCorrelation: normalizeText(state?.turnCorrelation),
      runtimeId: this.runtimeId,
      sessionIdFingerprint: fingerprintIdentifier(state?.threadId),
      turnIdFingerprint: fingerprintIdentifier(state?.turnId),
    };
  }

  logReplySkipped(state, reason, stage) {
    this.logDiagnostic("reply.skipped", {
      ...this.stateDiagnosticContext(state),
      replyPresent: false,
      reason: normalizeSuppressionReason(reason),
      stage: normalizeText(stage) || "reply_dispatch",
    });
  }

  logDiagnostic(event, data) {
    try { this.logger?.info?.(event, data); } catch { /* diagnostics must not affect delivery */ }
  }

  async deferSystemReply(state, text, error, kind = "plain_reply") {
    // A stale check-in must never prefix a later conversation.
    if (state.checkin) return false;
    if (typeof this.onDeferredSystemReply !== "function") {
      return false;
    }
    // Previously this only deferred on a context-token failure (ret=-2), so a
    // generic transport failure fell through to `throw` and the message was
    // lost with nothing but a log line. Eleven of the twelve `sender.failed`
    // events in the live bridge log are exactly that shape (channel=system,
    // SEND_FAILED, apiStatus all null), which is why proactive messages
    // vanished without the UI reporting anything. Anything not explicitly
    // permanent is now worth retrying later.
    if (!isDeferrableSystemReplyFailure(error)) {
      return false;
    }
    const target = state?.replyTarget || {};
    if (!target.userId || !text) {
      return false;
    }
    try {
      await this.onDeferredSystemReply({
        threadId: state.threadId,
        userId: target.userId,
        text,
        error,
        kind,
      });
      console.warn(
        `[cyberboss] deferred system reply until the next inbound message thread=${state.threadId} user=${target.userId}`
      );
      return true;
    } catch (deferError) {
      console.error(`[cyberboss] failed to defer system reply thread=${state.threadId}: ${deferError.message}`);
      return false;
    }
  }

  resolveRetriableReplyTarget(currentTarget, error) {
    if (!isSystemReplyContextFailure(error)) {
      return null;
    }
    if (!currentTarget?.userId) {
      return null;
    }
    if (typeof this.channelAdapter.getKnownContextTokens !== "function") {
      return null;
    }
    const tokens = this.channelAdapter.getKnownContextTokens();
    const refreshedContextToken = normalizeText(tokens?.[currentTarget.userId]);
    if (!refreshedContextToken || refreshedContextToken === currentTarget.contextToken) {
      return null;
    }
    return {
      userId: currentTarget.userId,
      contextToken: refreshedContextToken,
      provider: currentTarget.provider,
    };
  }

  disposeRunState(runKey) {
    const normalizedRunKey = normalizeText(runKey);
    if (!normalizedRunKey) {
      return;
    }
    this.replyTargetByTurnKey.delete(normalizedRunKey);
    this.stateByRunKey.delete(normalizedRunKey);
  }

  bindQueuedReplyTargetsToActiveThreadRuns(threadId) {
    const queue = this.replyTargetQueueByThreadId.get(threadId);
    if (!Array.isArray(queue) || !queue.length) {
      return;
    }
    const states = [...this.stateByRunKey.values()]
      .filter((state) => state.threadId === threadId && !state.threadReplyTargetAttached)
      .sort((left, right) => left.sequence - right.sequence);
    for (const state of states) {
      const nextTarget = queue.shift();
      if (!nextTarget) {
        break;
      }
      this.applyThreadReplyTarget(state, nextTarget);
    }
    if (queue.length) {
      this.replyTargetQueueByThreadId.set(threadId, queue);
      return;
    }
    this.replyTargetQueueByThreadId.delete(threadId);
  }

  consumeQueuedReplyTarget(threadId) {
    const queue = this.replyTargetQueueByThreadId.get(threadId);
    if (!Array.isArray(queue) || !queue.length) {
      return null;
    }
    const target = queue.shift() || null;
    if (queue.length) {
      this.replyTargetQueueByThreadId.set(threadId, queue);
    } else {
      this.replyTargetQueueByThreadId.delete(threadId);
    }
    return target;
  }

  applyThreadReplyTarget(state, target) {
    state.replyTarget = {
      userId: target.userId,
      contextToken: target.contextToken,
      provider: target.provider,
    };
    state.threadReplyTargetAttached = true;
  }

  markAllItemsSent(state) {
    for (const itemId of state.itemOrder) {
      state.sentItemIds.add(itemId);
    }
  }
}

function buildRunKey(threadId, turnId = "") {
  const normalizedThreadId = normalizeText(threadId);
  const normalizedTurnId = normalizeText(turnId);
  return normalizedTurnId
    ? `${normalizedThreadId}:${normalizedTurnId}`
    : `${normalizedThreadId}:pending`;
}

function buildReplyText(state, { completedOnly }) {
  const parts = [];
  for (const itemId of state.itemOrder) {
    const item = state.items.get(itemId);
    if (!item) {
      continue;
    }

    const sourceText = completedOnly
      ? (item.completed ? item.completedText : "")
      : (item.completed ? item.completedText : item.currentText);
    const normalized = trimOuterBlankLines(sourceText);
    if (normalized) {
      parts.push(normalized);
    }
  }
  return parts.join("\n\n");
}

function collectPendingReplyDeliveries(state, { force }) {
  const pending = [];
  for (const itemId of state.itemOrder) {
    if (state.sentItemIds.has(itemId)) {
      continue;
    }
    const item = state.items.get(itemId);
    if (!item) {
      continue;
    }
    const sourceText = enforceActionClaimReply(resolvePlainReplySourceText(item, force), {
      actionRequest: state.actionRequest,
      actionEvidence: state.actionEvidence || finalizeActionEvidence(state.actionEvidenceLedger, state.actionRequest),
    });
    if (!sourceText) {
      continue;
    }
    const structuredAction = classifyReplyItemSourceText(sourceText);
    if (structuredAction) {
      pending.push(buildActionDelivery(itemId, sourceText, structuredAction));
      continue;
    }
    const plainText = markdownToPlainText(sourceText);
    const sanitizedText = sanitizeReplyText(plainText);
    if (!sanitizedText) {
      continue;
    }
    pending.push({ itemId, kind: "plain", text: sanitizedText });
  }
  return pending;
}

function resolvePlainReplySourceText(item, force) {
  if (!item || typeof item !== "object") {
    return "";
  }
  if (item.completed) {
    return trimOuterBlankLines(item.completedText || item.currentText || "");
  }
  if (!force) {
    return "";
  }
  return trimOuterBlankLines(item.currentText || "");
}

function buildEffectiveReplyText(deferredPrefix, replyText) {
  const prefix = trimOuterBlankLines(normalizeLineEndings(deferredPrefix));
  const body = trimOuterBlankLines(normalizeLineEndings(replyText));
  if (prefix && body) {
    return `${prefix}\n\n${body}`;
  }
  return prefix || body;
}

function toFinalAssistantEnvelope(payload, kind) {
  return {
    audience: "user",
    kind: "assistant.final",
    source: kind === "system_reply" ? "system.action" : "runtime.reply",
    userId: payload.userId,
    text: payload.text,
    contextToken: payload.contextToken,
    preserveBlock: payload.preserveBlock === true,
  };
}

function markdownToPlainText(text) {
  let result = normalizeLineEndings(text);
  result = result.replace(/```([^\n]*)\n?([\s\S]*?)```/g, (_, language, code) => {
    const label = String(language || "").trim();
    const body = indentBlock(String(code || ""));
    return label ? `\n${label}:\n${body}\n` : `\nCode:\n${body}\n`;
  });
  result = result.replace(/```([^\n]*)\n?([\s\S]*)$/g, (_, language, code) => {
    const label = String(language || "").trim();
    const body = indentBlock(String(code || ""));
    return label ? `\n${label}:\n${body}\n` : `\nCode:\n${body}\n`;
  });
  result = result.replace(/!\[[^\]]*]\([^)]*\)/g, "");
  result = result.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  result = result.replace(/`([^`]+)`/g, "$1");
  result = result.replace(/^#{1,6}\s*(.+)$/gm, "$1");
  result = result.replace(/\*\*([^*]+)\*\*/g, "$1");
  result = result.replace(/\*([^*]+)\*/g, "$1");
  result = result.replace(/^>\s?/gm, "> ");
  result = result.replace(/^\|[\s:|-]+\|$/gm, "");
  result = result.replace(/^\|(.+)\|$/gm, (_, inner) =>
    String(inner || "").split("|").map((cell) => cell.trim()).join("  ")
  );
  result = result.replace(/\n{3,}/g, "\n\n");
  return trimOuterBlankLines(result);
}

function appendStreamingText(current, next) {
  const base = String(current || "");
  const incoming = String(next || "");
  if (!incoming) {
    return base;
  }
  if (!base) {
    return incoming;
  }
  if (base.endsWith(incoming)) {
    return base;
  }
  if (incoming.startsWith(base)) {
    return incoming;
  }

  const maxOverlap = Math.min(base.length, incoming.length);
  for (let size = maxOverlap; size > 0; size -= 1) {
    if (base.slice(-size) === incoming.slice(0, size)) {
      return `${base}${incoming.slice(size)}`;
    }
  }

  return `${base}${incoming}`;
}

function indentBlock(text) {
  const normalized = trimOuterBlankLines(normalizeLineEndings(text));
  if (!normalized) {
    return "";
  }
  return normalized.split("\n").map((line) => `    ${line}`).join("\n");
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function fingerprintIdentifier(value) {
  const normalized = normalizeText(value);
  return normalized
    ? `sha256:${crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16)}`
    : "";
}

function normalizeSuppressionReason(value) {
  const normalized = normalizeText(value).toLowerCase();
  if (!normalized) return "unspecified";
  if (normalized.includes("empty")) return "empty_reply";
  if (normalized.includes("silent")) return "silent";
  if (normalized.includes("unsupported")) return "unsupported_action";
  if (normalized.includes("unsafe")) return "policy_filter";
  if (normalized.includes("missing") && normalized.includes("target")) return "missing_target";
  if (normalized === "runtime_failed") return "runtime_failed";
  if (normalized === "empty_after_filter") return "empty_after_filter";
  return "other";
}

function normalizeNumericCode(value) {
  if (value === undefined || value === null || value === "") return "";
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : String(value).slice(0, 80);
}

function summarizeProviderResult(value) {
  const source = value && typeof value === "object" ? value : {};
  const ret = normalizeNumericCode(source.ret);
  const errcode = normalizeNumericCode(source.errcode);
  const rpcCode = errcode !== "" && errcode !== 0 ? errcode : ret !== "" ? ret : errcode;
  return {
    rpcCode: rpcCode === "" ? null : rpcCode,
    rpcSuccess: rpcCode === "" ? null : Number(rpcCode) === 0,
  };
}

function providerMessageFingerprint(value) {
  const source = value && typeof value === "object" ? value : {};
  const candidates = [
    source.msg_id,
    source.message_id,
    source.messageId,
    source.id,
    source.msg?.msg_id,
    source.message?.id,
  ];
  const identifier = candidates.find((candidate) => typeof candidate === "string" || typeof candidate === "number");
  return identifier === undefined || identifier === null || String(identifier).trim() === ""
    ? ""
    : fingerprintIdentifier(String(identifier));
}

function normalizeReplyTarget(target) {
  if (!target?.userId || !target?.contextToken) {
    return null;
  }
  return {
    userId: String(target.userId).trim(),
    contextToken: String(target.contextToken).trim(),
    provider: normalizeText(target.provider),
  };
}

function normalizeLineEndings(value) {
  return String(value || "").replace(/\r\n/g, "\n");
}

function trimOuterBlankLines(text) {
  return String(text || "")
    .replace(/^\s*\n+/g, "")
    .replace(/\n+\s*$/g, "");
}

function sanitizeReplyText(plainReplyText) {
  const normalized = normalizeLineEndings(String(plainReplyText || ""));
  if (!normalized) {
    return "";
  }
  const protocolSanitized = sanitizeProtocolLeakText(normalized);
  return trimOuterBlankLines(protocolSanitized.text || "");
}

function resolveSystemReplyDelivery(replyText, policy = createSystemReplyPolicy("")) {
  const normalized = normalizeLineEndings(String(replyText || "")).trim();
  if (!normalized) {
    return { kind: "invalid", reason: "final reply is empty" };
  }

  const source = normalizeSystemReplySource(normalized);
  if (source.requiresStructuredAction || source.text.startsWith("{")) {
    return resolveSystemReplyAction(source.text);
  }

  if (!policy.allowPlainTextSendMessage) {
    return { kind: "invalid", reason: "final reply is not a JSON object" };
  }

  return resolvePlainTextSystemReply(source.text, policy);
}

function resolveSystemReplyAction(candidate) {
  const parsed = tryParseJson(candidate);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    return { kind: "invalid", reason: "final reply is not a JSON object" };
  }

  const action = normalizeSystemActionName(parsed.action || parsed.cyberboss_action);
  if (action === "silent") {
    return { kind: "silent" };
  }
  if (action !== "send_message") {
    return { kind: "invalid", reason: "unsupported action" };
  }

  const message = sanitizeProtocolLeakText(normalizeLineEndings(String(parsed.message || parsed.text || ""))).text.trim();
  if (!message) {
    return { kind: "invalid", reason: "send_message requires a non-empty message" };
  }

  return { kind: "send_message", message };
}

function normalizeSystemReplySource(replyText) {
  const normalized = normalizeLineEndings(String(replyText || "")).trim();
  const unfenced = unwrapJsonCodeFence(normalized);
  if (unfenced) {
    return {
      text: unfenced.replace(/^json\s*:\s*/i, "").trim(),
      requiresStructuredAction: true,
    };
  }
  const strippedJsonPrefix = normalized.replace(/^json\s*:\s*/i, "").trim();
  return {
    text: strippedJsonPrefix,
    requiresStructuredAction: strippedJsonPrefix !== normalized,
  };
}

function resolvePlainTextSystemReply(replyText, policy) {
  const message = sanitizePlainTextSystemReply(replyText, policy);
  if (!message) {
    return { kind: "invalid", reason: "plain text system reply is unsafe" };
  }
  return { kind: "send_message", message };
}

function sanitizePlainTextSystemReply(replyText, policy) {
  const normalized = trimOuterBlankLines(normalizeLineEndings(replyText));
  if (!normalized) {
    return "";
  }
  if (normalized.length > policy.maxPlainTextLength) {
    return "";
  }
  if (normalized.split("\n").length > policy.maxPlainTextLines) {
    return "";
  }
  if (containsPlainTextSystemHazard(normalized)) {
    return "";
  }
  return sanitizeReplyText(normalized);
}

function containsPlainTextSystemHazard(text) {
  const normalized = normalizeLineEndings(String(text || "")).trim();
  if (!normalized) {
    return true;
  }
  return /```/.test(normalized)
    || /^\s*[\[{]/.test(normalized)
    || /(?:^|\n)\s*(?:analysis|commentary|final)\s+to=/i.test(normalized)
    || /\b(?:tool_use|tool_result|function_call|mcp__|exec_command|apply_patch|read_mcp_resource)\b/i.test(normalized)
    || /(?:^|\n)\s*(?:\{|\[).*"(?:action|cyberboss_action|tool|toolName|tool_name)"\s*:/i.test(normalized);
}

function createSystemReplyPolicy(runtimeId) {
  const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
  /*
   * System/check-in turns are intentionally stricter than normal WeChat replies.
   * The stable protocol is one JSON action object: {"action":"silent"} or
   * {"action":"send_message","message":"..."}. JSON may be wrapped in a pure
   * ```json fence or prefixed with "json:" because those are presentation
   * wrappers around the same object, not alternate meanings.
   *
   * Codex must stay JSON-only: its streaming item protocol has historically been
   * able to expose tool/protocol fragments as assistant text, so plain system
   * text is not trusted. Claude Code is different in this bridge: tool use,
   * thinking, and assistant text are non-deliverable events, and WeChat receives
   * only the final result event. For claudecode only, a short natural final text
   * with no code fence, JSON/action fragment, tool marker, or protocol marker is
   * treated as send_message so random check-ins do not disappear when the model
   * forgets the JSON wrapper.
   */
  return {
    runtimeId: normalizedRuntimeId,
    allowPlainTextSendMessage: normalizedRuntimeId === "claudecode",
    maxPlainTextLength: 280,
    maxPlainTextLines: 3,
  };
}

function classifyReplyItemSourceText(replyText) {
  const normalized = normalizeLineEndings(String(replyText || "")).trim();
  if (!normalized) {
    return null;
  }
  const unfenced = unwrapJsonCodeFence(normalized) || normalized;
  const stripped = unfenced.replace(/^json\s*:\s*/i, "").trim();
  const candidate = extractSystemActionJsonCandidate(stripped) || (stripped.startsWith("{") ? stripped : "");
  if (!candidate) {
    return null;
  }
  if (candidate !== stripped) {
    return null;
  }
  return resolveSystemReplyAction(candidate);
}

function unwrapJsonCodeFence(text) {
  const match = String(text || "").trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? String(match[1] || "").trim() : "";
}

function buildActionDelivery(itemId, sourceText, action) {
  if (!action || typeof action !== "object") {
    return null;
  }
  if (action.kind === "silent") {
    return { itemId, kind: "silent", sourceText };
  }
  if (action.kind === "send_message") {
    return { itemId, kind: "action", sourceText, message: action.message };
  }
  return {
    itemId,
    kind: "invalid_action",
    sourceText,
    reason: action.reason || "invalid structured action",
  };
}

function buildDeliveryPreviewText(delivery) {
  if (!delivery || typeof delivery !== "object") {
    return "";
  }
  if (delivery.kind === "action") {
    return delivery.message || "";
  }
  if (delivery.kind === "plain") {
    return delivery.text || "";
  }
  return "";
}

function normalizeSystemActionName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
}

function normalizeRuntimeId(value) {
  return String(value || "").trim().toLowerCase();
}

function tryParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function extractSystemActionJsonCandidate(text) {
  const normalized = normalizeLineEndings(String(text || "")).trim();
  if (!normalized || !normalized.endsWith("}")) {
    return "";
  }
  if (normalized.startsWith("{")) {
    return normalized;
  }
  for (let index = normalized.lastIndexOf("{"); index >= 0; index = normalized.lastIndexOf("{", index - 1)) {
    const candidate = normalized.slice(index).trim();
    if (!candidate.startsWith("{") || !candidate.endsWith("}")) {
      continue;
    }
    const parsed = tryParseJson(candidate);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
      continue;
    }
    if ("action" in parsed || "cyberboss_action" in parsed) {
      return candidate;
    }
  }
  return "";
}

function isSystemReplyContextFailure(error) {
  const message = String(error?.message || "");
  const ret = normalizeNumericErrorCode(error?.ret);
  const errcode = normalizeNumericErrorCode(error?.errcode);
  return ret === -2
    || errcode === -2
    || message.includes("sendMessage ret=-2")
    || message.includes("errcode=-2");
}

/**
 * Permanent failures are the only ones worth dropping. Everything else —
 * including a bare transport error with no numeric code at all — is deferred
 * so a later turn can try again.
 *
 * Deliberately conservative: when in doubt, defer. A message that is retried
 * and succeeds is strictly better than one that is silently discarded, and the
 * deferred queue already caps its own growth.
 */
const PERMANENT_SEND_FAILURE_CODES = new Set([
  "WEIXIN_INVALID_TARGET",
  "WEIXIN_ACCOUNT_UNAVAILABLE",
  "WEIXIN_CONTENT_REJECTED",
  "INVALID_CREDENTIALS",
  "UNSUPPORTED_TARGET",
]);

function isDeferrableSystemReplyFailure(error) {
  const code = normalizeText(error?.code);
  if (code && PERMANENT_SEND_FAILURE_CODES.has(code)) {
    return false;
  }
  const ret = normalizeNumericErrorCode(error?.ret);
  const errcode = normalizeNumericErrorCode(error?.errcode);
  // Known permanent numeric codes: -1 is a generic upstream rejection that a
  // retry will reproduce; anything else is assumed transient.
  if (ret === -1 || errcode === -1) {
    return false;
  }
  return true;
}

function normalizeNumericErrorCode(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

module.exports = { StreamDelivery };
