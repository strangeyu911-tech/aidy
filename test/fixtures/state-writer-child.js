/**
 * Child process for `test/state-store-concurrency.test.js` (update mode).
 *
 *   node state-writer-child.js <filePath> <tag> <count> <spinMs>
 *
 * Appends `<tag>-<index>` to `entries` through `AtomicJsonStore#update`.
 *
 * The busy-wait sits *inside* the mutator on purpose. A read-modify-write needs
 * a window between the read and the rename to lose anything, and that window is
 * microseconds in practice — wide enough to lose a check-in in the field, far too
 * narrow to reproduce on demand. Spinning inside the mutator makes the race
 * deterministic: with the lock the window is serialized and nothing is lost;
 * without it every child that read before another child wrote erases that
 * child's entry.
 */
const path = require("node:path");

const { AtomicJsonStore } = require(
  path.join(__dirname, "..", "..", "src", "core", "atomic-json-store"),
);

const [filePath, tag, countRaw, spinRaw] = process.argv.slice(2);
const count = Number.parseInt(countRaw, 10);
const spinMs = Number.parseInt(spinRaw, 10) || 0;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function spin(ms) {
  if (ms > 0) Atomics.wait(sleepBuffer, 0, 0, ms);
}

const store = new AtomicJsonStore({
  filePath,
  defaultValue: { entries: [] },
  normalize: (parsed) => ({ entries: Array.isArray(parsed?.entries) ? parsed.entries : [] }),
});

for (let index = 0; index < count; index += 1) {
  store.update((current) => {
    spin(spinMs);
    return { entries: [...current.entries, `${tag}-${index}`] };
  });
}
