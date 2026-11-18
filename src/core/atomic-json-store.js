const fs = require("fs");
const path = require("path");

// ---------------------------------------------------------------------------
// Cross-process write locking
// ---------------------------------------------------------------------------
//
// Atomic rename stops a reader from seeing half a file. It does not stop two
// processes from losing each other's work: bridge enqueues a check-in (read
// [m0] -> [m0, m1]) while the desktop drains the queue (read [m0] -> []), and
// whichever renames second erases the other's change. The message was reported
// as queued and simply never arrives — no error, no log, nothing to grep for.
//
// So the lock is a property of the *state file*, not of a class: the bridge's
// `AtomicJsonStore`, the desktop's `SystemMessageQueueStore` and the check-in
// poller's subprocess all contend on the same `<file>.lock`.

// A critical section here is a read, a mutate and a rename of a file measured in
// kilobytes — sub-millisecond. Both numbers are therefore absurdly generous, and
// their *order* is what matters: `STALE` must be smaller than `TIMEOUT`, or a
// lock left behind by a crashed process is never old enough to be reclaimed
// before the waiter gives up, and every later write fails for the rest of the
// day.
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_LOCK_STALE_MS = 2000;
const LOCK_RETRY_MIN_MS = 4;
const LOCK_RETRY_MAX_MS = 40;
// How many times a read-modify-write may restart when the file changed under it
// (a writer that bypassed the lock, a hand edit, a mis-classified stale lock).
const MAX_CAS_ATTEMPTS = 5;

// `Atomics.wait` on a `SharedArrayBuffer` is the only way to sleep synchronously
// in Node without burning a core. Measured at 122.9 ms for a 120 ms request.
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

// Lock paths held by *this* process, mapped to a re-entrancy depth. A mutator
// that writes to the same file again must not wait for a lock only it can
// release — that is a self-deadlock, and the wait timeout is its only fuse.
const heldLocks = new Map();

// Files whose mutator is running right now. Distinct from `heldLocks` on
// purpose: re-entering the *lock* is legitimate (a caller may hold the lock and
// then call `update`), but re-entering a *mutator* is not — see `nestedWriteError`.
const mutatingFiles = new Set();

function sleepSync(ms) {
  const delay = Number(ms);
  if (!Number.isFinite(delay) || delay <= 0) return;
  Atomics.wait(sleepBuffer, 0, 0, delay);
}

function isThenable(value) {
  return Boolean(value) && typeof value.then === "function";
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return Boolean(error && error.code === "EPERM");
  }
}

function readLockHolder(lockPath, fsImpl = fs) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(lockPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function tryCreateLock(lockPath, fsImpl = fs) {
  let fd;
  try {
    fd = fsImpl.openSync(lockPath, "wx");
  } catch (error) {
    if (error && error.code === "EEXIST") return "";
    throw error;
  }
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  try {
    fsImpl.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }), "utf8");
  } catch (error) {
    // A lock we cannot describe is a lock we could never prove is ours, so we
    // could not release it safely. Give it back and report the real failure.
    try {
      fsImpl.closeSync(fd);
    } catch {
      // Fall through to the remove below.
    }
    try {
      fsImpl.rmSync(lockPath, { force: true });
    } catch {
      // The age check reclaims it.
    }
    throw error;
  }
  try {
    fsImpl.closeSync(fd);
  } catch {
    // Closing a lock handle cannot fail in a way that matters here.
  }
  return token;
}

/**
 * Deletes a lock nobody is holding any more.
 *
 * Two independent signals: the owner is gone, or the lock is older than
 * `staleMs`. The second one exists because a pid can be recycled, and because a
 * process can die between `openSync` and writing its payload.
 */
function clearStaleLock(lockPath, { staleMs = DEFAULT_LOCK_STALE_MS, fsImpl = fs } = {}) {
  const holder = readLockHolder(lockPath, fsImpl);
  let stat;
  try {
    stat = fsImpl.statSync(lockPath);
  } catch {
    return false; // Already released — just retry the create.
  }
  const holderAt = Number(holder?.at);
  const holderPid = Number(holder?.pid);
  const age = Date.now() - (Number.isFinite(holderAt) && holderAt > 0 ? holderAt : stat.mtimeMs);
  // Our own pid without a matching depth entry means a leak (or a second copy
  // of this module): no other code can run between our synchronous frames, so
  // reclaiming it cannot hand the file to a concurrent writer.
  const ownPid = Number.isInteger(holderPid) && holderPid === process.pid;
  const ownerGone = Number.isInteger(holderPid) && holderPid > 0 && !isProcessAlive(holderPid);
  if (!ownPid && !ownerGone && age < staleMs) return false;

  // Re-read before deleting. Between the checks above and this line the owner
  // may have released and a new one may have taken the lock; deleting a *fresh*
  // lock would admit two writers at once.
  if (JSON.stringify(readLockHolder(lockPath, fsImpl)) !== JSON.stringify(holder)) return false;
  try {
    fsImpl.rmSync(lockPath, { force: true });
  } catch {
    return false;
  }
  return true;
}

function lockTimeoutError(lockPath, holder, causeCode = "") {
  const error = new Error(`timed out waiting for the state lock on ${path.basename(lockPath)}`);
  error.code = "STATE_LOCK_TIMEOUT";
  error.lockPath = lockPath;
  error.holderPid = Number(holder?.pid) || 0;
  if (causeCode) error.causeCode = causeCode;
  return error;
}

/**
 * Errors from `openSync(path, "wx")` that mean "not mine right now", not "broken".
 *
 * `EPERM` is the one that matters and is easy to miss: on Windows a file that
 * another process has just deleted stays in a *delete pending* state, and
 * creating a new file at that name fails with `ERROR_ACCESS_DENIED` until the
 * delete completes. A lock is created and deleted on every single write, so this
 * is not a rare corner — it is the steady state under contention. Treating it as
 * fatal turned a lock wait into a crash (`errno -4048`).
 */
const RETRYABLE_LOCK_ERRORS = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

function isRetryableLockError(error) {
  return Boolean(error) && RETRYABLE_LOCK_ERRORS.has(error.code);
}

/**
 * `ENOENT` on a lock *create* is the same delete-pending window, surfacing as
 * "file not found" instead of "access denied" — measured here as a once-in-25
 * runs crash at
 * `openSync: ENOENT ... system-messages.json.lock`.
 *
 * It is not unconditionally retryable, though: `ENOENT` is also what a missing
 * parent directory looks like, and retrying that just burns the full timeout
 * before reporting a misleading `STATE_LOCK_TIMEOUT`. So the directory is
 * checked first — if it is there, the name is momentarily unresolvable and the
 * next attempt will succeed; if it is gone, the caller hears the real error.
 */
function isTransientCreateMiss(error, lockPath, fsImpl) {
  if (!error || error.code !== "ENOENT") return false;
  try {
    return fsImpl.statSync(path.dirname(lockPath)).isDirectory();
  } catch {
    return false;
  }
}

// `rename` onto a path that another process is renaming onto *right now* fails
// with EPERM on Windows, and so does a rename while a scanner or the search
// indexer holds the target open. Both clear up in milliseconds. Measured on this
// machine: five processes renaming onto one state file crashed one of them with
// `EPERM: operation not permitted, rename` within half a second — so this is not
// a theoretical corner, it is what "two writers" looks like on Windows.
const RETRYABLE_RENAME_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_ATTEMPTS = 6;

/**
 * Renames `from` to `to`, retrying the transient Windows failures.
 *
 * A lock makes this rare, but it cannot make it impossible: an older build of
 * this app running at the same time, a backup tool, or an antivirus scanner all
 * touch the file without taking our lock. Turning those into a thrown error is
 * how an enqueue that was supposed to be reliable fails outright.
 */
function renameWithRetry(from, to, fsImpl = fs) {
  let delay = 2;
  for (let attempt = 1; ; attempt += 1) {
    try {
      fsImpl.renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= RENAME_ATTEMPTS || !RETRYABLE_RENAME_ERRORS.has(error?.code)) throw error;
      sleepSync(delay);
      delay = Math.min(delay * 2, 25);
    }
  }
}

function stateConflictError(filePath) {
  const error = new Error(`state file kept changing while updating ${path.basename(filePath)}`);
  error.code = "STATE_CONFLICT";
  error.filePath = filePath;
  return error;
}

function nestedWriteError(filePath) {
  const error = new Error(
    `a mutator must not write ${path.basename(filePath)} again: the update would re-run the `
    + "mutator on fresh data and apply the inner change twice",
  );
  error.code = "STATE_NESTED_WRITE";
  error.filePath = filePath;
  return error;
}

/** True when this process is inside a mutator for `filePath`. */
function isMutatingInProcess(filePath) {
  return mutatingFiles.has(typeof filePath === "string" ? filePath : "");
}

/** True when this process already holds the lock for `filePath`. */
function isFileLockHeldByProcess(filePath) {
  const target = typeof filePath === "string" ? filePath : "";
  return target ? (heldLocks.get(`${target}.lock`) || 0) > 0 : false;
}

function fingerprintFromStat(stat) {
  if (!stat) return "";
  // `ino` is not decoration: a rename swaps the inode on NTFS, and two writes
  // inside the same millisecond can leave mtime *and* size identical — the pair
  // alone would call a replaced file "unchanged".
  return `${stat.mtimeMs}:${stat.size}:${Number(stat.ino) || 0}`;
}

function fileFingerprint(filePath, fsImpl = fs) {
  try {
    return fingerprintFromStat(fsImpl.statSync(filePath));
  } catch {
    return "";
  }
}

function acquireLock(lockPath, { timeoutMs, staleMs, fsImpl }) {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  let delay = LOCK_RETRY_MIN_MS;
  let holder = null;
  let causeCode = "";
  for (;;) {
    try {
      const token = tryCreateLock(lockPath, fsImpl);
      if (token) return token;
    } catch (error) {
      if (!isRetryableLockError(error) && !isTransientCreateMiss(error, lockPath, fsImpl)) throw error;
      causeCode = error.code || causeCode;
      // Fall through: the holder may have vanished, in which case the stale
      // check below clears the way for the next attempt.
    }
    holder = readLockHolder(lockPath, fsImpl) || holder;
    if (clearStaleLock(lockPath, { staleMs, fsImpl })) {
      delay = LOCK_RETRY_MIN_MS;
      continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw lockTimeoutError(lockPath, holder, causeCode);
    // Jitter keeps several waiting processes from retrying in lockstep, which is
    // what turns a short wait into a queue of simultaneous collisions.
    const jittered = delay * (0.75 + Math.random() * 0.5);
    sleepSync(Math.min(Math.max(1, jittered), remaining));
    delay = Math.min(Math.round(delay * 1.5), LOCK_RETRY_MAX_MS);
  }
}

function releaseLock(lockPath, token, fsImpl) {
  try {
    const holder = readLockHolder(lockPath, fsImpl);
    // Only delete a lock we can positively attribute to ourselves. An unreadable
    // or empty payload belongs to whoever opened the file a microsecond ago and
    // has not written its own yet; deleting that would admit a second writer
    // while the first believes it is alone. A lock that really is abandoned is
    // reclaimed by the age check, which is where that judgement belongs.
    if (!holder || holder.token !== token) return;
    fsImpl.rmSync(lockPath, { force: true });
  } catch {
    // A lock left behind is reclaimed by the stale checks on the next attempt.
  }
}

/**
 * Runs `fn` while holding `<filePath>.lock`.
 *
 * `fn` must be synchronous and must not do I/O beyond the state file: the lock
 * blocks whoever else wants it, including this process's main thread.
 *
 * @param {string} filePath the state file being protected (the lock is a sibling).
 * @param {() => T} fn the critical section.
 * @returns {T}
 */
function withFileLock(filePath, fn, options = {}) {
  const target = typeof filePath === "string" ? filePath : "";
  if (!target) throw new TypeError("withFileLock requires a file path");
  if (typeof fn !== "function") throw new TypeError("withFileLock requires a function");
  const lockPath = `${target}.lock`;

  const depth = heldLocks.get(lockPath) || 0;
  if (depth > 0) {
    heldLocks.set(lockPath, depth + 1);
    try {
      const nested = fn();
      if (isThenable(nested)) throw new TypeError("withFileLock callback must be synchronous");
      return nested;
    } finally {
      heldLocks.set(lockPath, depth);
    }
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : DEFAULT_LOCK_STALE_MS;
  const fsImpl = options.fsImpl || fs;

  const token = acquireLock(lockPath, { timeoutMs, staleMs, fsImpl });
  heldLocks.set(lockPath, 1);
  let result;
  try {
    result = fn();
  } finally {
    heldLocks.set(lockPath, 0);
    releaseLock(lockPath, token, fsImpl);
  }
  // Releasing early would leave the critical section unprotected; a silent
  // early release is worse than a loud failure.
  if (isThenable(result)) throw new TypeError("withFileLock callback must be synchronous");
  return result;
}

// One fingerprint per state file, shared by every store instance and every
// module that reads that path. Keyed on mtime + size so a *new* broken version
// gets its own copy while a store polled on a timer does not produce one copy
// per read (which would fill the state directory within a day, an outage of its
// own making).
const quarantineFingerprints = new Map();

/**
 * Copies a file that could not be parsed out of the way and reports it.
 *
 * This is the single implementation of "an unreadable state file must not be
 * lost": it is used by `AtomicJsonStore` and by stores that keep their own
 * atomic writer, so there is exactly one definition of when a backup is made
 * and when the alarm rings.
 *
 * A missing file is not corruption and produces nothing — a first run must stay
 * silent. A callback that throws cannot prevent the copy: the stores are built
 * during bootstrap, and a diagnostic must never become a failure to start.
 *
 * @returns {string} the backup path, or "" when no copy was made.
 */
function quarantineCorruptFile({ filePath, error = null, onCorrupt = null, fsImpl = fs } = {}) {
  const target = typeof filePath === "string" ? filePath : "";
  if (!target) return "";
  let stat;
  try {
    stat = fsImpl.statSync(target);
  } catch {
    return "";
  }
  const fingerprint = `${stat.mtimeMs}:${stat.size}`;
  if (quarantineFingerprints.get(target) === fingerprint) return "";
  quarantineFingerprints.set(target, fingerprint);

  const backupPath = `${target}.corrupt-${Date.now()}`;
  try {
    fsImpl.copyFileSync(target, backupPath, fsImpl.constants.COPYFILE_EXCL);
  } catch {
    // Preserve the original in place even if a diagnostic copy cannot be made.
  }
  try {
    onCorrupt?.({ error, filePath: target, backupPath });
  } catch {
    // The copy above is the recovery path; the report is best effort.
  }
  return backupPath;
}

class AtomicJsonStore {
  constructor({ filePath, defaultValue, normalize = (value) => value, onCorrupt = null, lockTimeoutMs, lockStaleMs }) {
    this.filePath = filePath;
    this.defaultValue = defaultValue;
    this.normalize = normalize;
    this.onCorrupt = onCorrupt;
    // Overridable so a test (and a caller that knows it must not block) can
    // trade the wait for a fast `STATE_LOCK_TIMEOUT` instead of the 3s default.
    this._lockOptions = {
      timeoutMs: Number.isFinite(lockTimeoutMs) ? lockTimeoutMs : DEFAULT_LOCK_TIMEOUT_MS,
      staleMs: Number.isFinite(lockStaleMs) ? lockStaleMs : DEFAULT_LOCK_STALE_MS,
    };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // Read cache keyed on mtime + size + inode. Returns deep clones of
    // `_cache.parsed`, so callers may mutate freely without corrupting the
    // shared cached object.
    this._cache = null;
  }

  read() {
    if (!fs.existsSync(this.filePath)) {
      this._cache = null;
      return clone(this.defaultValue);
    }
    const before = this._statSafe(this.filePath);
    // Cache hit: the file is unchanged since the last read. `fingerprintFromStat`
    // carries the inode as well as mtime and size, so a file *replaced* by
    // another process inside the same millisecond is no longer mistaken for the
    // one we cached.
    if (before && this._cache && this._cache.fingerprint === fingerprintFromStat(before)) {
      return clone(this._cache.parsed);
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      const normalized = this.normalize(parsed);
      const after = this._statSafe(this.filePath);
      // Cache only when the file did not change while we were reading it:
      // caching bytes under the fingerprint of a newer file would serve stale
      // state until the file happened to match that fingerprint again.
      this._cache = after && before && fingerprintFromStat(after) === fingerprintFromStat(before)
        ? { fingerprint: fingerprintFromStat(after), parsed: normalized }
        : null;
      return clone(normalized);
    } catch (error) {
      // One forensic copy per *version* of the broken file; see
      // `quarantineCorruptFile` for why a per-read copy would be its own outage.
      quarantineCorruptFile({ filePath: this.filePath, error, onCorrupt: this.onCorrupt, fsImpl: fs });
      this._cache = null;
      return clone(this.defaultValue);
    }
  }

  _statSafe(filePath) {
    try {
      return fs.statSync(filePath);
    } catch {
      return null;
    }
  }

  write(value) {
    if (isMutatingInProcess(this.filePath)) throw nestedWriteError(this.filePath);
    return withFileLock(this.filePath, () => this._writeUnlocked(value), this._lockOptions);
  }

  _writeUnlocked(value) {
    const normalized = this.normalize(value);
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporaryPath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
    try {
      renameWithRetry(temporaryPath, this.filePath, fs);
    } catch (error) {
      try {
        fs.rmSync(temporaryPath, { force: true });
      } catch {
        // Ignore cleanup failure and preserve the original error.
      }
      throw error;
    }
    this._invalidateCache();
    return clone(normalized);
  }

  _invalidateCache() {
    this._cache = null;
    // The write replaced the broken file with a valid one, so any later failure
    // on this path is a new corruption and deserves its own copy.
    quarantineFingerprints.delete(this.filePath);
  }

  /**
   * Read-modify-write under the cross-process lock.
   *
   * `mutator` must be a pure function of the document it is given: the write is
   * abandoned and re-run on fresh data when the file changed underneath it, so
   * anything it mutates outside the returned value would be applied twice.
   */
  update(mutator) {
    return this._mutate(mutator, null);
  }

  /**
   * Like `update`, but skips the write when the result is byte-identical.
   *
   * Queue stores are read on a timer (`listDue` every few seconds, `pruneExpired`
   * once at startup) and used to guard their own writes with `if (changed)`.
   * Without this, routing them through `update()` would turn every poll into a
   * temp-file write plus a rename — on Windows that is real disk churn and a
   * fresh chance for an antivirus scanner to hold the file open.
   */
  updateIfChanged(mutator) {
    return this._mutate(mutator, (current, target) => JSON.stringify(target) === JSON.stringify(current));
  }

  _mutate(mutator, isNoop) {
    if (typeof mutator !== "function") throw new TypeError("mutator must be a function");
    // A mutator that writes this same file cannot work: the CAS check below
    // would see its own change, re-run the mutator on fresh data, and apply the
    // nested write a second time. Refusing loudly beats a silent double-apply.
    if (isMutatingInProcess(this.filePath)) throw nestedWriteError(this.filePath);
    return withFileLock(this.filePath, () => {
      for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt += 1) {
        const before = fileFingerprint(this.filePath);
        const current = this.read();
        let next;
        mutatingFiles.add(this.filePath);
        try {
          next = mutator(clone(current));
        } finally {
          mutatingFiles.delete(this.filePath);
        }
        const target = next === undefined ? current : next;
        if (fileFingerprint(this.filePath) !== before) {
          // Something outside this lock wrote the file while the mutator ran.
          // Nothing has been written yet, so restart on the fresh document
          // instead of overwriting a change we never saw.
          continue;
        }
        if (isNoop && isNoop(current, target)) return clone(current);
        return this._writeUnlocked(target);
      }
      throw stateConflictError(this.filePath);
    }, this._lockOptions);
  }
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

/**
 * Turns an `onCorrupt` callback into a log line.
 *
 * Without a reporter a corrupt file is still copied aside, but nothing is ever
 * said about it — which is how these queues used to lose their state in complete
 * silence: the bytes were still on disk, nobody knew, and the next write
 * replaced them. The backup is the recovery; this is the alarm.
 */
function createCorruptionReporter(logger, component = "") {
  return (info) => {
    try {
      logger?.error?.("state.corrupt", {
        category: "corrupt-data",
        ...(component ? { source: component } : {}),
        // Basenames only: which store broke is the useful part, and the full
        // path would put the user's account name into every log line.
        file: path.basename(String(info?.filePath || "")),
        backup: path.basename(String(info?.backupPath || "")),
        reason: String(info?.error?.message || "").slice(0, 200),
      });
    } catch {
      // A logging failure must never replace the recovery path.
    }
  };
}

module.exports = {
  AtomicJsonStore,
  createCorruptionReporter,
  quarantineCorruptFile,
  withFileLock,
  isFileLockHeldByProcess,
  fileFingerprint,
  renameWithRetry,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_LOCK_STALE_MS,
};
