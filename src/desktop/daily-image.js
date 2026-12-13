"use strict";

const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g,
  c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function dailyHtml(day) {
  const lines = day.rows.slice(0, 14).map(row =>
    '<li><time>' + escapeHtml(row.time) + (row.end ? ' – ' + escapeHtml(row.end) : '') +
    '</time><span>' + escapeHtml(row.kind) + '</span><b>' + escapeHtml(row.text) + '</b></li>');
  const text = day.diary.replace(/^#+\s*/gm, "").trim();
  const auto = day.diary.startsWith("## 当日回顾 · 本地整理") && !/\n## /.test(day.diary);
  const note = text && !auto ? '<h2>日记摘录</h2><p>' + escapeHtml(text.slice(0, 490)) +
    (text.length > 490 ? "…" : "") + '</p>' : "";
  const stats = [[day.events,"时间线事件"],[day.plans,"原定安排"],[day.interactions,"有互动的分钟数"]];
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <style>
  *{box-sizing:border-box}body{margin:0;padding:55px 64px;background:#f7f6fc;color:#2d2946;font:20px "Microsoft YaHei UI",sans-serif}
  header,section,li,footer{display:flex;align-items:center}header,footer{justify-content:space-between}
  header{font-weight:700;color:#684ac5;font-size:24px}h1{font-size:46px;margin:34px 0 28px}h2{font-size:25px;margin:40px 0 18px}
  section{gap:18px}article{flex:1;background:#eae4ff;padding:26px;border-radius:22px}article:nth-child(2){background:#fcead9}article:last-child{background:#d9f1e8}
  strong{display:block;font-size:40px}ul,p{background:white;border-radius:24px;padding:15px 30px;margin:0}
  li{padding:16px 0;gap:20px}li+li{border-top:1px solid #eeedf4}time{width:155px;font-variant-numeric:tabular-nums}
  span{width:108px;color:#6b53b2}b{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  p{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.8;padding:26px 30px;max-height:444px;overflow:hidden}
  footer,small{color:#68647e;font-size:16px;margin-top:34px}
  </style><body><header>Aidy &nbsp; / &nbsp; 艾迪 <div>${escapeHtml(day.date)}</div></header>
  <h1>一天的足迹</h1><section>${stats.map(([n,title]) => '<article><strong>'+n+'</strong>'+title+'</article>').join("")}</section>
  ${lines.length ? '<h2>时间线</h2><ul>'+lines.join("")+'</ul>' : ''}
  ${day.rows.length > lines.length ? '<small>另有 '+(day.rows.length-lines.length)+' 条，详见本地记录</small>' : ''}
  ${note}<footer>仅汇总已记录的活动与安排，实际完成情况以你确认为准。<div>Aidy</div></footer></body></html>`;
}

// Use Electron's bundled Chromium. No external browser, remote resources,
// subprocess or injected model content as executable markup.
async function renderDailyImage(day, signal) {
  const { BrowserWindow } = require("electron");
  const win = new BrowserWindow({ show: false, width: 1080, height: 800, useContentSize: true,
    frame: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
      offscreen: true, backgroundThrottling: false, partition: "aidy-report" } });
  const close = () => { if (!win.isDestroyed()) win.destroy(); };
  const timeout = setTimeout(close, 20000);
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(dailyHtml(day)));
    const height = await win.webContents.executeJavaScript("document.fonts.ready.then(() => Math.ceil(document.body.getBoundingClientRect().height))");
    win.setContentSize(1080, Math.max(520, height));
    await win.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
    for (let i = 0; i < 10; i++) {
      signal.throwIfAborted();
      // The first compositor frames can reject with UnknownVizError on Windows,
      // even after two animation frames. Retry just the capture, not the diary.
      let image;
      try {
        image = await win.webContents.capturePage(undefined, { stayHidden: true });
      } catch (error) {
        if (win.isDestroyed() || signal.aborted) throw error;
      }
      if (image && !image.isEmpty()) {
        const resized = image.resize({width:1080});
        if (Math.abs(resized.getSize().height - Math.max(520, height)) < 4) return resized.toPNG();
      }
      await new Promise(resolve => setTimeout(resolve, 150 + i * 40));
    }
    throw Object.assign(new Error("Incomplete report"), { code: "REPORT_CAPTURE_INCOMPLETE" });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", close);
    close();
  }
}

module.exports = { dailyHtml, renderDailyImage };
