/**
 * Tests for the random check-in backoff (P0-06).
 *
 * The bug this pins: `completed` is written at enqueue time, so every healthy
 * check-in looked unanswered. A user who replied within a minute of every poke
 * still saw the interval stretch 15-45min -> 30-90min -> 1-3h -> 2-6h after five
 * pokes, permanently. The product's core behaviour decayed the longer it worked.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { SupervisionDispatcher, resolveRandomBackoff } = require("../src/desktop/supervision-dispatcher");
const { SupervisionFeedbackStore } = require("../src/core/supervision-feedback-store");

const MINUTE = 60_000;
const T0 = Date.parse("2026-09-01T02:00:00.000Z");

/** A completed random checkpoint that the provider accepted at `atMs`. */
function knocked(atMs) {
  return {
    id: `random:${atMs}`,
    source: "random",
    state: "completed",
    outcome: "delivered",
    createdAt: new Date(atMs).toISOString(),
    updatedAt: new Date(atMs).toISOString(),
  };
}

test("an answered check-in never escalates, no matter how many there are", () => {
  // Ten consecutive check-ins, each answered one minute later.
  const history = [];
  let lastReplyAt = "";
  for (let index = 0; index < 10; index += 1) {
    const knockedAt = T0 + index * 20 * MINUTE;
    history.push(knocked(knockedAt));
    lastReplyAt = new Date(knockedAt + MINUTE).toISOString();

    const backoff = resolveRandomBackoff([...history], new Date(knockedAt + 2 * MINUTE), { lastUserReplyAt: lastReplyAt });
    assert.equal(backoff.multiplier, 1, `round ${index + 1} must stay at 1x when the user replies`);
    assert.ok(backoff.streak <= 1, `round ${index + 1} streak must not accumulate`);
  }
});

test("silence still escalates exactly as designed", () => {
  // No reply ever: 1x, 1x, 2x, 4x, 8x, then capped.
  const expected = [1, 1, 2, 4, 8, 8, 8];
  const history = [];
  for (let index = 0; index < expected.length; index += 1) {
    history.push(knocked(T0 + index * 20 * MINUTE));
    const backoff = resolveRandomBackoff([...history], new Date(T0 + index * 20 * MINUTE + MINUTE), { lastUserReplyAt: "" });
    assert.equal(backoff.multiplier, expected[index], `after ${index + 1} unanswered check-ins`);
  }
});

test("a single reply resets an accumulated streak", () => {
  const history = [];
  for (let index = 0; index < 6; index += 1) {
    history.push(knocked(T0 + index * 20 * MINUTE));
  }
  // Six silent check-ins: capped.
  assert.equal(
    resolveRandomBackoff(history, new Date(T0 + 200 * MINUTE), { lastUserReplyAt: "" }).multiplier,
    8,
  );

  // The user finally replies after the sixth one.
  const replyAt = new Date(T0 + 5 * 20 * MINUTE + MINUTE).toISOString();
  const afterReply = resolveRandomBackoff(history, new Date(T0 + 200 * MINUTE), { lastUserReplyAt: replyAt });
  assert.equal(afterReply.multiplier, 1, "the streak must reset to 1x after a reply");
});

test("only check-ins after the last reply count toward the streak", () => {
  // Four pokes, then a reply, then three more silent pokes.
  const history = [
    knocked(T0),
    knocked(T0 + 20 * MINUTE),
    knocked(T0 + 40 * MINUTE),
    knocked(T0 + 60 * MINUTE),
    knocked(T0 + 90 * MINUTE),
    knocked(T0 + 110 * MINUTE),
    knocked(T0 + 130 * MINUTE),
  ];
  const replyAt = new Date(T0 + 60 * MINUTE + MINUTE).toISOString();
  const backoff = resolveRandomBackoff(history, new Date(T0 + 140 * MINUTE), { lastUserReplyAt: replyAt });

  assert.equal(backoff.streak, 3, "the four pre-reply pokes were answered and must not count");
  assert.equal(backoff.multiplier, 2);
});

test("a reply that predates every checkpoint changes nothing", () => {
  const history = [knocked(T0), knocked(T0 + 20 * MINUTE), knocked(T0 + 40 * MINUTE)];
  const backoff = resolveRandomBackoff(history, new Date(T0 + 60 * MINUTE), {
    lastUserReplyAt: new Date(T0 - 24 * 60 * MINUTE).toISOString(),
  });
  assert.equal(backoff.streak, 3);
  assert.equal(backoff.multiplier, 2);
});

test("an unparseable reply timestamp degrades to the old behaviour instead of throwing", () => {
  const history = [knocked(T0), knocked(T0 + 20 * MINUTE), knocked(T0 + 40 * MINUTE)];
  for (const value of ["", "not-a-date", null, undefined]) {
    const backoff = resolveRandomBackoff(history, new Date(T0 + 60 * MINUTE), { lastUserReplyAt: value });
    assert.equal(backoff.streak, 3);
  }
});

test("the feedback store persists across instances and only moves forward", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-feedback-"));
  const filePath = path.join(dir, "supervision-feedback.json");

  const store = new SupervisionFeedbackStore({ filePath });
  assert.equal(store.getLastUserReplyAt(), "");

  store.markUserReply(new Date("2026-09-01T02:00:00.000Z"));
  assert.equal(store.getLastUserReplyAt(), "2026-09-01T02:00:00.000Z");

  // An older timestamp (an out-of-order delivery) must not move the cursor back.
  store.markUserReply(new Date("2026-08-01T02:00:00.000Z"));
  assert.equal(store.getLastUserReplyAt(), "2026-09-01T02:00:00.000Z");

  const reopened = new SupervisionFeedbackStore({ filePath });
  assert.equal(reopened.getLastUserReplyAt(), "2026-09-01T02:00:00.000Z");
});

test("the dispatcher reads the feedback store when scheduling the next check-in", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-feedback-dispatch-"));
  const feedbackFile = path.join(dir, "supervision-feedback.json");
  const feedback = new SupervisionFeedbackStore({ filePath: feedbackFile });

  // Seed six silent completed check-ins.
  const checkpoints = [];
  for (let index = 0; index < 6; index += 1) {
    checkpoints.push(knocked(T0 + index * 20 * MINUTE));
  }

  const added = [];
  const planStore = {
    list: ({ state } = {}) => checkpoints.filter((item) => !state || item.state === state),
    due: () => [],
    add: (checkpoint) => { added.push(checkpoint); return checkpoint; },
    update: () => null,
  };
  const records = [];
  const dispatcher = new SupervisionDispatcher({
    config: {
      systemMessageQueueFile: "",
      checkinConfigFile: "",
      sessionsFile: "",
      supervisionFeedbackFile: feedbackFile,
    },
    desktopStateStore: {
      get: () => ({
        desiredState: "running",
        randomCheckinsEnabled: true,
        quietHours: { enabled: false, start: "23:00", end: "07:00" },
        timezone: "Asia/Shanghai",
      }),
    },
    planStore,
    logger: { info: (event, data) => records.push({ event, data }), warn: () => {}, error: () => {}, debug: () => {} },
  });

  const now = new Date(T0 + 200 * MINUTE);
  dispatcher.ensureRandomCheckpoint(now);
  const silentLog = records.find((item) => item.event === "supervision.random_backoff");
  assert.ok(silentLog, "a capped streak must be logged");
  assert.equal(silentLog.data.multiplier, 8);

  // The user replies; the next scheduling decision must drop back to 1x, which
  // means no backoff log at all (the log only fires above 1x).
  feedback.markUserReply(new Date(T0 + 5 * 20 * MINUTE + MINUTE));
  records.length = 0;
  dispatcher.ensureRandomCheckpoint(new Date(T0 + 220 * MINUTE));
  assert.equal(records.filter((item) => item.event === "supervision.random_backoff").length, 0);
  assert.equal(added.length, 2);

  // And the delay actually shrinks: with a 1x multiplier it stays inside the
  // configured 15-45 min window instead of being multiplied by 8.
  const delayMs = Date.parse(added[1].dueAt) - (T0 + 220 * MINUTE);
  assert.ok(delayMs <= 45 * MINUTE, `delay ${delayMs}ms must stay inside the standard window`);
});
