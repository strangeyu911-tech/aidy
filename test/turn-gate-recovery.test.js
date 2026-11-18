/**
 * Tests for turn-gate expiry and stale thread recovery (P0-09).
 *
 * A turn is "in flight" according to two independent pieces of state: the turn
 * gate in `TurnGateStore` and `status === "running"` in `ThreadStateStore`. Both
 * are cleared by the runtime's terminal event. Lose that event once — a killed
 * app-server, a dropped SSE frame, a process that dies mid-turn — and neither is
 * ever cleared, so every later message is queued and never dispatched. From the
 * user's side the bot has read their message and gone silent forever.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { TurnGateStore } = require("../src/core/turn-gate-store");
const { ThreadStateStore } = require("../src/core/thread-state-store");
const { CyberbossApp } = require("../src/core/app");

const BINDING = "default:acct:user";
const WORKSPACE = "D:\\work";
const TWENTY_MINUTES_AGO = () => Date.now() - 20 * 60_000;

test("a scope that is never released stops blocking once the TTL passes", () => {
  const gate = new TurnGateStore({ turnGateTtlMs: 10 * 60_000 });
  const scopeKey = gate.begin(BINDING, WORKSPACE);
  assert.ok(scopeKey);
  assert.equal(gate.isPending(BINDING, WORKSPACE), true);

  // Pretend the turn began 20 minutes ago and nothing ever reported back.
  gate.scopeStartedAt.set(scopeKey, TWENTY_MINUTES_AGO());

  assert.equal(gate.isPending(BINDING, WORKSPACE), false, "the scope must recover without a restart");
  assert.equal(gate.pendingScopeKeys.has(scopeKey), false);
});

test("expiry reports the original scope so the host can recover it", () => {
  const events = [];
  const gate = new TurnGateStore({
    turnGateTtlMs: 10 * 60_000,
    onExpire: (info) => events.push(info),
  });
  const scopeKey = gate.begin(BINDING, WORKSPACE);
  gate.scopeStartedAt.set(scopeKey, TWENTY_MINUTES_AGO());

  gate.isPending(BINDING, WORKSPACE);

  assert.equal(events.length, 1);
  assert.equal(events[0].code, "TURN_GATE_TIMEOUT");
  assert.equal(events[0].bindingKey, BINDING);
  assert.equal(events[0].workspaceRoot, WORKSPACE);
  assert.ok(events[0].expiredAt - events[0].startedAt >= 10 * 60_000);
});

test("expiry fires once, not on every subsequent read", () => {
  let calls = 0;
  const gate = new TurnGateStore({ turnGateTtlMs: 10 * 60_000, onExpire: () => { calls += 1; } });
  const scopeKey = gate.begin(BINDING, WORKSPACE);
  gate.scopeStartedAt.set(scopeKey, TWENTY_MINUTES_AGO());

  for (let index = 0; index < 5; index += 1) {
    gate.isPending(BINDING, WORKSPACE);
  }
  assert.equal(calls, 1);
});

test("a fresh scope is never expired", () => {
  let calls = 0;
  const gate = new TurnGateStore({ turnGateTtlMs: 10 * 60_000, onExpire: () => { calls += 1; } });
  gate.begin(BINDING, WORKSPACE);

  assert.equal(gate.isPending(BINDING, WORKSPACE), true);
  assert.equal(gate.expireStale().length, 0);
  assert.equal(calls, 0);
});

test("releaseScope and releaseThread also drop the scope metadata", () => {
  const gate = new TurnGateStore({ turnGateTtlMs: 10 * 60_000 });
  const scopeKey = gate.begin(BINDING, WORKSPACE);
  gate.attachThread(scopeKey, "thread-1");
  gate.releaseThread("thread-1");
  assert.equal(gate.scopeMeta.has(scopeKey), false);
  assert.equal(gate.pendingScopeKeys.has(scopeKey), false);

  const second = gate.begin(BINDING, WORKSPACE);
  gate.scopeMeta.set(second, { bindingKey: BINDING, workspaceRoot: WORKSPACE });
  gate.releaseScope(BINDING, WORKSPACE);
  assert.equal(gate.scopeMeta.has(second), false);
});

test("expireStale sweeps every stale scope and leaves fresh ones alone", () => {
  const released = [];
  const gate = new TurnGateStore({ turnGateTtlMs: 10 * 60_000, onExpire: (info) => released.push(info.scopeKey) });
  const stale = gate.begin(BINDING, WORKSPACE);
  const fresh = gate.begin("default:acct:other", WORKSPACE);
  gate.scopeStartedAt.set(stale, TWENTY_MINUTES_AGO());

  const swept = gate.expireStale();

  assert.deepEqual(swept, [stale]);
  assert.deepEqual(released, [stale]);
  assert.equal(gate.pendingScopeKeys.has(fresh), true);
  assert.equal(gate.pendingDiagnostics().pendingCount, 1);
});

// ---------------------------------------------------------------------------
// Thread state: the second permanent "running"
// ---------------------------------------------------------------------------

test("a running thread whose events stopped is detected as stale and reset", () => {
  const store = new ThreadStateStore();
  store.applyRuntimeEvent({ type: "runtime.turn.started", payload: { threadId: "t1" } });
  assert.equal(store.getThreadState("t1").status, "running");
  assert.equal(store.isRunningStale("t1", { ttlMs: 10 * 60_000 }), false);

  // Rewind the state as if no event had arrived for 20 minutes.
  const state = store.getThreadState("t1");
  store.stateByThreadId.set("t1", { ...state, updatedAt: new Date(TWENTY_MINUTES_AGO()).toISOString() });

  assert.equal(store.isRunningStale("t1", { ttlMs: 10 * 60_000 }), true);
  assert.equal(store.resetStaleRunning("t1", { ttlMs: 10 * 60_000 }), true);
  const recovered = store.getThreadState("t1");
  assert.equal(recovered.status, "idle");
  assert.equal(recovered.lastError, "TURN_EVENT_LOST");

  // Idempotent: a second call has nothing to do.
  assert.equal(store.resetStaleRunning("t1", { ttlMs: 10 * 60_000 }), false);
});

test("a thread that was never running is not considered stale", () => {
  const store = new ThreadStateStore();
  store.applyRuntimeEvent({ type: "runtime.turn.completed", payload: { threadId: "t2" } });
  assert.equal(store.isRunningStale("t2", { ttlMs: 0 }), false);
});

test("a running state without a readable timestamp is treated as stale", () => {
  const store = new ThreadStateStore();
  store.stateByThreadId.set("t3", { threadId: "t3", status: "running", updatedAt: "" });
  assert.equal(store.isRunningStale("t3"), true);
});

// ---------------------------------------------------------------------------
// End to end: a new message must dispatch after recovery
// ---------------------------------------------------------------------------

function makeAppLike({ gate, threadStore, threadId }) {
  return {
    drainingForSwitch: false,
    turnBoundaryScopeKeys: new Set(),
    turnGateStore: gate,
    threadStateStore: threadStore,
    runtimeAdapter: {
      getSessionStore: () => ({
        getThreadIdForWorkspace: () => threadId,
      }),
    },
    logRuntimeDiagnostic: () => {},
  };
}

test("a dead turn blocks the scope, then recovers without a restart", () => {
  const gate = new TurnGateStore({ turnGateTtlMs: 10 * 60_000 });
  const threadStore = new ThreadStateStore();
  threadStore.applyRuntimeEvent({ type: "runtime.turn.started", payload: { threadId: "t1" } });
  const app = makeAppLike({ gate, threadStore, threadId: "t1" });

  // Both halves are stuck: gate pending + thread running.
  gate.begin(BINDING, WORKSPACE);
  assert.equal(
    CyberbossApp.prototype.isTurnDispatchBlocked.call(app, BINDING, WORKSPACE),
    true,
    "a live turn must block a concurrent one",
  );

  // 20 minutes pass and nothing ever reports back.
  gate.scopeStartedAt.set(
    [...gate.pendingScopeKeys][0],
    TWENTY_MINUTES_AGO(),
  );
  threadStore.stateByThreadId.set("t1", {
    ...threadStore.getThreadState("t1"),
    updatedAt: new Date(TWENTY_MINUTES_AGO()).toISOString(),
  });

  assert.equal(
    CyberbossApp.prototype.isTurnDispatchBlocked.call(app, BINDING, WORKSPACE),
    false,
    "after the TTL the scope must recover so the user's next message is not swallowed",
  );
  assert.equal(threadStore.getThreadState("t1").status, "idle");
});

test("a genuinely running turn keeps blocking even after the gate is gone", () => {
  const gate = new TurnGateStore({ turnGateTtlMs: 10 * 60_000 });
  const threadStore = new ThreadStateStore();
  threadStore.applyRuntimeEvent({ type: "runtime.turn.started", payload: { threadId: "t1" } });
  const app = makeAppLike({ gate, threadStore, threadId: "t1" });

  // Gate already expired, thread still fresh: must stay blocked. This is the
  // case where a long turn outlives the gate but is still healthy.
  assert.equal(
    CyberbossApp.prototype.isTurnDispatchBlocked.call(app, BINDING, WORKSPACE),
    true,
  );
});
