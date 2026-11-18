/**
 * Tests for the session store's shared, atomic persistence (P0-07).
 *
 * Five runtime adapters are constructed in the same process and each used to
 * keep a private snapshot of `sessions.json`. Whichever one wrote second wrote
 * its whole snapshot back, dropping the other's new binding — so switching
 * runtime could orphan the thread pointer the previous runtime had just saved.
 * `save()` was also a bare `fs.writeFileSync`, so a crash mid-write truncated the
 * file and reset every conversation at once.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { SessionStore, resetSharedSessionStores } = require("../src/adapters/runtime/codex/session-store");

function tempFile(name = "sessions.json") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-session-store-"));
  return path.join(dir, name);
}

function readDisk(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

test.beforeEach(() => {
  // One store per path is cached for the process lifetime by design. Each test
  // uses a fresh path, but clearing keeps a stray assertion from leaking.
  resetSharedSessionStores();
});

test("two adapters writing different bindings both survive", () => {
  const filePath = tempFile();

  // Simulates the Codex adapter and the Claude Code adapter, both constructed at
  // startup from the same sessions file.
  const codex = new SessionStore({ filePath, runtimeId: "codex" });
  const claude = new SessionStore({ filePath, runtimeId: "claudecode" });

  codex.setThreadIdForWorkspace("default:acct:user", "D:/work", "thread-codex");
  claude.setThreadIdForWorkspace("default:acct:user", "D:/work", "thread-claude");

  const disk = readDisk(filePath);
  const runtimeMap = disk.bindings["default:acct:user"].threadIdByWorkspaceRootByRuntime;
  assert.equal(runtimeMap.codex["D:\\work"], "thread-codex", "the Codex pointer must not be clobbered");
  assert.equal(runtimeMap.claudecode["D:\\work"], "thread-claude", "the Claude Code pointer must be visible");
});

test("two adapters writing different fields of the same binding both survive", () => {
  const filePath = tempFile();
  const a = new SessionStore({ filePath, runtimeId: "codex" });
  const b = new SessionStore({ filePath, runtimeId: "codex" });

  // `a` is constructed first, so `b` holds a snapshot taken before `a` wrote.
  a.updateBinding("k", { accountId: "acct-1" });
  b.updateBinding("k", { senderId: "user-1" });

  const binding = readDisk(filePath).bindings.k;
  assert.equal(binding.accountId, "acct-1", "the first adapter's field must not be dropped");
  assert.equal(binding.senderId, "user-1");
});

test("a write is merged against the file, not against a stale snapshot", () => {
  const filePath = tempFile();
  const store = new SessionStore({ filePath, runtimeId: "codex" });
  store.updateBinding("k", { accountId: "acct-1" });

  // Another process (the bridge vs. the desktop app) appends a binding behind
  // our back. The next write must not erase it.
  const disk = readDisk(filePath);
  disk.bindings.external = { accountId: "acct-2", senderId: "user-2" };
  fs.writeFileSync(filePath, JSON.stringify(disk, null, 2));
  // mtime resolution on some filesystems is coarse; nudge it so the cache misses.
  const bumped = new Date(Date.now() + 5_000);
  fs.utimesSync(filePath, bumped, bumped);

  store.updateBinding("k2", { accountId: "acct-3" });

  const after = readDisk(filePath);
  assert.ok(after.bindings.external, "a binding written by another writer must survive");
  assert.ok(after.bindings.k);
  assert.ok(after.bindings.k2);
});

test("a corrupt file is preserved as .corrupt-* instead of being silently zeroed", () => {
  const filePath = tempFile();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "{ this is not json", "utf8");

  const store = new SessionStore({ filePath, runtimeId: "codex" });
  assert.deepEqual(store.listBindings(), []);

  const backups = fs.readdirSync(path.dirname(filePath)).filter((name) => name.includes(".corrupt-"));
  assert.equal(backups.length, 1, "the unreadable file must be kept for forensics");
  assert.equal(fs.readFileSync(path.join(path.dirname(filePath), backups[0]), "utf8"), "{ this is not json");
});

test("writing leaves no temporary files behind", () => {
  const filePath = tempFile();
  const store = new SessionStore({ filePath, runtimeId: "codex" });
  for (let index = 0; index < 5; index += 1) {
    store.updateBinding(`k-${index}`, { accountId: `acct-${index}` });
  }

  const leftovers = fs.readdirSync(path.dirname(filePath)).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
  assert.equal(Object.keys(readDisk(filePath).bindings).length, 5);
});

test("reads always reflect writes made through another instance", () => {
  const filePath = tempFile();
  const reader = new SessionStore({ filePath, runtimeId: "codex" });
  const writer = new SessionStore({ filePath, runtimeId: "codex" });

  assert.equal(reader.getBinding("k"), null);

  writer.updateBinding("k", { accountId: "acct-1", senderId: "user-1" });

  // No explicit reload: `state` is a projection of the shared store, so the
  // reader sees the new binding immediately. The old snapshot model required a
  // restart — or produced a stale answer forever.
  const binding = reader.getBinding("k");
  assert.ok(binding, "the reader must see the writer's binding");
  assert.equal(binding.senderId, "user-1");
});

test("the state projection is read-only, so mutations must go through the store", () => {
  const filePath = tempFile();
  const store = new SessionStore({ filePath, runtimeId: "codex" });
  store.updateBinding("k", { accountId: "acct-1" });

  const snapshot = store.state;
  snapshot.bindings.injected = { accountId: "should-not-persist" };

  assert.equal(store.getBinding("injected"), null, "mutating the projection must not affect the store");
  assert.equal(readDisk(filePath).bindings.injected, undefined);
});

test("approval state survives a second adapter's unrelated write", () => {
  const filePath = tempFile();
  const a = new SessionStore({ filePath, runtimeId: "codex" });
  const b = new SessionStore({ filePath, runtimeId: "codex" });

  a.rememberApprovalPrefixForWorkspace("D:/work", ["git", "status"]);
  b.updateBinding("other", { accountId: "acct-2" });

  const disk = readDisk(filePath);
  assert.deepEqual(disk.approvalCommandAllowlistByWorkspaceRoot["D:\\work"], [["git", "status"]]);
  assert.ok(disk.bindings.other);
});
