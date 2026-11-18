/**
 * The state-file invariant (observability sweep, 2026-11-18).
 *
 * A store must never convert "I could not read the state" into "the state was
 * empty". Four of them did exactly that:
 *
 *     load()  { try { ...parse... } catch { this.state = { items: [] } } }
 *     save()  { fs.writeFileSync(this.filePath, JSON.stringify(this.state)) }
 *
 * The damage is not the failed read, it is the next write. A crash during
 * `writeFileSync` leaves truncated JSON; the next start treats that as an empty
 * queue; the next `enqueue()` saves the empty queue over the file and every
 * pending reminder / deferred reply is gone — no log line, no backup, no way to
 * know it happened.
 *
 * The rule these tests pin down, for every queue store:
 *
 *  1. a missing file is legitimately empty — no alarm, no backup;
 *  2. an unreadable file is copied aside before anything can overwrite it;
 *  3. the corruption is reported, so it shows up in the log instead of nowhere;
 *  4. writes are all-or-nothing, so the corrupt file cannot be recreated.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { AtomicJsonStore, createCorruptionReporter } = require("../src/core/atomic-json-store");
const { DeferredSystemReplyStore } = require("../src/core/deferred-system-reply-store");
const { CheckinConfigStore } = require("../src/core/checkin-config-store");
const { TimelineScreenshotQueueStore } = require("../src/core/timeline-screenshot-queue-store");
const { SystemMessageQueueStore } = require("../src/core/system-message-queue-store");
const { ReminderQueueStore } = require("../src/adapters/channel/weixin/reminder-queue-store");

const CORRUPT_BODY = '{"replies":[{"id":"a","accountId":"acc","senderId":"u","text":"半截写入"';

function tempFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-state-invariant-"));
  return path.join(dir, name);
}

function corruptCopies(filePath) {
  const dir = path.dirname(filePath);
  return fs.readdirSync(dir).filter((name) => name.startsWith(`${path.basename(filePath)}.corrupt-`));
}

function reply(id, text = "在吗") {
  const at = new Date().toISOString();
  return { id, accountId: "acc", senderId: "user", text, kind: "plain_reply", createdAt: at, failedAt: at };
}

function reminder(id, dueAtMs) {
  return { id, accountId: "acc", senderId: "user", contextToken: "ctx", text: "开会", dueAtMs };
}

function screenshotJob(id) {
  return { id, accountId: "acc", senderId: "user", outputFile: `C:\\out\\${id}.png` };
}

function systemMessage(id) {
  return { id, accountId: "acc", senderId: "user", workspaceRoot: "D:\\work", text: "该休息了" };
}

const STORES = [
  {
    name: "DeferredSystemReplyStore",
    seed: () => ({ replies: [reply("a"), reply("b")] }),
    open: ({ filePath, onCorrupt }) => new DeferredSystemReplyStore({ filePath, onCorrupt }),
    add: (store) => store.enqueue(reply("c")),
    ids: (store) => { store.load(); return store.state.replies.map((item) => item.id); },
    seededIds: ["a", "b"],
  },
  {
    name: "ReminderQueueStore",
    seed: () => ({ reminders: [reminder("a", 1_000), reminder("b", 2_000)] }),
    open: ({ filePath, onCorrupt }) => new ReminderQueueStore({ filePath, onCorrupt }),
    add: (store) => store.enqueue(reminder("c", 3_000)),
    ids: (store) => { store.load(); return store.state.reminders.map((item) => item.id); },
    seededIds: ["a", "b"],
  },
  {
    name: "TimelineScreenshotQueueStore",
    seed: () => ({ jobs: [screenshotJob("a"), screenshotJob("b")] }),
    open: ({ filePath, onCorrupt }) => new TimelineScreenshotQueueStore({ filePath, onCorrupt }),
    add: (store) => store.enqueue(screenshotJob("c")),
    ids: (store) => { store.load(); return store.state.jobs.map((item) => item.id); },
    seededIds: ["a", "b"],
  },
  {
    name: "CheckinConfigStore",
    seed: () => ({ minIntervalMs: 5 * 60_000, maxIntervalMs: 20 * 60_000, presetId: "close" }),
    open: ({ filePath, onCorrupt }) => new CheckinConfigStore({ filePath, onCorrupt }),
    // `setRange` is this store's only write path.
    add: (store) => store.setRange({ minIntervalMs: 30 * 60_000, maxIntervalMs: 90 * 60_000 }),
    ids: (store) => { store.load(); return store.state.presetId ? [store.state.presetId] : []; },
    seededIds: ["close"],
  },
  {
    // Keeps its own (already atomic) writer, so this one only gained the alarm —
    // but a file damaged by anything else still must not be silently replaced.
    name: "SystemMessageQueueStore",
    seed: () => ({ messages: [systemMessage("a"), systemMessage("b")] }),
    open: ({ filePath, onCorrupt }) => new SystemMessageQueueStore({ filePath, onCorrupt }),
    add: (store) => store.enqueue(systemMessage("c")),
    ids: (store) => { store.load(); return store.state.messages.map((item) => item.id); },
    seededIds: ["a", "b"],
  },
];

for (const spec of STORES) {
  test(`${spec.name}: a missing file is empty, silent, and creates no backup`, () => {
    const filePath = tempFile("state.json");
    const reports = [];
    const store = spec.open({ filePath, onCorrupt: (info) => reports.push(info) });

    assert.deepEqual(spec.ids(store), []);
    assert.equal(reports.length, 0, "a first run is not a corruption");
    assert.deepEqual(corruptCopies(filePath), [], "and must not leave forensic copies around");

    spec.add(store);
    assert.equal(reports.length, 0);
  });

  test(`${spec.name}: a healthy file is read as-is and never reported`, () => {
    // The other half of the invariant. An alarm that fires on valid data is worse
    // than no alarm: it trains the reader to ignore `state.corrupt`.
    const filePath = tempFile("state.json");
    fs.writeFileSync(filePath, JSON.stringify(spec.seed(), null, 2), "utf8");
    const reports = [];
    const store = spec.open({ filePath, onCorrupt: (info) => reports.push(info) });

    assert.deepEqual(spec.ids(store), spec.seededIds);
    assert.equal(reports.length, 0, "valid state must never look corrupt");
    assert.deepEqual(corruptCopies(filePath), []);
  });

  test(`${spec.name}: an unreadable file is preserved and reported, never silently reset`, () => {
    const filePath = tempFile("state.json");
    fs.writeFileSync(filePath, CORRUPT_BODY, "utf8");
    const reports = [];
    const store = spec.open({ filePath, onCorrupt: (info) => reports.push(info) });

    // The read still degrades to empty — there is nothing else it could do.
    assert.deepEqual(spec.ids(store), []);
    // But the bytes survive, and the operator is told.
    const copies = corruptCopies(filePath);
    assert.equal(copies.length, 1, "exactly one forensic copy per corrupt version");
    assert.equal(fs.readFileSync(path.join(path.dirname(filePath), copies[0]), "utf8"), CORRUPT_BODY);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].filePath, filePath);
    assert.match(reports[0].backupPath, /\.corrupt-\d+$/);
  });

  test(`${spec.name}: the first write after a corrupt read cannot destroy the old state`, () => {
    // This is the compounding failure: read fails -> empty -> enqueue -> save.
    const filePath = tempFile("state.json");
    fs.writeFileSync(filePath, CORRUPT_BODY, "utf8");
    const store = spec.open({ filePath, onCorrupt: () => {} });

    spec.add(store);

    // The live file is valid again and holds only the new entry...
    const live = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.equal(typeof live, "object");
    // ...and the old bytes are still on disk, recoverable.
    const copies = corruptCopies(filePath);
    assert.equal(copies.length, 1, "the write must not consume the forensic copy");
    assert.equal(fs.readFileSync(path.join(path.dirname(filePath), copies[0]), "utf8"), CORRUPT_BODY);
  });

  test(`${spec.name}: repeated reads of the same broken file back it up once`, () => {
    const filePath = tempFile("state.json");
    fs.writeFileSync(filePath, CORRUPT_BODY, "utf8");
    let reports = 0;
    const store = spec.open({ filePath, onCorrupt: () => { reports += 1; } });

    // Stores are read on a timer; one copy per read would fill the state dir.
    for (let i = 0; i < 20; i += 1) spec.ids(store);

    assert.equal(corruptCopies(filePath).length, 1);
    assert.equal(reports, 1, "the alarm rings once per broken version, not once per read");
  });

  test(`${spec.name}: a write leaves no temp file behind and is always valid JSON`, () => {
    const filePath = tempFile("state.json");
    const store = spec.open({ filePath, onCorrupt: () => {} });
    for (let i = 0; i < 5; i += 1) spec.add(store);

    const leftovers = fs.readdirSync(path.dirname(filePath)).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "temp files must be renamed into place, not left behind");
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(filePath, "utf8")));
  });
}

// ---------------------------------------------------------------------------
// The alarm itself
// ---------------------------------------------------------------------------

test("the corruption reporter logs the store and the backup, never the full path", () => {
  const records = [];
  const logger = { error: (event, data) => records.push({ event, data }) };

  createCorruptionReporter(logger)({
    error: new Error("Unexpected end of JSON input"),
    filePath: "C:\\Users\\someone\\AppData\\Roaming\\cyberboss\\deferred-system-replies.json",
    backupPath: "C:\\Users\\someone\\AppData\\Roaming\\cyberboss\\deferred-system-replies.json.corrupt-1790000000000",
  });

  assert.equal(records.length, 1);
  assert.equal(records[0].event, "state.corrupt");
  assert.equal(records[0].data.category, "corrupt-data");
  assert.equal(records[0].data.file, "deferred-system-replies.json");
  assert.match(records[0].data.backup, /\.corrupt-\d+$/);
  assert.match(records[0].data.reason, /JSON/);
  assert.equal(
    JSON.stringify(records[0].data).includes("someone"),
    false,
    "the user's account name must not be written into every log line",
  );
});

test("a reporter that throws cannot stop the backup or the construction", () => {
  const filePath = tempFile("state.json");
  fs.writeFileSync(filePath, CORRUPT_BODY, "utf8");

  // These stores are built during application bootstrap; a broken reporter must
  // not be able to turn a diagnostic into "Aidy does not start".
  let store;
  assert.doesNotThrow(() => {
    store = new DeferredSystemReplyStore({
      filePath,
      onCorrupt: () => { throw new Error("logger exploded"); },
    });
  });

  assert.deepEqual(store.state.replies, []);
  assert.equal(corruptCopies(filePath).length, 1, "the copy is made before the callback runs");
  assert.doesNotThrow(() => store.load(), "and later reads keep working");
});

test("updateIfChanged does not touch the file when nothing changed", () => {
  // The queue stores are polled on a timer; an unconditional write per tick is
  // disk churn and a fresh chance for a scanner to hold the file open.
  const filePath = tempFile("state.json");
  const store = new AtomicJsonStore({ filePath, defaultValue: { items: [] } });
  store.write({ items: [{ id: "a" }] });
  const before = fs.statSync(filePath).mtimeMs;
  const beforeBytes = fs.readFileSync(filePath, "utf8");

  for (let i = 0; i < 10; i += 1) store.updateIfChanged((current) => ({ items: current.items.filter((item) => item.id !== "zzz") }));

  assert.equal(fs.statSync(filePath).mtimeMs, before, "no write may happen when the result is identical");
  assert.equal(fs.readFileSync(filePath, "utf8"), beforeBytes);
});

test("updateIfChanged does write when the result differs", () => {
  const filePath = tempFile("state.json");
  const store = new AtomicJsonStore({ filePath, defaultValue: { items: [] } });
  store.write({ items: [{ id: "a" }, { id: "b" }] });

  const next = store.updateIfChanged((current) => ({ items: current.items.filter((item) => item.id !== "a") }));

  assert.deepEqual(next, { items: [{ id: "b" }] });
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")), { items: [{ id: "b" }] });
});
