"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { formatDate, formatTime } = require("./diary-service");
const { AtomicJsonStore } = require("../core/atomic-json-store");

function validDate(day) {
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)
    && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day);
}

// Only minute buckets, never chat text or identifiers. Re-delivery in the same
// minute is idempotent. One bridge writes; the desktop only reads.
function noteInteraction(stateDir, receivedAt) {
  const when = new Date(receivedAt);
  if (!Number.isFinite(when.getTime())) return;
  const minute = formatTime(when);
  const filePath = path.join(stateDir, "activity", formatDate(when) + ".json");
  const store = new AtomicJsonStore({ filePath, defaultValue: { times: [] },
    normalize: input => ({ times: Array.isArray(input?.times) ? input.times : [] }) });
  store.update(({ times }) => ({ times: [...new Set([...times, minute])].sort() }));
}

function readOptional(file, fallback) {
  try { return fs.readFileSync(file, "utf8"); }
  catch (e) { if (e.code === "ENOENT") return fallback; throw e; }
}

function clock(value) {
  if (typeof value !== "string") return "";
  if (/^\d\d:\d\d/.test(value)) return value.slice(0, 5);
  return Number.isFinite(Date.parse(value)) ? formatTime(new Date(value)) : "";
}

function dayRecord(stateDir, date) {
  if (!validDate(date)) throw new Error("Invalid day");
  const json = (...parts) => JSON.parse(readOptional(path.join(stateDir, ...parts), "{}"));
  const diaryFile = path.join(stateDir, "diary", date + ".md");
  const diary = readOptional(diaryFile, "").trim();
  const timeline = json("timeline", "timeline-state.json");
  const events = timeline?.facts?.[date]?.events ?? json("timeline", "timeline-facts.json")?.[date]?.events ?? [];
  const times = json("activity", date + ".json").times || [];
  const checkpoints = (json("supervision-plan.json").checkpoints || []).filter(c =>
    c.dueAt && Number.isFinite(Date.parse(c.dueAt)) && formatDate(new Date(c.dueAt)) === date
    && ["conversation", "zhijiantime", "context"].includes(c.source)
    && !["skipped", "superseded"].includes(c.state));
  const rows = [
    ...events.map(e => ({ time: clock(e.startAt), end: clock(e.endAt), kind: "时间线", text: e.title })),
    ...checkpoints.map(c => ({ time: clock(c.dueAt), kind: "原定安排", text: c.title })),
    ...times.filter((time, i) => !i || time.slice(0, 2) !== times[i-1].slice(0, 2))
      .map(time => ({ time, kind: "互动", text: "在微信与艾迪交流" })),
  ].filter(e => e.text).sort((a,b) => a.time.localeCompare(b.time));
  return { date, diary, diaryFile, rows, events: events.length, plans: checkpoints.length, interactions: times.length };
}

// Fill an absent diary once. Manual notes and model-written prose always win.
// A scheduled time is never evidence of task completion.
function ensureDiary(day) {
  if (day.diary || !day.rows.length) return;
  const lines = day.rows.map(row => "- " + (row.time || "—") + (row.end ? "–" + row.end : "") +
    " · " + row.kind + " · " + String(row.text).replace(/[\r\n]+/g, " "));
  const body = "## 当日回顾 · 本地整理\n\n" + lines.join("\n") + "\n";
  fs.mkdirSync(path.dirname(day.diaryFile), { recursive: true });
  try {
    fs.writeFileSync(day.diaryFile, body, { flag: "wx" });
    day.diary = body;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    day.diary = fs.readFileSync(day.diaryFile, "utf8").trim();
  }
}

module.exports = { dayRecord, ensureDiary, noteInteraction, validDate };
