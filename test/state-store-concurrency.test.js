/**
 * The lost-update invariant (audit item 1.5, 2026-11-18).
 *
 * Atomic rename guarantees a reader never sees half a file. It does not
 * guarantee two writers do not lose each other's work:
 *
 *   bridge   read  [m0]           ->  write [m0, m1]
 *   desktop       read [m0]                       ->  write []
 *
 * Both write complete, well-formed files. The check-in in `m1` was reported as
 * queued, then erased — no error, no log line, nothing to grep for. The same
 * shape exists across every state file this app has more than one process for:
 * the bridge, the desktop window, and the check-in poller subprocess.
 *
 * The rule these tests pin down:
 *
 *  1. 100 concurrent `update()` calls across processes lose nothing — the
 *     acceptance criterion, run against real child processes rather than
 *     simulated races, because a single Node process cannot interleave
 *     synchronous code and would make the test prove nothing;
 *  2. a lock nobody holds is reclaimed, a lock somebody holds is waited on and
 *     then refused — never stolen;
 *  3. a failed or abandoned write leaves neither a lock nor a half-written file;
 *  4. a write that bypasses the lock is detected and merged, not overwritten;
 *  5. the queue that actually is written by two processes (system messages)
 *     conserves every message across an enqueue/drain race.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  AtomicJsonStore,
  isFileLockHeldByProcess,
  withFileLock,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
} = require("../src/core/atomic-json-store");
const { SystemMessageQueueStore } = require("../src/core/system-message-queue-store");

function tempFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-state-lock-"));
  return path.join(dir, name);
}

function makeStore(filePath, extra = {}) {
  return new AtomicJsonStore({
    filePath,
    defaultValue: { entries: [] },
    normalize: (parsed) => ({ entries: Array.isArray(parsed?.entries) ? parsed.entries : [] }),
    ...extra,
  });
}

function readEntries(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8")).entries;
}

/** Runs a fixture script in its own process; resolves with its output and pid. */
function runChild(script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, "fixtures", script), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr, pid: child.pid }));
  });
}

// --- 1. the acceptance criterion -------------------------------------------

test("100 concurrent updates across 5 processes lose nothing", async () => {
  const filePath = tempFile("entries.json");
  const writers = 5;
  const perWriter = 20; // 5 x 20 = the 100 in the acceptance criterion
  const results = await Promise.all(
    Array.from({ length: writers }, (_, index) => (
      runChild("state-writer-child.js", [filePath, `w${index}`, String(perWriter), "2"])
    )),
  );

  for (const result of results) {
    assert.equal(result.code, 0, `a writer process failed: ${result.stderr}`);
  }

  const entries = readEntries(filePath);
  assert.equal(entries.length, writers * perWriter, "every update must be present exactly once");
  assert.equal(new Set(entries).size, entries.length, "no update may be applied twice");
  for (let writer = 0; writer < writers; writer += 1) {
    for (let index = 0; index < perWriter; index += 1) {
      assert.ok(entries.includes(`w${writer}-${index}`), `lost w${writer}-${index}`);
    }
  }
  // The lock is a file: leaving it behind would block every later writer.
  assert.equal(fs.existsSync(`${filePath}.lock`), false);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)).filter((name) => name.endsWith(".tmp")), []);
});

// --- 2. who may take the lock ----------------------------------------------

test("the stale window is shorter than the wait, or a crashed holder strands every later write", () => {
  // Not a style preference: a waiter only reclaims a lock by age once it is
  // older than `staleMs`, and it gives up at `timeoutMs`. If stale > timeout, a
  // lock left behind by a kill -9 is never old enough before the waiter throws,
  // so every subsequent write on that file fails for the rest of the day.
  assert.ok(
    DEFAULT_LOCK_STALE_MS < DEFAULT_LOCK_TIMEOUT_MS,
    `DEFAULT_LOCK_STALE_MS (${DEFAULT_LOCK_STALE_MS}) must be smaller than `
    + `DEFAULT_LOCK_TIMEOUT_MS (${DEFAULT_LOCK_TIMEOUT_MS})`,
  );
});

test("a lock left by a dead process is reclaimed", () => {
  const filePath = tempFile("entries.json");
  const store = makeStore(filePath);
  // 0x7fffffff cannot be a live pid: process.kill() fails with EINVAL, which the
  // liveness check treats as "gone".
  fs.writeFileSync(`${filePath}.lock`, JSON.stringify({ pid: 0x7fffffff, at: Date.now(), token: "dead" }));

  const next = store.update((current) => ({ entries: [...current.entries, "after-stale"] }));

  assert.deepEqual(next.entries, ["after-stale"]);
  assert.equal(fs.existsSync(`${filePath}.lock`), false);
});

test("a lock older than the stale window is reclaimed even if the pid looks alive", () => {
  const filePath = tempFile("entries.json");
  const store = makeStore(filePath);
  // A recycled pid: the process exists but is not the one that took the lock.
  fs.writeFileSync(`${filePath}.lock`, JSON.stringify({ pid: process.ppid, at: Date.now() - 60000, token: "old" }));

  const next = store.update((current) => ({ entries: [...current.entries, "reclaimed"] }));

  assert.deepEqual(next.entries, ["reclaimed"]);
});

test("a lock held by a live process times out instead of being stolen", () => {
  const filePath = tempFile("entries.json");
  const store = makeStore(filePath, { lockTimeoutMs: 150 });
  const lockPath = `${filePath}.lock`;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now(), token: "held" }));

  assert.throws(
    () => store.update((current) => ({ entries: [...current.entries, "must-not-land"] })),
    (error) => error.code === "STATE_LOCK_TIMEOUT",
  );
  assert.equal(fs.existsSync(lockPath), true, "a live lock must never be deleted");
  assert.equal(fs.existsSync(filePath), false, "nothing may be written without the lock");
  fs.rmSync(lockPath, { force: true });
});

test("write() takes the same lock as update()", () => {
  const filePath = tempFile("entries.json");
  const store = makeStore(filePath, { lockTimeoutMs: 150 });
  const lockPath = `${filePath}.lock`;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now(), token: "held" }));

  assert.throws(() => store.write({ entries: ["x"] }), (error) => error.code === "STATE_LOCK_TIMEOUT");
  fs.rmSync(lockPath, { force: true });
});

// --- 3. the lock always gets released --------------------------------------

test("a mutator that throws releases the lock and leaves the file untouched", () => {
  const filePath = tempFile("entries.json");
  const store = makeStore(filePath);
  store.update((current) => ({ entries: [...current.entries, "first"] }));
  const before = fs.readFileSync(filePath, "utf8");

  assert.throws(() => store.update(() => { throw new Error("boom"); }), /boom/);

  assert.equal(fs.readFileSync(filePath, "utf8"), before);
  assert.equal(fs.existsSync(`${filePath}.lock`), false);
  assert.equal(isFileLockHeldByProcess(filePath), false);
  store.update((current) => ({ entries: [...current.entries, "second"] }));
  assert.deepEqual(readEntries(filePath), ["first", "second"]);
});

test("a mutator that writes the same store again is refused, not replayed", () => {
  const filePath = tempFile("entries.json");
  const store = makeStore(filePath, { lockTimeoutMs: 200 });

  assert.throws(
    () => store.update((current) => {
      store.update((inner) => ({ entries: [...inner.entries, "nested"] }));
      return { entries: [...current.entries, "outer"] };
    }),
    (error) => error.code === "STATE_NESTED_WRITE",
  );
  assert.equal(fs.existsSync(`${filePath}.lock`), false);
  assert.equal(isFileLockHeldByProcess(filePath), false);
});

test("an update from inside withFileLock is allowed and does not deadlock", () => {
  const filePath = tempFile("entries.json");
  const store = makeStore(filePath, { lockTimeoutMs: 200 });

  const next = withFileLock(filePath, () => store.update((current) => ({ entries: [...current.entries, "inner"] })));

  assert.deepEqual(next.entries, ["inner"]);
  assert.equal(fs.existsSync(`${filePath}.lock`), false);
});

// --- 4. a writer that ignores the lock is detected, not overwritten ---------

test("a write from outside the lock is picked up instead of overwritten", () => {
  const filePath = tempFile("entries.json");
  const store = makeStore(filePath);
  store.update((current) => ({ entries: [...current.entries, "seed"] }));

  let interfered = false;
  const next = store.update((current) => {
    if (!interfered) {
      interfered = true;
      // Models the writers the lock cannot see: an older build, a hand edit, a
      // second copy of this module in another process that never took the lock.
      fs.writeFileSync(filePath, JSON.stringify({ entries: [...current.entries, "external"] }, null, 2), "utf8");
    }
    return { entries: [...current.entries, "mine"] };
  });

  assert.equal(interfered, true);
  assert.deepEqual(next.entries, ["seed", "external", "mine"]);
  assert.deepEqual(readEntries(filePath), ["seed", "external", "mine"]);
});

// --- 5. the queue that really is written by two processes -------------------

test("enqueue and drain from separate processes conserve every message", async () => {
  const filePath = tempFile("system-messages.json");
  const accountId = "acc-1";
  const seedCount = 800;
  const seed = {
    messages: Array.from({ length: seedCount }, (_, index) => ({
      id: `seed-${index}`,
      accountId,
      senderId: "sender-1",
      workspaceRoot: "D:/CyberBoss",
      text: `已排队 ${index}`,
      taskType: "supervision",
      source: "concurrency-test",
      priority: 0,
      createdAt: new Date(Date.UTC(2026, 10, 18, 0, 0, 0, index)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 10, 18, 0, 0, 0, index)).toISOString(),
      dueAt: "",
      supervisionKey: `seed:${index}`,
      sendTrigger: "scheduler",
      attempt: 0,
      nextAttemptAt: "",
      lastErrorCode: "",
    })),
  };
  fs.writeFileSync(filePath, JSON.stringify(seed, null, 2), "utf8");

  const writers = 4;
  const perWriter = 10;
  const drainRounds = 40;
  const [drainResult, ...writerResults] = await Promise.all([
    runChild("system-queue-child.js", ["drain", filePath, accountId, String(drainRounds)]),
    ...Array.from({ length: writers }, (_, index) => (
      runChild("system-queue-child.js", ["enqueue", filePath, `t${index}`, String(perWriter)])
    )),
  ]);

  for (const result of [...writerResults, drainResult]) {
    assert.equal(result.code, 0, `a queue process failed: ${result.stderr}`);
  }

  const drained = new Set(JSON.parse(drainResult.stdout.trim() || "[]"));
  const remaining = new SystemMessageQueueStore({ filePath }).state.messages.map((message) => message.id);
  const enqueued = Array.from({ length: writers }, (_, writer) => (
    Array.from({ length: perWriter }, (_, index) => `t${writer}-${index}`)
  )).flat();

  for (const id of enqueued) {
    assert.ok(
      drained.has(id) || remaining.includes(id),
      `${id} was enqueued and then lost: neither drained nor still queued`,
    );
  }
  // Nothing invented either: every drained id was either seeded or enqueued.
  const known = new Set([...seed.messages.map((message) => message.id), ...enqueued]);
  for (const id of drained) assert.ok(known.has(id), `drained an id nobody enqueued: ${id}`);
  assert.equal(fs.existsSync(`${filePath}.lock`), false);
});
