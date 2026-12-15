// Render the actual desktop templates against fictitious, isolated data.
const { chromium } = require("playwright-core");
const { pathToFileURL } = require("url");
const path = require("path");
const { dailyHtml } = require("../../src/desktop/daily-image");
const { ReportScheduler } = require("../../src/desktop/report-scheduler");
const { DesktopStateStore } = require("../../src/core/desktop-state-store");
const assert = require("node:assert/strict");
const fs = require("fs");
const site = path.resolve(__dirname, "../site");
const date = "2026-05-18";
fs.mkdirSync(path.resolve(__dirname, "../../tmp/aidy-film"), { recursive: true });
const dir = fs.mkdtempSync(path.resolve(__dirname, "../../tmp/aidy-film/sample-"));
function save(file, data) {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(data));
}
save("activity/" + date + ".json", { times: ["14:00", "14:01", "14:10", "14:12", "15:05", "16:02"] });
save("timeline/timeline-state.json", {
  facts: {
    [date]: {
      events: [
        { startAt: "14:00", endAt: "14:10", title: "写下作品集的第一句话" },
        { startAt: "14:10", endAt: "14:35", title: "挑选项目截图" },
        { startAt: "15:00", endAt: "15:30", title: "整理项目介绍" },
      ],
    },
  },
});
save("supervision-plan.json", {
  checkpoints: ["作品集开头", "整理项目介绍", "发给朋友试读"].map((title, i) => ({
    title,
    source: "zhijiantime",
    dueAt: date + "T" + ["14:00", "15:00", "16:00"][i] + ":00+08:00",
  })),
});

(async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 700 } });
    // Drive the scheduler over the time boundary without touching a user's data.
    const settings = new DesktopStateStore({ stateDir: dir });
    settings.patch({ desiredState: "running", reportEnabled: true, reportTime: "00:30" });
    let now = new Date(2026, 4, 19, 0, 29);
    const scheduler = new ReportScheduler({
      stateDir: dir,
      desktopStateStore: settings,
      now: () => now,
      renderImage: async (day) => {
        assert.equal(day.date, date);
        assert.ok(day.diary.startsWith("## 当日回顾 · 本地整理"));
        await page.setContent(dailyHtml(day));
        return page.screenshot({ fullPage: true, type: "png" });
      },
    });
    await scheduler.tick();
    assert.equal(scheduler.queueStore.list().length, 0);
    now = new Date(2026, 4, 19, 0, 30);
    await scheduler.tick();
    const job = scheduler.queueStore.get(date);
    assert.equal(job.status, "generated");
    assert.ok(fs.existsSync(path.join(dir, "diary", date + ".md")));
    fs.copyFileSync(job.filePath, path.join(site, "report.png"));
    console.log("00:29 no job; 00:30 local diary and PNG generated from synthetic data.");
    await page.setViewportSize({ width: 1280, height: 880 });
    await page.route("**/*.js", (r) => r.abort());
    await page.goto(pathToFileURL(path.resolve(__dirname, "../../src/desktop/renderer/index.html")).href);
    await page.evaluate(() => {
      function put(sel, txt) {
        const el = document.querySelector(sel);
        if (el) el.textContent = txt;
      }
      document.querySelectorAll("dialog,.modal,.onboarding").forEach((el) => el.remove());
      put("#state-title", "艾迪正在陪伴你");
      put("#state-description", "下一次提醒在 14:10。");
      put("#header-state", "运行中");
      put("#power-button", "停止");
      put("#engine-name", "WorkBuddy");
      put("#engine-detail", "已连接");
      put("#wechat-state", "已连接");
      put("#wechat-detail", "可以收发消息");
      put("#random-range", "09:00 – 18:00");
      put("#checkpoint-count", "2");
      put("#checkpoint-list", "14:10　作品集的第一句话写好了吗？　　　15:00　整理项目介绍");
      put("#recent-list", "14:00　已安排提醒");
      document.querySelector("[data-mode=running]").classList.add("active");
    });
    await page.screenshot({ path: path.join(site, "desktop.png") });
  } finally {
    await browser.close();
  }
})();
