"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { extractExplicitCheckpoint } = require("../src/core/explicit-checkpoint");
const { CyberbossApp } = require("../src/core/app");
const { SupervisionPlanStore } = require("../src/core/supervision-plan-store");
const { resolveDueCheckpointAction } = require("../src/core/supervision-policy");
const { SystemMessageDispatcher } = require("../src/core/system-message-dispatcher");
const { buildInboundDraft, buildMergedInboundPrepared, clonePreparedInboundMessage } = require("../src/core/inbound-turn");
const { ProjectToolHost } = require("../src/tools/tool-host");
const { ReminderService } = require("../src/services/reminder-service");

const now = new Date("2026-12-14T16:39:10+08:00");
const clock = (text, at = now) => extractExplicitCheckpoint(text, { now:at });
const input = "我去上个厕所，5 点以后来改简历。";
test("spoken Chinese times resolve against the message's Shanghai clock", () => {
  for (const [text, expected] of [
    [input, "14T17:00"], ["五点以后来改简历", "14T17:00"],
    ["今天五点半提醒我", "14T17:30"], ["5:45提醒我", "14T17:45"],
    ["下午五点提醒我", "14T17:00"], ["05:00叫我", "15T05:00"],
    ["明早5点提醒我", "15T05:00"], ["明天凌晨五点", "15T05:00"],
    ["明天下午三点", "15T15:00"], ["后天晚上八点", "16T20:00"],
    ["大后天下午两点一刻", "17T14:15"], ["晚上十二点", "15T00:00"],
    ["明晚十二点", "16T00:00"], ["明天凌晨十二点", "15T00:00"],
    ["明天上午8点", "15T08:00"], ["17:00问我", "14T17:00"],
    ["十分钟后叫我", "14T16:49:10"],
  ]) {
    assert.equal(clock(text)?.dueAt, new Date("2026-12-" + expected + "+08:00").toISOString(), text);
  }
  assert.match(clock(input).announcement, /今天17:00/);
  const early = clock("5点", new Date("2026-12-14T04:39:00+08:00"));
  assert.equal(early.dueAt, "2026-12-13T21:00:00.000Z");
  assert.match(early.announcement, /静默时段/);
  assert.match(clock("9点",new Date("2026-12-14T08:39:00+08:00")).announcement, /09:00/);
  assert.equal(clock("我没让你五点来找我"), null);
});

test("an inferred morning does not grant permission to break quiet hours", () => {
  for (const [text, action] of [["五点提醒我", "defer"],["明早五点提醒我","dispatch"],["05:00叫我","dispatch"]]) {
    const checkpoint = { ...clock(text, new Date("2026-12-14T21:30:00+08:00")), state:"pending" };
    assert.equal(resolveDueCheckpointAction({ checkpoint, desiredState:"running", now:new Date(checkpoint.dueAt) }).action, action);
  }
});

test("the captured checkpoint survives batching and both 17:00 and 05:00 tool repeats reuse it", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "aidy-time-"));
  const plan = new SupervisionPlanStore({ stateDir });
  const app = { supervisionPlanStore:plan, desktopStateStore:{ get:()=>({}) } };
  const message = { messageId:"case1", text:input, provider:"weixin", receivedAt:now.toISOString() };
  const captured = CyberbossApp.prototype.captureSupervisionArrangement.call(app, message);
  const prepared = buildMergedInboundPrepared({ messages:[clonePreparedInboundMessage(buildInboundDraft(captured))],
    trailingPrepared:buildInboundDraft({text:"嗯"}) });
  assert.match(prepared.text, /2026-12-14 17:00 Asia\/Shanghai/);
  const reminder = new ReminderService({ config:{reminderQueueFile:path.join(stateDir,"reminders.json")} });
  const host = new ProjectToolHost({ services:{reminder},runtimeContextStore:{resolveActiveContext:()=>null} });
  for (const dueAt of ["2026-12-14T17:00:00+08:00","2026-12-15T05:00:00+08:00"]) {
    const result = await host.invokeTool("cyberboss_reminder_create",{dueAt,text:"改简历"},
      {turnId:"test",senderId:"owner", recordedFollowups:prepared.recordedFollowups});
    assert.equal(result.data.reused,true);
    assert.equal(result.data.id,plan.list()[0].id);
    assert.equal(result.data.dueAtMs,Date.parse("2026-12-14T17:00:00+08:00"));
    assert.match(result.text,/17:00/);
  }
  const replay = CyberbossApp.prototype.captureSupervisionArrangement.call(app, message);
  assert.deepEqual(replay.recordedFollowups, captured.recordedFollowups);
  assert.equal(plan.list().length,1);
  assert.equal(reminder.queue.listDue(Infinity).length,0);
  const due = new SystemMessageDispatcher({config:{}}).buildPreparedMessage({
    source:"conversation",createdAt:plan.list()[0].dueAt,text:plan.list()[0].prompt });
  assert.match(due.text,/17:00/);
  assert.doesNotMatch(due.text,/什么都没做就用 silent/);
});
