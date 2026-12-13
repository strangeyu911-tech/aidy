const fs = require("fs");
const path = require("path");

const { ReportQueueStore } = require("../core/report-queue-store");
const { dayRecord, ensureDiary, validDate } = require("../services/day-record");
const { formatDate } = require("../services/diary-service");
const { renderDailyImage } = require("./daily-image");

function hasPng(file) {
  if (!file) return false;
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const header = Buffer.alloc(24), tail = Buffer.alloc(12);
    const size = fs.fstatSync(fd).size;
    if (size < 67 || size > 20 * 1024 * 1024) return false;
    fs.readSync(fd, header, 0, 24, 0);
    fs.readSync(fd, tail, 0, 12, size - 12);
    return header.toString("hex", 0, 8) === "89504e470d0a1a0a" &&
      header.toString("ascii", 12, 16) === "IHDR" && header.readUInt32BE(16) > 0 && header.readUInt32BE(20) > 0 &&
      tail.toString("hex") === "0000000049454e44ae426082";
  } catch { return false; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000];

class ReportScheduler {
  constructor({ stateDir, desktopStateStore, renderImage = renderDailyImage, logger, now = () => new Date(), onGenerated = null, onChange = null } = {}) {
    this.stateDir = stateDir;
    this.desktopStateStore = desktopStateStore;
    this.renderImage = renderImage;
    this.onChange = onChange;
    this.logger = logger;
    this.now = now;
    this.onGenerated = onGenerated;
    this.queueStore = new ReportQueueStore({ stateDir });
    this.timer = null;
    this.running = false;
    this.currentDate = "";
    this.currentAbortController = null;
  }

  start() {
    if (this.timer) return;
    this.recover();
    this.timer = setInterval(() => this.tick().catch((error) => {
      this.logger?.error("reports.tick_failed", { code: error.code || "REPORT_TICK_FAILED" });
    }), 30_000);
    this.timer.unref?.();
    this.tick().catch(() => {});
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  recover() {
    for (const job of this.queueStore.list()) {
      if (job.status !== "running" && (job.status !== "generated" || hasPng(job.filePath))) continue;
      this.queueStore.update(job.date, { status: "pending", attempt: 0, nextAttemptAt: "",
        filePath: "", generatedAt: "", errorCode: "REPORT_RECOVERY" });
    }
  }

  async tick() {
    if (this.running) return;
    const settings = this.desktopStateStore.get();
    if (!settings.reportEnabled || settings.desiredState === "stopped") return;
    this.ensureMissingJobs(this.now(), settings.reportTime);
    // A local report can run even when the model or chat is offline.
    const now = this.now();
    const job = this.queueStore.list().reverse().find((item) => (
      item.status === "pending"
      && (!settings.backfillPaused || item.kind === "daily")
      && (!item.nextAttemptAt || Date.parse(item.nextAttemptAt) <= now.getTime())
    ));
    if (!job) return;
    await this.runJob(job);
  }

  ensureMissingJobs(now, reportTime) {
    if (!isReportDue(now, reportTime)) return [];
    const dates = previousCalendarDates(now, 7);
    return dates.sort().map((date, index) => {
      const kind = index === dates.length - 1 ? "daily" : "backfill";
      const job = this.queueStore.ensure(date, { kind });
      // A manual image taken during the day must not suppress the final report.
      return job.preview ? this.queueStore.update(date, { kind, status: "pending",
        nextAttemptAt: "", attempt: 0, preview: false }) : job;
    });
  }

  async runJob(job) {
    if (this.running || !validDate(job.date)) return;
    this.running = true;
    this.currentDate = job.date;
    this.currentAbortController = new AbortController();
    this.queueStore.update(job.date, { status: "running", attempt: job.attempt + 1, errorCode: "" });
    try {
      const reportsDir = path.join(this.stateDir, "reports");
      fs.mkdirSync(reportsDir, { recursive: true });
      const outputFile = path.join(reportsDir, `${job.date}.png`);
      const day = dayRecord(this.stateDir, job.date);
      if (!day.rows.length && !day.diary) {
        this.queueStore.update(job.date, { status: "empty", filePath: "", generatedAt: "" });
        return;
      }
      if (job.date < formatDate(this.now())) ensureDiary(day);
      const signal = this.currentAbortController.signal;
      const png = await this.renderImage(day, signal);
      signal.throwIfAborted();
      const temp = outputFile + ".tmp";
      try {
        fs.writeFileSync(temp, png);
        if (!hasPng(temp)) throw Object.assign(new Error("Invalid image"), { code: "REPORT_INVALID_IMAGE" });
        fs.renameSync(temp, outputFile);
      } finally {
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
      }
      this.queueStore.update(job.date, {
        status: "generated",
        generatedAt: new Date().toISOString(),
        nextAttemptAt: "",
        filePath: outputFile,
      });
      this.logger?.info("reports.generated", { date: job.date, kind: job.kind });
      try {
        await this.onGenerated?.({ date: job.date, kind: job.kind, filePath: outputFile });
      } catch (backupError) {
        this.logger?.error("reports.post_generation_backup_failed", { code: backupError.code || "BACKUP_FAILED" });
      }
    } catch (error) {
      if (this.currentAbortController.signal.aborted || error?.name === "AbortError" || error?.code === "ABORTED") {
        this.queueStore.update(job.date, { status: "paused", nextAttemptAt: "", errorCode: "" });
        return;
      }
      const attempt = job.attempt + 1;
      const retryDelay = RETRY_DELAYS_MS[attempt - 1];
      this.queueStore.update(job.date, {
        status: retryDelay ? "pending" : "failed",
        nextAttemptAt: retryDelay ? new Date(Date.now() + retryDelay).toISOString() : "",
        errorCode: error.code || "REPORT_GENERATION_FAILED",
      });
      this.logger?.error("reports.generation_failed", { date: job.date, attempt, code: error.code || "REPORT_GENERATION_FAILED" });
    } finally {
      this.running = false;
      this.currentDate = "";
      this.currentAbortController = null;
      this.onChange?.();
    }
  }

  pauseBackfill() {
    this.desktopStateStore.patch({ backfillPaused: true });
    for (const item of this.queueStore.list().filter((job) => job.status === "pending" && job.kind === "backfill")) {
      this.queueStore.update(item.date, { status: "paused" });
    }
    this.currentAbortController?.abort();
  }

  resumeBackfill() {
    this.desktopStateStore.patch({ backfillPaused: false });
    for (const item of this.queueStore.list().filter((job) => job.status === "paused")) {
      this.queueStore.update(item.date, { status: "pending" });
    }
    this.tick().catch(() => {});
  }

  async retry(date) {
    if (!validDate(date) || date > formatDate(this.now())) throw new Error("Invalid date");
    if (this.running) return { status: "busy" };
    this.queueStore.ensure(date);
    await this.runJob(this.queueStore.update(date, { status: "pending", attempt: 0,
      preview: date === formatDate(this.now()), nextAttemptAt: "", errorCode: "" }));
    return this.queueStore.get(date);
  }
}

function isReportDue(now, reportTime) {
  const [hour, minute] = String(reportTime || "00:30").split(":").map(Number);
  return now.getHours() > hour || (now.getHours() === hour && now.getMinutes() >= minute);
}

function previousCalendarDates(now, count) {
  const dates = [];
  for (let offset = count; offset >= 1; offset -= 1) {
    const date = new Date(now);
    date.setHours(12, 0, 0, 0);
    date.setDate(date.getDate() - offset);
    dates.push(formatLocalDate(date));
  }
  return dates;
}

function formatLocalDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

module.exports = { ReportScheduler, RETRY_DELAYS_MS, formatLocalDate, isReportDue, previousCalendarDates, hasPng };
