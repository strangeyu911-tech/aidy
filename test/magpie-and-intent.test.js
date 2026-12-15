"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { CyberbossApp } = require("../src/core/app");
const { extractExplicitCheckpoint } = require("../src/core/explicit-checkpoint");
const { magpieOptions } = require("../src/desktop/renderer/model-settings-model-picker");
const { normalizeModels } = require("../src/adapters/runtime/api/protocol-client");

test("Magpie verification honors input modalities independently of image output", () => {
  const models = normalizeModels([
    { id: "workbuddy/deepseek-v4.1-flash", modalities: { input: ["text", "image"], output: ["text"] } },
    { id: "workbuddy/text", modalities: { input: ["text"], output: ["image"] } },
    { id: "workbuddy/unknown" },
  ], "magpie-workbuddy");
  assert.deepEqual(models.map(m => m.inputModalities), [["text", "image"], ["text"], []]);
});

test("past activity and commentary do not schedule explicit or inferred follow-ups", () => {
  const app = { desktopStateStore: { get: () => ({}) }, supervisionPlanStore: {
    add: () => assert.fail("unexpected follow-up"),
  }};
  for (const text of ["一个小时前，大约五点二十左右去买菜了", "半小时前去吃饭了",
    "晚上9:40没睡不是很正常嘛", "晚上九点四十还没睡", "昨天八点在看书"]) {
    const msg = { text, provider: "weixin" };
    assert.equal(CyberbossApp.prototype.captureSupervisionArrangement.call(app, msg), msg);
  }
  const now = new Date("2026-12-15T21:44:00+08:00");
  for (const text of ["明早八点做计划", "昨天五点去买菜了，明早八点提醒我", "明早八点提醒我看看还有没有没做完的事"]) {
    assert.equal(extractExplicitCheckpoint(text, { now }).dueAt, "2026-12-16T00:00:00.000Z");
  }
});

test("Magpie lists the entire WorkBuddy catalog and searches independently of selection", () => {
  const flash = "workbuddy/deepseek-v4.1-flash";
  const models = [{ id: flash }, { id: "workbuddy/hy4flash-free" }, { id: "workbuddy-ai/other" }];
  assert.equal(magpieOptions(models).length, 2);
  assert.deepEqual(magpieOptions(models, "DeepSeek Flash").map(m => m.id), [flash]);
  assert.deepEqual(magpieOptions(models, "unknown"), []);
  assert.equal(magpieOptions(models, "").length, 2);
});
