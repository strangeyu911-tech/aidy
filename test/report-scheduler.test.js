const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { DesktopStateStore } = require("../src/core/desktop-state-store");
const { ReportScheduler, isReportDue, previousCalendarDates } = require("../src/desktop/report-scheduler");

const { dayRecord, noteInteraction } = require("../src/services/day-record");
const { dailyHtml } = require("../src/desktop/daily-image");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");

function createScheduler({ now, renderImage } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-report-test-"));
  const desktopStateStore = new DesktopStateStore({ stateDir });
  desktopStateStore.patch({ desiredState: "running", reportEnabled: true });
  const calls = [];
  noteInteraction(stateDir, "2026-08-22T08:48:00+08:00");
  const scheduler = new ReportScheduler({
    stateDir,
    desktopStateStore,
    now: () => now,
    renderImage: async (day, signal) => { calls.push(day); return renderImage ? renderImage(day, signal) : png; },
  });
  return { scheduler, calls, desktopStateStore, stateDir };
}

test("daily reports become due at configured local time", () => {
  assert.equal(isReportDue(new Date(2026, 7, 23, 0, 29), "00:30"), false);
  assert.equal(isReportDue(new Date(2026, 7, 23, 0, 30), "00:30"), true);
});

test("backfill dates are deterministic oldest to newest", () => {
  assert.deepEqual(previousCalendarDates(new Date(2026, 7, 23, 8, 0), 3), ["2026-08-20", "2026-08-21", "2026-08-22"]);
});

test("report scheduler prioritizes yesterday and creates a real local diary", async () => {
  const { scheduler, calls } = createScheduler({ now: new Date(2026, 7, 23, 8, 0) });
  const backups = [];
  scheduler.onGenerated = job => backups.push(job.filePath);
  scheduler.ensureMissingJobs(new Date(2026, 7, 23, 8, 0), "00:30");
  await scheduler.tick();
  const generated = scheduler.queueStore.list().filter((item) => item.status === "generated");
  assert.equal(generated.length, 1);
  assert.equal(generated[0].date, "2026-08-22");
  assert.ok(fs.existsSync(generated[0].filePath));
  assert.deepEqual(backups, [generated[0].filePath]);
  assert.match(fs.readFileSync(calls[0].diaryFile, "utf8"), /08:48/);
});

test("quiet keeps report generation active while stopped pauses it", async () => {
  const { scheduler, calls, desktopStateStore } = createScheduler({ now: new Date(2026, 7, 23, 8, 0) });
  desktopStateStore.setDesiredState("quiet");
  await scheduler.tick();
  assert.equal(calls.length, 1);
  desktopStateStore.setDesiredState("stopped");
  await scheduler.tick();
  assert.equal(calls.length, 1);
});

test("backfill pause persists and prevents another job", async () => {
  const { scheduler, calls } = createScheduler({ now: new Date(2026, 7, 23, 8, 0) });
  scheduler.ensureMissingJobs(new Date(2026, 7, 23, 8, 0), "00:30");
  scheduler.pauseBackfill();
  await scheduler.tick();
  assert.equal(calls.length, 1); // yesterday's regular report isn't backfill
  assert.equal(scheduler.queueStore.get("2026-08-16").status, "paused");
  scheduler.resumeBackfill();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(scheduler.queueStore.get("2026-08-21").status, "empty");
});

test("pausing backfill cancels the current cancellable child and preserves it as paused", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-report-cancel-"));
  const desktopStateStore = new DesktopStateStore({ stateDir });
  desktopStateStore.patch({ desiredState: "running", reportEnabled: true });
  const scheduler = new ReportScheduler({
    stateDir,
    desktopStateStore,
    now: () => new Date(2026, 7, 23, 8, 0),
    renderImage(_day, signal) {
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => {
          const error = new Error("cancelled"); error.name = "AbortError"; reject(error);
        }, { once: true }));
    },
  });
  noteInteraction(stateDir, "2026-08-22T08:48:00+08:00");
  scheduler.ensureMissingJobs(new Date(2026, 7, 23, 8, 0), "00:30");
  const running = scheduler.tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  scheduler.pauseBackfill();
  await running;
  assert.equal(scheduler.queueStore.get("2026-08-22").status, "paused");
});

test("missing images, interrupted jobs and corrupt renders never report success", async () => {
  const {scheduler} = createScheduler({ now:new Date(2026,7,23,8), renderImage: () => Buffer.from("not a png") });
  scheduler.queueStore.ensure("2026-08-22", {status:"generated", filePath:"missing.png"});
  scheduler.queueStore.ensure("2026-08-21", {status:"running"});
  scheduler.recover();
  assert.ok(scheduler.queueStore.list().every(job => job.status === "pending"));
  await scheduler.tick();
  assert.equal(scheduler.queueStore.get("2026-08-22").errorCode, "REPORT_INVALID_IMAGE");
  await assert.rejects(scheduler.retry("../invalid"));
});

test("today's preview doesn't suppress final rollup, preserves diary and escapes timeline", async () => {
  const now = new Date(2026,7,22,12);
  const {scheduler,stateDir} = createScheduler({now});
  fs.mkdirSync(path.join(stateDir,"timeline"));
  fs.writeFileSync(path.join(stateDir,"timeline","timeline-state.json"), JSON.stringify({facts:{
    "2026-08-22":{events:[{title:"<b>sample</b>", startAt:"10:30"}]}
  }}));
  const day = dayRecord(stateDir,"2026-08-22");
  assert.match(dailyHtml(day), /&lt;b&gt;/);
  assert.equal((await scheduler.retry(day.date)).status,"generated");
  fs.mkdirSync(path.dirname(day.diaryFile),{recursive:true});
  fs.writeFileSync(day.diaryFile,"preserve");
  now.setDate(23);
  await scheduler.tick();
  assert.equal(scheduler.queueStore.get(day.date).preview,false);
  assert.equal(fs.readFileSync(day.diaryFile,"utf8"),"preserve");
});
