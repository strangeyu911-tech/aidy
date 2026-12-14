const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { CyberbossApp } = require("../src/core/app");
const { StreamDelivery } = require("../src/core/stream-delivery");
const { SupervisionPlanStore } = require("../src/core/supervision-plan-store");
const { SystemMessageDispatcher } = require("../src/core/system-message-dispatcher");
const { SupervisionDispatcher, resolveRandomBackoff } = require("../src/desktop/supervision-dispatcher");
const { ConversationStore } = require("../src/adapters/runtime/api/conversation-store");
const { sendText } = require("../src/adapters/channel/weixin/api");

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "aidy-checkin-"));
const now = new Date("2026-12-14T15:27:00+08:00");
const send = JSON.stringify({ action: "send_message", message: "现在最想推进哪件事？" });
async function deliver({ text = send, error, refreshed = false, manual = false } = {}) {
  const store = new SupervisionPlanStore({ stateDir: temp() });
  if (!manual) store.add({ id: "random:1", source: "random", dueAt: now.toISOString(), state: "completed", outcome: "queued" });
  const message = manual ? { id: "manual-checkin:1", source: "manual" } : { id: "supervision:random:1", source: "random" };
  const calls = [], deferred = [], logged = [];
  const sessionStore = { findBindingForThreadId() {}, clearApprovalPrompt() {} };
  const streamDelivery = new StreamDelivery({
    channelAdapter: {
      async sendText(payload) {
        calls.push(payload.contextToken);
        if (calls.length === 1 && error) throw error;
        return { ret: 0 };
      },
      getKnownContextTokens: () => ({ user: refreshed ? "fresh" : "original" }),
    },
    sessionStore, sameTokenRetryDelayMs: 0,
    onDeferredSystemReply: entry => deferred.push(entry),
    onSystemReplyDelivered: entry => logged.push(entry),
  });
  const app = Object.assign(Object.create(CyberbossApp.prototype), {
    streamDelivery, supervisionPlanStore: store, activeTurnRecords: new Map(),
    turnGateStore: { releaseThread() {} }, runtimeAdapter: { getSessionStore: () => sessionStore },
    systemMessageByRunKey: new Map([["thread:turn", message]]),
    flushPendingInboundMessages() {}, flushPendingSystemMessages() {}, stopTypingForThread() {},
    logSystemMessageEvent() {}, logRuntimeDiagnostic() {},
  });
  const payload = { threadId: "thread", turnId: "turn" };
  streamDelivery.bindReplyTargetForTurn({ ...payload, target: { userId: "user", contextToken: "original", provider: "system" } });
  await app.handleRuntimeEvent({ type: "runtime.turn.started", payload });
  await app.handleRuntimeEvent({ type: "runtime.turn.completed", payload: { ...payload, text } });
  return { calls, logged, deferred, checkpoint: store.list()[0] };
}

test("WeChat acknowledgement is required for a successful checkpoint", async () => {
  const ok = await deliver();
  assert.equal(ok.checkpoint.outcome, "delivered");
  assert.equal(ok.logged.length, 1);
  const silent = await deliver({ text: '{"action":"silent"}' });
  assert.equal(silent.checkpoint.outcome, "silent");
  assert.equal(silent.calls.length, 0);
  const failed = await deliver({ manual: true, error: new Error("network") });
  assert.equal(failed.checkpoint.outcome, "send_failed");
  assert.equal(failed.checkpoint.source, "manual");
  assert.equal(failed.logged.length + failed.deferred.length, 0);
  assert.equal(failed.calls.length, 1);
});

test("check-ins recover once on context refresh, never append expired drafts", async () => {
  const error = Object.assign(new Error("provider rejected"), { ret: -2, errcode: 0 });
  const failed = await deliver({ error });
  assert.equal(failed.checkpoint.outcome, "context_expired");
  assert.deepEqual(failed.deferred, []);
  const retried = await deliver({ error, refreshed: true });
  assert.equal(retried.checkpoint.outcome, "delivered");
  assert.equal(retried.logged.length, 1);
  assert.deepEqual(retried.calls, ["original", "fresh"]);
});

test("only retry first-chunk pre-connect failures, never ambiguous or partial sends", async () => {
  for (const [code, sentChunks, attempts] of [["ECONNREFUSED",0,2], ["ECONNRESET",0,1], ["EAI_AGAIN",1,1]]) {
    const error = Object.assign(new Error("network"), { sentChunks, cause: { code } });
    const result = await deliver({ error });
    assert.equal(result.calls.length, attempts);
    assert.equal(result.deferred.length, 0);
  }
});

test("a late enqueue acknowledgement cannot replace delivery evidence", () => {
  const plan = new SupervisionPlanStore({ stateDir: temp() });
  plan.add({ id:"random:one", source:"random", dueAt:now.toISOString() });
  plan.update("random:one", { state:"completed", outcome:"delivered" });
  plan.update("random:one", { state:"completed", outcome:"queued" });
  assert.equal(plan.list()[0].outcome, "delivered");
});

test("text send preserves WeChat RPC code through the provider boundary", async t => {
  t.mock.method(global, "fetch", async () => new Response('{"ret":-2,"errcode":0}'));
  await assert.rejects(sendText({ baseUrl: "https://test.invalid/", token: "fake", toUserId: "test", text: "test", contextToken: "fake" }),
    { ret: -2, errcode: 0 });
});

test("the five morning attempts do not count as ignored messages", () => {
  const history = ["send_failed","silent","silent","send_failed","silent","queued"].map(outcome =>
    ({ source:"random", outcome, state:"completed", updatedAt: now.toISOString() }));
  assert.deepEqual(resolveRandomBackoff(history, now), { multiplier:1, streak:0, capped:false });
  const dispatcher = new SupervisionDispatcher({
    config: { systemMessageQueueFile: path.join(temp(), "queue.json"), checkinConfigFile: path.join(temp(), "range.json") },
    planStore: { list: ({state}) => state ? [] : history, add: item => item },
    desktopStateStore: { get: () => ({ desiredState: "running", randomCheckinsEnabled:true, quietHours:{enabled:false} }) },
  });
  assert.equal(dispatcher.ensureRandomCheckpoint(now), null);
  const after = new Date(now.getTime() + 120000);
  assert.ok(Date.parse(dispatcher.ensureRandomCheckpoint(after).dueAt) <= after.getTime() + 45 * 60000);
});

test("check-ins keep the local time, omit the conflicting idle rule and stay out of chat history", () => {
  const dispatcher = new SystemMessageDispatcher({ config: { workspaceId: "test" } });
  const { text } = dispatcher.buildPreparedMessage({ id:"manual-checkin:1", createdAt:now.toISOString(), text:"synthetic" });
  assert.match(text, /15:27/);
  assert.match(text, /点击了立即查岗/);
  assert.doesNotMatch(text, /什么都没做就用 silent/);
  const filePath = path.join(temp(),"history.json");
  const scope = { runtimeId:"builtin-api", profileId:"test", modelId:"test", secretGeneration:0 };
  const store = new ConversationStore({ filePath });
  for (const [input, checkin] of [[text,true],[text+" The user explicitly asked for a check-in right now.",false],["hello",false]]) {
    const turn = store.beginTurn(scope, {role:"user",content:input}, {conversationId:"thread",checkin});
    store.commitAssistant(turn.id, { role:"assistant", content:input==="hello" ? "hi" : send });
  }
  const resumed = new ConversationStore({ filePath }).resume(scope,{conversationId:"thread"});
  assert.deepEqual(resumed.messages.map(m=>m.content), ["hello","hi"]);
  assert.equal(resumed.turns.length,3);
});
