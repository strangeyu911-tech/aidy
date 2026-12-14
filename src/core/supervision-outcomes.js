/**
 * Single source of truth for supervision checkpoint `outcome`.
 *
 * Before this module existed the vocabulary was defined three times and the
 * three copies disagreed:
 *
 *   - `supervision-policy.js` returned `suppressed_quiet`, `stale_quiet_hours`,
 *     `deferred_quiet_hours`, `not_pending`, `service_stopped`;
 *   - `supervision-plan-store.js` accepted none of the last four, and threw on
 *     them from `update()`;
 *   - `renderer.js` only knew five labels, and wrote `cancelled_by_user`, which
 *     the store also rejected.
 *
 * The consequence was not cosmetic: the dispatcher runs inside a 1s
 * `setInterval`, so every quiet-hours window produced a throw per second and
 * left every due checkpoint untouched (P0-04), and the "cancel reminder" button
 * failed 100% of the time (P0-05).
 *
 * Rules for changing this file:
 *   1. Adding a value here is the *only* way to make `planStore.update()`
 *      accept it. There is no per-caller allowlist.
 *   2. Every value needs a label in `SUPERVISION_OUTCOME_LABELS`. The contract
 *      test (`test/supervision-outcome-contract.test.js`) asserts that the
 *      label map and the vocabulary stay in sync, and that the copy inlined in
 *      `desktop/renderer/renderer.js` matches this file byte for byte.
 *   3. Removing a value is a migration, not an edit: historical files keep the
 *      old strings verbatim (see `normalizeCheckpoint`), so readers must keep
 *      tolerating them.
 */

/**
 * Ordered on purpose: reading order roughly follows the checkpoint lifecycle,
 * which makes diffs against `supervision-policy.js` easy to review by eye.
 *
 * `not_pending` and `service_stopped` describe "we deliberately did not act",
 * not "we acted and this is the result". They are in the vocabulary so that the
 * contract test can assert *every* policy output is writable, which is what
 * keeps a future dispatcher change from re-opening P0-04.
 */
const SUPERVISION_OUTCOMES = Object.freeze([
  "", // no outcome recorded yet (fresh checkpoint, or pre-vocabulary file)
  "queued", // handed to the delivery queue
  "delivered",
  "silent",
  "send_failed",
  "context_expired",
  "invalid_reply",
  "model_retry",
  "deferred_quiet_hours", // due inside quiet hours, moved to the window end
  "suppressed_quiet", // user set desiredState=quiet, checkpoint dropped
  "suppressed_quiet_hours", // random check-in dropped inside quiet hours
  "stale_quiet_hours", // quiet-hours backlog older than the grace period
  "pending_activity", // skipped because a delivery is already in flight
  "target_unavailable", // no reachable WeChat conversation to send to
  "newer_arrangement", // superseded by a newer checkpoint for the same task
  "cancelled_by_user", // cancelled from the control center
  "planning_created", // absorbed into a daily plan
  "external_rescheduled", // dueAt replaced by an external sync source
  "archived", // retired without being delivered
  "not_pending", // policy saw a non-pending checkpoint; nothing to do
  "service_stopped", // policy saw desiredState=stopped; held
]);

/**
 * Chinese copy for the control center. `queued` used to render as "已执行",
 * which claimed delivery for something that had only been enqueued — the same
 * "declaration before fact" pattern that produced the other P0s. It now says
 * what actually happened.
 *
 * Kept as a plain object (not a Map) so the contract test can serialise it and
 * so a future preload bridge could hand it to the renderer unchanged.
 */
const SUPERVISION_OUTCOME_LABELS = Object.freeze({
  "": "已记录",
  queued: "已交给艾迪",
  delivered: "微信已接收",
  silent: "这次选择不打扰",
  send_failed: "微信发送失败",
  context_expired: "微信会话失效，请在微信给艾迪发一句话",
  invalid_reply: "回复格式异常，未发送",
  model_retry: "模型未响应，等待重试",
  deferred_quiet_hours: "已顺延到静默结束",
  suppressed_quiet: "静默模式已跳过",
  suppressed_quiet_hours: "静默时段已跳过",
  stale_quiet_hours: "静默期已过期",
  pending_activity: "因近期活动跳过",
  target_unavailable: "未找到送达目标",
  newer_arrangement: "已按新安排替代",
  cancelled_by_user: "用户已取消",
  planning_created: "已并入日程计划",
  external_rescheduled: "已按外部时间调整",
  archived: "已归档",
  not_pending: "状态已变更",
  service_stopped: "服务已停止",
});

const SUPERVISION_OUTCOME_SET = new Set(SUPERVISION_OUTCOMES);

/** True when `value` may be persisted by `SupervisionPlanStore.update()`. */
function isWritableOutcome(value) {
  return SUPERVISION_OUTCOME_SET.has(typeof value === "string" ? value.trim() : "");
}

/** Label lookup with a caller-visible fallback for legacy on-disk values. */
function describeOutcome(value) {
  const key = typeof value === "string" ? value.trim() : "";
  return SUPERVISION_OUTCOME_LABELS[key] || (key || SUPERVISION_OUTCOME_LABELS[""]);
}

module.exports = {
  SUPERVISION_OUTCOMES,
  SUPERVISION_OUTCOME_LABELS,
  SUPERVISION_OUTCOME_SET,
  isWritableOutcome,
  describeOutcome,
};
