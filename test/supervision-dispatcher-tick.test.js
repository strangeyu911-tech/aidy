/**
 * Regression tests for the supervision scheduler loop (P0-04).
 *
 * The loop runs once per second for the lifetime of the desktop process, so the
 * two things that actually matter are:
 *
 *   - **isolation**: one checkpoint that throws must not stop the pass;
 *   - **unconditional rescheduling**: the next random check-in must be created
 *     even when the pass failed, otherwise a single permanent error means the
 *     product never spontaneously checks in again — silently.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { SupervisionDispatcher } = require("../src/desktop/supervision-dispatcher");
const { SupervisionPlanStore } = require("../src/core/supervision-plan-store");

const QUIET_HOURS = Object.freeze({ enabled: true, start: "23:00", end: "07:00" });

function makeSettings(overrides = {}) {
  return {
    desiredState: "quiet",
    quietHours: QUIET_HOURS,
    randomCheckinsEnabled: false, // keep the fake plan store small by default
    timezone: "Asia/Shanghai",
    ...overrides,
  };
}

function makeCheckpoint(id, overrides = {}) {
  return {
    id,
    canonicalTaskId: id,
    title: id,
    source: "conversation",
    dueAt: "2026-08-23T12:00:00.000Z",
    timezone: "Asia/Shanghai",
    state: "pending",
    outcome: "",
    ...overrides,
  };
}

/** Plan store double that records writes and can be told which ids must throw. */
function makePlanStore({ checkpoints = [], throwOn = new Set() } = {}) {
  const updates = [];
  const added = [];
  return {
    checkpoints,
    updates,
    added,
    list({ state } = {}) {
      return checkpoints.filter((item) => !state || item.state === state);
    },
    due() {
      return checkpoints.filter((item) => item.state === "pending");
    },
    add(checkpoint) {
      added.push(checkpoint);
      checkpoints.push({ ...checkpoint, state: "pending", outcome: "" });
      return checkpoint;
    },
    update(id, patch) {
      if (throwOn.has(id)) throw new Error(`boom:${id}`);
      updates.push({ id, patch });
      const target = checkpoints.find((item) => item.id === id);
      if (target) Object.assign(target, patch);
      return target || null;
    },
  };
}

function makeLogger() {
  const records = [];
  const push = (level) => (event, data) => records.push({ level, event, data });
  return { records, info: push("info"), warn: push("warn"), error: push("error"), debug: push("debug") };
}

function makeDispatcher({ planStore, settings, logger, intervalMs = 1_000 } = {}) {
  return new SupervisionDispatcher({
    config: { systemMessageQueueFile: "", checkinConfigFile: "", sessionsFile: "" },
    desktopStateStore: { get: () => settings },
    planStore,
    logger,
    intervalMs,
  });
}

test("quiet mode drains every due checkpoint without throwing", async () => {
  // Uses the real plan store on purpose: the original P0-04 was a vocabulary
  // mismatch inside `planStore.update()`, so a fake store that accepts any
  // outcome would make this test pass on the broken code.
  const store = new SupervisionPlanStore({
    stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-tick-quiet-")),
  });
  for (const id of ["a", "b", "c"]) {
    store.add({
      id,
      canonicalTaskId: id,
      title: id,
      source: "conversation",
      dueAt: "2026-08-23T12:00:00.000Z",
      state: "pending",
    });
  }
  const logger = makeLogger();
  const dispatcher = makeDispatcher({ planStore: store, settings: makeSettings(), logger });

  // Before the fix the first update() threw (`suppressed_quiet` was outside the
  // vocabulary), which aborted the pass and left every checkpoint pending.
  for (let pass = 0; pass < 5; pass += 1) {
    await assert.doesNotReject(dispatcher.tick(new Date("2026-08-23T12:00:00.000Z")), `tick ${pass} must not reject`);
  }

  const stored = store.list();
  assert.equal(stored.length, 3);
  for (const checkpoint of stored) {
    assert.equal(checkpoint.state, "skipped", `${checkpoint.id} must be resolved, not left pending`);
    assert.equal(checkpoint.outcome, "suppressed_quiet");
  }
  assert.deepEqual(logger.records.filter((item) => item.level === "error"), []);
});

test("a throwing checkpoint does not stop the ones after it", async () => {
  const checkpoints = [makeCheckpoint("bad"), makeCheckpoint("good")];
  const planStore = makePlanStore({ checkpoints, throwOn: new Set(["bad"]) });
  const logger = makeLogger();
  const dispatcher = makeDispatcher({ planStore, settings: makeSettings(), logger });

  await assert.doesNotReject(dispatcher.tick(new Date("2026-08-23T12:00:00.000Z")));

  assert.deepEqual(planStore.updates.map((item) => item.id), ["good"], "the healthy checkpoint must still be processed");
  const errors = logger.records.filter((item) => item.level === "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].event, "supervision.checkpoint_failed");
  assert.equal(errors[0].data.checkpointId, "bad");
});

test("rescheduling the next random check-in happens even when the pass failed", async () => {
  const checkpoints = [makeCheckpoint("bad")];
  const planStore = makePlanStore({ checkpoints, throwOn: new Set(["bad"]) });
  const logger = makeLogger();
  const settings = makeSettings({ desiredState: "running", randomCheckinsEnabled: true });
  const dispatcher = makeDispatcher({ planStore, settings, logger });

  await dispatcher.tick(new Date("2026-08-23T12:00:00.000Z")); // 20:00 Beijing, outside quiet hours

  assert.equal(planStore.added.length, 1, "ensureRandomCheckpoint must run in finally, not only on success");
  assert.equal(planStore.added[0].source, "random");
});

test("a throw inside ensureRandomCheckpoint cannot leave the scheduler pinned", async () => {
  const planStore = makePlanStore({ checkpoints: [] });
  planStore.add = () => { throw new Error("plan store is read-only"); };
  const logger = makeLogger();
  const settings = makeSettings({ desiredState: "running", randomCheckinsEnabled: true });
  const dispatcher = makeDispatcher({ planStore, settings, logger });

  await assert.doesNotReject(dispatcher.tick(new Date("2026-08-23T12:00:00.000Z")));
  assert.equal(dispatcher.dispatching, false, "dispatching must be cleared even if rescheduling throws");
  const errors = logger.records.filter((item) => item.level === "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].event, "supervision.ensure_random_failed");

  // And the next pass still runs.
  await assert.doesNotReject(dispatcher.tick(new Date("2026-08-23T12:01:00.000Z")));
});

test("repeated failures of the same checkpoint are logged once per minute, not once per tick", async () => {
  const checkpoints = [makeCheckpoint("bad")];
  const planStore = makePlanStore({ checkpoints, throwOn: new Set(["bad"]) });
  const logger = makeLogger();
  const dispatcher = makeDispatcher({ planStore, settings: makeSettings(), logger });

  const base = Date.parse("2026-08-23T12:00:00.000Z");
  for (let second = 0; second < 10; second += 1) {
    await dispatcher.tick(new Date(base + second * 1_000));
  }

  const errors = logger.records.filter((item) => item.event === "supervision.checkpoint_failed");
  assert.equal(errors.length, 1, "ten ticks within a minute must produce one log line, not ten");
});

test("the failure throttle map stays bounded", async () => {
  const checkpoints = Array.from({ length: 300 }, (_, index) => makeCheckpoint(`bad-${index}`));
  const throwOn = new Set(checkpoints.map((item) => item.id));
  const planStore = makePlanStore({ checkpoints, throwOn });
  const logger = makeLogger();
  const dispatcher = makeDispatcher({ planStore, settings: makeSettings(), logger });

  await dispatcher.tick(new Date("2026-08-23T12:00:00.000Z"));
  assert.ok(dispatcher.failureLogAt.size <= 300);
  // A second pass one minute later prunes the entries that are now stale.
  await dispatcher.tick(new Date("2026-08-23T12:01:30.000Z"));
  assert.ok(dispatcher.failureLogAt.size <= 300, "the throttle map must not grow without bound");
});
