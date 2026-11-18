const { AtomicJsonStore } = require("./atomic-json-store");

// Same failure shape as the other queues: an unreadable file used to be reported
// as an empty queue, and the next enqueue wrote that empty queue back over it.
class TimelineScreenshotQueueStore {
  constructor({ filePath, onCorrupt = null }) {
    this.filePath = filePath;
    this.store = new AtomicJsonStore({
      filePath,
      defaultValue: { jobs: [] },
      normalize: normalizeDocument,
      onCorrupt,
    });
    this.state = this.store.read();
  }

  load() {
    this.state = this.store.read();
    return this.state;
  }

  /** Overwrites the file with `this.state`. Prefer `enqueue`/`drainForAccount`:
   *  this writes whatever was last loaded, which goes stale as soon as another
   *  process touches the queue. */
  save() {
    this.state = this.store.write(this.state);
  }

  enqueue(job) {
    const normalized = normalizeTimelineScreenshotJob(job);
    if (!normalized) {
      throw new Error("invalid timeline screenshot job");
    }
    this.state = this.store.update((current) => ({
      jobs: [...current.jobs, normalized].sort(compareTimelineScreenshotJobs),
    }));
    return normalized;
  }

  drainForAccount(accountId) {
    const normalizedAccountId = normalizeText(accountId);
    let drained = [];
    this.state = this.store.updateIfChanged((current) => {
      const pending = [];
      const collected = [];
      for (const job of current.jobs) {
        if (job.accountId === normalizedAccountId) collected.push(job);
        else pending.push(job);
      }
      // Assigned, not appended: the mutator is re-run on fresh data when the file
      // changed underneath it, and appending would hand the caller duplicates.
      drained = collected;
      return { jobs: pending };
    });
    return drained;
  }

  hasPendingForAccount(accountId) {
    this.load();
    const normalizedAccountId = normalizeText(accountId);
    return this.state.jobs.some((job) => job.accountId === normalizedAccountId);
  }
}

function normalizeDocument(parsed) {
  const jobs = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
  return {
    jobs: jobs
      .map(normalizeTimelineScreenshotJob)
      .filter(Boolean)
      .sort(compareTimelineScreenshotJobs),
  };
}

function normalizeTimelineScreenshotJob(job) {
  if (!job || typeof job !== "object") {
    return null;
  }

  const id = normalizeText(job.id);
  const accountId = normalizeText(job.accountId);
  const senderId = normalizeText(job.senderId);
  const outputFile = normalizeText(job.outputFile);
  const createdAt = normalizeIsoTime(job.createdAt);
  const selector = normalizeText(job.selector);
  const range = normalizeText(job.range);
  const date = normalizeText(job.date);
  const week = normalizeText(job.week);
  const month = normalizeText(job.month);
  const category = normalizeText(job.category);
  const subcategory = normalizeText(job.subcategory);
  const width = normalizePositiveInteger(job.width);
  const height = normalizePositiveInteger(job.height);
  const sidePadding = normalizeNonNegativeInteger(job.sidePadding);
  const locale = normalizeText(job.locale);

  if (!id || !accountId || !senderId) {
    return null;
  }

  return {
    id,
    accountId,
    senderId,
    outputFile,
    selector,
    range,
    date,
    week,
    month,
    category,
    subcategory,
    width,
    height,
    sidePadding,
    locale,
    createdAt: createdAt || new Date().toISOString(),
  };
}

function normalizePositiveInteger(value) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function normalizeNonNegativeInteger(value) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizeIsoTime(value) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return "";
  }
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    return "";
  }
  return new Date(parsed).toISOString();
}

function compareTimelineScreenshotJobs(left, right) {
  const leftTime = Date.parse(left?.createdAt || "") || 0;
  const rightTime = Date.parse(right?.createdAt || "") || 0;
  if (leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  return String(left?.id || "").localeCompare(String(right?.id || ""));
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { TimelineScreenshotQueueStore };
