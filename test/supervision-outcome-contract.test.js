/**
 * Contract test for the supervision `outcome` vocabulary.
 *
 * Why this file exists
 * -------------------
 * `outcome` is written by three producers (supervision-policy, the desktop
 * dispatcher, the control center) and read by two consumers (the plan store and
 * the renderer). Before `src/core/supervision-outcomes.js` the three producers
 * each had their own idea of the legal set, and the store threw on anything it
 * did not recognise. Because the dispatcher ticks on a 1s interval and did not
 * catch per-item errors, that mismatch turned into "every checkpoint stalls
 * forever inside quiet hours" (P0-04) plus "cancel reminder fails 100% of the
 * time" (P0-05).
 *
 * This test pins the contract from both ends:
 *   1. the vocabulary and the label map agree with each other;
 *   2. every outcome any producer can emit is writable through the store;
 *   3. the copy inlined in the sandboxed renderer matches this vocabulary;
 *   4. the source of each producer mentions no outcome outside the vocabulary.
 *
 * (4) is the one that catches a future branch added without touching the
 * vocabulary — a runtime assertion cannot see code that has not run yet.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  SUPERVISION_OUTCOMES,
  SUPERVISION_OUTCOME_LABELS,
  isWritableOutcome,
  describeOutcome,
} = require("../src/core/supervision-outcomes");
const { SupervisionPlanStore } = require("../src/core/supervision-plan-store");
const { resolveDueCheckpointAction } = require("../src/core/supervision-policy");

const REPO_ROOT = path.join(__dirname, "..");

function makeStore() {
  return new SupervisionPlanStore({
    stateDir: fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-outcome-contract-")),
  });
}

function addCheckpoint(store, overrides = {}) {
  return store.add({
    id: overrides.id || "c1",
    canonicalTaskId: overrides.canonicalTaskId || overrides.id || "c1",
    title: "t",
    source: overrides.source || "conversation",
    dueAt: overrides.dueAt || "2026-08-23T12:20:00.000Z",
    state: overrides.state || "pending",
    outcome: overrides.outcome || "",
    ...overrides,
  });
}

test("vocabulary and label map describe exactly the same set", () => {
  const vocabulary = [...SUPERVISION_OUTCOMES].sort();
  const labelled = Object.keys(SUPERVISION_OUTCOME_LABELS).sort();
  assert.deepEqual(labelled, vocabulary);

  for (const outcome of SUPERVISION_OUTCOMES) {
    const label = SUPERVISION_OUTCOME_LABELS[outcome];
    assert.equal(typeof label, "string", `missing label for ${JSON.stringify(outcome)}`);
    assert.notEqual(label, "", `empty label for ${JSON.stringify(outcome)}`);
  }
  // Sanity: the empty outcome is the "no record yet" sentinel and must be the
  // only value whose label is a fallback rather than a description of an event.
  assert.equal(SUPERVISION_OUTCOME_LABELS[""], "已记录");
});

test("every outcome produced by supervision-policy is writable through the store", () => {
  // Quiet hours default to 23:00-07:00 Asia/Shanghai. Beijing time is UTC+8, so
  // 23:30 local is 15:30Z, 06:00 local is 22:00Z and 12:00 local is 04:00Z.
  const quietNow = "2026-08-22T15:30:00.000Z"; // 23:30 local, inside the window
  const awakeNow = "2026-08-23T04:00:00.000Z"; // 12:00 local, outside the window
  const staleNow = "2026-08-22T22:00:00.000Z"; // 06:00 next day, 7h after staleDue
  const staleDue = "2026-08-22T15:00:00.000Z"; // 23:00 local, inside the window
  const freshQuietDue = "2026-08-22T15:00:00.000Z"; // 30min before quietNow

  const cases = [
    // shape guards
    { name: "no checkpoint", checkpoint: null, now: awakeNow },
    { name: "already completed", checkpoint: { state: "completed" }, now: awakeNow },
    // desiredState overrides
    { name: "stopped", checkpoint: { state: "pending" }, desiredState: "stopped", now: awakeNow },
    { name: "quiet + random", checkpoint: { state: "pending", source: "random" }, desiredState: "quiet", now: awakeNow },
    { name: "quiet + conversation", checkpoint: { state: "pending", source: "conversation" }, desiredState: "quiet", now: awakeNow },
    // quiet-hours staleness (checked before the exempt shortcut)
    { name: "stale quiet + random", checkpoint: { state: "pending", source: "random", dueAt: staleDue }, now: staleNow },
    { name: "stale quiet + conversation", checkpoint: { state: "pending", source: "conversation", dueAt: staleDue }, now: staleNow },
    // explicit exemption inside quiet hours
    {
      name: "exempt inside quiet hours",
      checkpoint: { state: "pending", source: "conversation", dueAt: freshQuietDue, exemptQuietHours: true },
      now: quietNow,
    },
    // quiet hours, not exempt
    { name: "random inside quiet hours", checkpoint: { state: "pending", source: "random", dueAt: freshQuietDue }, now: quietNow },
    { name: "conversation inside quiet hours", checkpoint: { state: "pending", source: "conversation", dueAt: freshQuietDue }, now: quietNow },
    // normal path
    { name: "awake dispatch", checkpoint: { state: "pending", source: "conversation", dueAt: "2026-08-23T03:59:00.000Z" }, now: awakeNow },
    // quiet hours disabled: the window is not consulted at all
    {
      name: "quiet hours disabled",
      checkpoint: { state: "pending", source: "conversation", dueAt: freshQuietDue },
      now: quietNow,
      quietHours: { enabled: false, start: "23:00", end: "07:00" },
    },
  ];

  const seen = new Map();
  for (const item of cases) {
    const decision = resolveDueCheckpointAction({
      desiredState: item.desiredState || "running",
      checkpoint: item.checkpoint,
      now: new Date(item.now),
      timeZone: "Asia/Shanghai",
      quietHours: item.quietHours,
    });
    assert.equal(typeof decision.outcome, "string", `${item.name}: outcome must be a string`);
    assert.ok(
      isWritableOutcome(decision.outcome),
      `${item.name}: policy emitted ${JSON.stringify(decision.outcome)}, which the store would refuse`,
    );
    seen.set(decision.outcome, (seen.get(decision.outcome) || []).concat(item.name));
  }

  // Guard against the matrix silently losing coverage of a branch.
  for (const required of ["not_pending", "service_stopped", "suppressed_quiet", "stale_quiet_hours", "deferred_quiet_hours", "suppressed_quiet_hours", "queued"]) {
    assert.ok(seen.has(required), `matrix no longer exercises outcome ${required}; update the cases above`);
  }

  // And the real store accepts each one.
  const store = makeStore();
  addCheckpoint(store, { id: "writable" });
  for (const outcome of SUPERVISION_OUTCOMES) {
    if (!outcome) continue;
    assert.doesNotThrow(() => store.update("writable", { state: "skipped", outcome }), `store rejected ${outcome}`);
    assert.equal(store.list()[0].outcome, outcome);
  }
});

test("unknown outcomes are still refused, and legacy values survive a read", () => {
  const store = makeStore();
  addCheckpoint(store, { id: "guarded" });
  assert.throws(
    () => store.update("guarded", { outcome: "user_denied_arrangement" }),
    /unsupported supervision outcome/,
  );

  // A file written before the vocabulary was closed must round-trip verbatim.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-outcome-legacy-"));
  const filePath = path.join(dir, "supervision-plan.json");
  fs.writeFileSync(filePath, JSON.stringify({
    schemaVersion: 1,
    checkpoints: [{
      id: "legacy",
      canonicalTaskId: "legacy",
      title: "t",
      source: "conversation",
      dueAt: "2026-08-23T12:20:00.000Z",
      state: "skipped",
      outcome: "user_denied_arrangement",
    }],
  }, null, 2));
  const legacyStore = new SupervisionPlanStore({ filePath });
  assert.equal(legacyStore.list()[0].outcome, "user_denied_arrangement");
  // describeOutcome must not crash on it, and must fall back to the raw value.
  assert.equal(describeOutcome("user_denied_arrangement"), "user_denied_arrangement");
  assert.equal(describeOutcome(""), "已记录");
  assert.equal(describeOutcome(undefined), "已记录");
});

test("renderer copy of the label map matches the vocabulary exactly", () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, "src/desktop/renderer/renderer.js"), "utf8");
  const match = source.match(/const OUTCOME_LABELS = Object\.freeze\(\{([\s\S]*?)\n\}\);/);
  assert.ok(match, "OUTCOME_LABELS literal not found in renderer.js");

  // The renderer is sandboxed (contextIsolation + sandbox: true), so it cannot
  // require core modules and preload cannot either. Parsing the literal is the
  // only way to keep a single source of truth without introducing a bundler.
  const rendererLabels = new Function(`return {${match[1]}\n};`)();

  assert.deepEqual(
    Object.keys(rendererLabels).sort(),
    Object.keys(SUPERVISION_OUTCOME_LABELS).sort(),
    "renderer OUTCOME_LABELS keys drifted from supervision-outcomes.js",
  );
  for (const [outcome, label] of Object.entries(SUPERVISION_OUTCOME_LABELS)) {
    assert.equal(rendererLabels[outcome], label, `label mismatch for ${JSON.stringify(outcome)}`);
  }
});

test("no producer mentions an outcome outside the vocabulary", () => {
  // Scans the writing sites, not the runtime. This is what fails when someone
  // adds a `return { action, outcome: "..." }` branch and forgets the store.
  const producers = [
    "src/core/supervision-policy.js",
    "src/core/supervision-plan-store.js",
    "src/desktop/supervision-dispatcher.js",
    "src/desktop/main.js",
    "src/desktop/renderer/renderer.js",
    "src/integrations/zhijiantime/daily-supervisor.js",
    "src/integrations/zhijiantime/sync-service.js",
  ];
  const offenders = [];
  for (const relative of producers) {
    const source = fs.readFileSync(path.join(REPO_ROOT, relative), "utf8");
    // `outcome: "x"` object properties and `outcome: decision.outcome` style
    // passthroughs are both fine; only string literals are checked.
    for (const match of source.matchAll(/outcome:\s*"([^"]*)"/g)) {
      const value = match[1];
      if (!isWritableOutcome(value)) offenders.push(`${relative}: ${JSON.stringify(value)}`);
    }
  }
  assert.deepEqual(offenders, [], `producers emit outcomes the store would refuse:\n${offenders.join("\n")}`);
});

test("describeOutcome falls back to the raw value for unlabelled legacy strings", () => {
  assert.equal(describeOutcome("queued"), "已交给艾迪");
  assert.equal(describeOutcome("cancelled_by_user"), "用户已取消");
  assert.equal(describeOutcome("  queued  "), "已交给艾迪");
  assert.equal(describeOutcome("something_new"), "something_new");
});
