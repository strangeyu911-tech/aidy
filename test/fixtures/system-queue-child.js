/**
 * Child process for `test/state-store-concurrency.test.js` (queue mode).
 *
 *   node system-queue-child.js enqueue <filePath> <tag> <count>
 *   node system-queue-child.js drain   <filePath> <accountId> <rounds>
 *
 * Models the real multi-process split: the bridge and the check-in poller
 * enqueue check-ins, the desktop drains them. The drainer prints one JSON array
 * per round on stdout so the parent can check conservation:
 *
 *     everything enqueued == everything drained + what is still queued
 *
 * The seed file is large on purpose. `SystemMessageQueueStore` re-reads and
 * re-writes the whole document on every mutation, so a few hundred queued
 * messages make load and save milliseconds apart — the same window the product
 * has when the queue has backed up, which is exactly when losing a message hurts.
 */
const path = require("node:path");

const { SystemMessageQueueStore } = require(
  path.join(__dirname, "..", "..", "src", "core", "system-message-queue-store"),
);

const [mode, filePath, arg, countRaw] = process.argv.slice(2);
const count = Number.parseInt(countRaw, 10);

if (mode === "enqueue") {
  const store = new SystemMessageQueueStore({ filePath });
  for (let index = 0; index < count; index += 1) {
    store.enqueue({
      id: `${arg}-${index}`,
      accountId: "acc-1",
      senderId: "sender-1",
      workspaceRoot: "D:/CyberBoss",
      text: `并发入队 ${arg}-${index}`,
      taskType: "supervision",
      source: "concurrency-test",
      priority: 0,
      createdAt: new Date().toISOString(),
    });
  }
} else if (mode === "drain") {
  const store = new SystemMessageQueueStore({ filePath });
  const drained = [];
  for (let round = 0; round < count; round += 1) {
    for (const message of store.drainForAccount(arg)) {
      drained.push(message.id);
    }
  }
  process.stdout.write(`${JSON.stringify(drained)}\n`);
} else {
  process.stderr.write(`unknown mode: ${mode}\n`);
  process.exitCode = 2;
}
