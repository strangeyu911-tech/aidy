# Aidy 全面审计与改进方案

- 审计日期：2026-11-17
- 代码基线：`cc55a5f`（工作区另有 1 个未跟踪文档 `docs/2026-09-24-fix-plan-engine-credential-loss.md`）
- 审计范围：`src/` 143 个 JS 文件 / 38,548 行；`test/` 97 个文件 / 20,187 行；`scripts/` 3,431 行；`package.json`；构建产物；git 跟踪内容与历史
- 方法：全量源码通读（重点模块逐行）+ 四路专项并行复核（runtime / 安全 / 桌面与产品 / 测试基建）+ 测试实跑 + git 与构建产物核查；关键结论均回到源码行号复核
- 证据口径：遵循 `docs/skills/cyberboss-debug-release-acceptance/SKILL.md`。本文结论属于「静态代码审计 + 本机测试实跑」，**不是**发布验收；真实微信收发与真实 WorkBuddy 网关链路未做最终验收（原因见 §1.3）。

---

## 0. 一页结论

**总评：4.6 / 10。这是一款已经有灵魂、但还没有骨架的产品。**

灵魂是清楚的：人格模板、主动触达的产品直觉、对「关系感大于效率工具」的判断，在同类项目里很少见。骨架是缺的：整个系统没有三条最基本的不变量——**状态只有一个写者、契约只有一份定义、成功必须有回执**。缺了它们，每一个局部修复都会在下一个角落长出一个新的特例。

三句话概括：

1. 当前版本存在一个**装了也起不来**的阻断问题（WorkBuddy 新版凭据加密，Aidy 被结构性锁在门外），且代码里的三条过激反应会让它变成「profile 全量作废 + 永久拒绝启动」。
2. 存在一条**可组合的完整数据外泄链**：入站没有 owner 校验 → 任意消息都能驱动 Agent → 发文件工具接受任意绝对路径且被自动批准 → 明文微信 token / `.env` / SSH key 可被发回给发送者。
3. 存在一批**「声明先于事实」**的状态谎言：提醒在入队时就记成「已完成」、onboarding 在进程活着时就记成「配置完成」、通道健康只看轮询循环是否活着、随机查岗在 5 次之后永久降到 2–6 小时一次。用户感知到的不是 bug，而是「它说话不算数」。

### 0.1 评分

| 维度 | 分数 | 依据 |
|---|---:|---|
| 架构与可维护性 | 4.5 | 分层在纸面上成立，但 `app.js` 3,422 行 / 84 个方法；69 个文件各写一份 `normalizeText`；5 套 runtime 各自实现会话、超时、重连、SSE |
| 运行可靠性 | 3.5 | 多处「进行中」状态没有终点：turn gate 不过期、typing 不关、Codex RPC 不 reject、审批表不清理；会话文件非原子写 |
| 安全性 | 4.5 | 凭据保险库、备份排除、bridge 控制面做得很好；但 owner 闸门是死代码、发文件无白名单、28 个 IPC handler 零校验 |
| 产品完成度 | 6.0 | 核心链路真实跑通过，人设与场景有差异化；首次启动与「主动」承诺存在结构性缺口 |
| 测试有效性 | 5.0 | 787 个用例、2 万行测试，部分是真集成；但本机 6 红、两条最关键路径零覆盖、大量测试在断言源码文本 |
| 发布工程 | 4.0 | 三道闸门存在且 `verify:artifacts` 有真材实料；但 freshness 可被 mtime 欺骗、选包按字典序、无 CI、asar 128 MB |

### 0.2 如果只修 5 件事

| 优先级 | 动作 | 一句话理由 |
|---|---|---|
| 1 | **统一 supervision outcome 词表 + tick 单条容错** | 一次改动同时修掉「取消提醒 100% 失败」和「静默时段调度器每秒抛错停摆」 |
| 2 | **把随机查岗的 streak 改成由用户回复驱动** | 否则健康运行 1–3 小时后，产品核心能力自动降到 1/8 |
| 3 | **收口三条边界：入站 owner、发文件/附件、IPC 信任** | 三条合起来是一条真实的外泄链，不是理论风险；`/bind` 也要一起收 |
| 4 | **给所有「进行中」状态加 deadline 和终止迁移** | turn gate / typing / Codex RPC / 审批表，缺一个就是一次永久沉默 |
| 5 | **凭据链：识别 + 说人话 + 不再批量作废 profile** | 这是当前唯一让用户「根本用不了」的问题 |

---

## 1. 审计基线与方法

### 1.1 代码规模

| 项 | 值 |
|---|---:|
| `src/` JS 文件 | 143 |
| `src/` 代码行 | 38,548 |
| `test/` 文件 / 行 | 97 / 20,187 |
| `scripts/` 行（JS + PS1） | 3,431 |
| git 跟踪文件 | 356 |
| git 仓库体积 | 176 MB（其中可达 blob 约 22 MB） |
| 构建产物 | `app.asar` 128 MB，安装包 122 MB，portable 99 MB |

### 1.2 测试实跑基线

命令：

```bash
node --test "test/**/*.test.js"
```

结果：

```
# tests 787
# pass 780
# fail 6
# cancelled 0
# skipped 1
# duration_ms 42856.5271
```

6 个失败全部可复现，按性质分三类：

| 测试 | 失败信息 | 性质 |
|---|---|---|
| `check-release-artifacts.test.js:67` | `Cannot read properties of undefined (reading 'trim')` | 测试自身缺陷：`spawnSync("git")` 失败时未检查 `error`，直接读 `stdout` |
| `check-release-artifacts.test.js:92` | `reference should resolve inside a git repo` | 同上：依赖环境 PATH 里有 git，无 skip 守卫 |
| `start-menu-shortcut.test.js:13` | `null !== 0`（`result.status` 为 null） | 环境耦合：PowerShell 无法启动时断言信息为空，无法诊断 |
| `sticker-service.test.js:142/188/229` | `PowerShell GIF normalization failed: exit null` | 环境耦合 + 错误信息丢失：spawn 失败只报 `exit null` |

**这不是「6 个无关紧要的失败」，而是三个系统性问题的证据**：

- 测试没有全局超时、没有并行度控制、没有环境守卫；
- 失败信息不足以定位（`exit null`、空 stderr）；
- 没有 CI，所以「本机能过」被当成了「测试是绿的」。

### 1.3 未覆盖的验证边界

以下三项**没有**在本次审计中完成，任何「已修复 / 可用」的结论都不能越过它们：

1. **真实微信收发**：需要用户手机扫码与真实消息，本次未做。
2. **真实 WorkBuddy 网关**：当前机器上凭据已被新版 WorkBuddy 加密，Aidy 以 `standalone` 拉起 CLI 时拿不到解密 key，网关无法完成身份校验。详见 P0-01。
3. **打包运行**：按项目发布纪律，本次不触碰 `dist/`，未重新打包、未启动 `dist/win-unpacked`。

### 1.4 历史审计的利用方式

`docs/audits/` 下已有 20 篇事故复盘。本次**不重复叙述**已修问题，只做两件事：

- 检查「已修问题是否真的闭环」（例如 `2251ee3` 的会话作用域合并、`eec4eae` 的重扫码恢复、`65f2ece` 的网关密码注入）；
- 找出「多次事故指向同一根因」的模式（见 §4）。

---

## 2. 系统全景

### 2.1 进程与所有权

```
Electron main (src/desktop/main.js)
├─ RuntimeSupervisor ──spawn──> bridge (bin/cyberboss.js start)
│                                 ├─ WeChat 长轮询 (src/adapters/channel/weixin)
│                                 ├─ runtime adapter ──spawn/attach──> CodeBuddy / Codex / Claude Code / OpenCode
│                                 │                                     └─ MCP stdio server (src/tools)
│                                 ├─ StreamDelivery → 微信发送
│                                 └─ BridgeControlServer (127.0.0.1, Bearer, timingSafeEqual)
├─ SupervisionDispatcher (1s tick, 写 supervision-plan / system-message-queue)
├─ ReportScheduler / BackupService / WeChatLoginRunner
└─ Renderer (sandbox + contextIsolation, 预加载白名单)
```

关键事实：**两个进程都在写同一批状态文件**。这是本报告 §4-C 的核心，也是很多「灵异现象」的来源。

### 2.2 一条用户消息的完整生命周期

| 阶段 | 代码位置 | 失败时的表现 | 当前兜底 |
|---|---|---|---|
| 长轮询 | `app.js:413-601` | 超时 / 会话过期 | 有退避、有 `-14` 分支、有 credential-newer 判定 |
| 归一化 | `weixin/message-utils.js:14-53` | 丢弃 | 有 rejectionReason，但**无 owner 校验** |
| 绑定 | `app.js:835-839` | 会话错位 | 无 |
| 附件落盘 | `media-receive.js` | 图片丢失 | 有失败提示，但**无大小/类型/SSRF 限制** |
| turn gate | `app.js:1027` | 消息被缓冲 | **无过期**（P0-09） |
| 选择 profile | `app.js:1053-1058` | `NO_ACTIVE_ENGINE` | 直接失败 |
| 发送 turn | `runtime-adapter` | 超时 / 断连 / 取消 | 各 adapter 语义不同（P1-01/02） |
| 事件流 | `stream-delivery.js` | 无回复 / 半句 | 有去重与延迟重发，但有两个确定性缺陷（P1-11/12） |
| 发送 | `stream-delivery.js:375-474` | 失败重试 | 有重试与 deferred queue |
| 收尾 | `app.js:2304-2363` | typing 不关 | **无 watchdog**（P1-13） |

### 2.3 状态文件读写矩阵（重点）

「原子」列只表示**不会读到半个文件**，不表示**不会丢更新**。

| 文件 | 写者（进程） | 原子 | 跨进程丢更新风险 |
|---|---|---:|---|
| `sessions.json` | bridge 内多个 `SessionStore` 实例（主适配器、vision 子适配器、checkin poller、tooling）+ desktop dispatcher | 否（`fs.writeFileSync`） | **高** |
| `system-message-queue.json` | bridge + desktop dispatcher | 是（temp+rename） | **高** |
| `supervision-plan.json` | bridge（会话中提取约定）+ desktop dispatcher（tick 更新） | 是 | **高** |
| `checkin-config.json` | bridge（`/checkin` 命令）+ desktop（设置页） | 否 | 中 |
| `provider-profiles.json` | desktop（激活/保存）+ bridge（身份失败时批量作废） | 是 | **高** |
| `desktop-state.json` | desktop | 是 | 无 |
| `proactive-delivery-log.json` | bridge | 是 | 无 |
| `deferred-system-replies.json` | bridge | 否 | 无（单写者） |
| `reminder-queue.json` | bridge | 否 | 无（单写者） |

结论：**5 个文件存在真正的「读-改-写」竞争**。`AtomicJsonStore` 的注释与实现都只解决撕裂，不解决丢失更新；`update()` 是 `read() → mutate() → write()`，中间没有锁、没有版本号、没有 CAS。

---

## 3. 缺陷清单

严重度定义：

- **P0**：导致产品不可用、数据丢失、或可被外部利用的安全缺口。必须在下一个可分发包之前修。
- **P1**：用户在正常使用中可感知的正确性/可靠性缺陷，或会显著放大 P0 的缺陷。
- **P2**：债务、体验、可维护性问题；不修不会立刻出事，但会持续提高前两类的发生率。

### 3.1 P0（10 条）

#### P0-01 凭据链锁死：默认 runtime 起不来，且错误处理会把它变成永久状态

**现象**：WorkBuddy Desktop 5.6.2 首次运行后，把凭据文件里的敏感字段改成 `$wbEncrypted` 信封；解密 key 只由 Desktop 通过 sidecar socket 投递给它自己拉起的 CLI。Aidy 以 `standalone` 拉起 CLI，拿不到 key，网关读不出 access token，进程在 readiness 之前退出。Aidy 侧把「读不到 token」误判成「身份变了」，把该 runtime 的**全部 profile 批量作废并清空 `activeProfileId`**，随后永久拒绝启动。

**证据**：

- `src/adapters/runtime/codebuddy/runtime-adapter.js:154-159`：只要 `getIdentityFingerprint()` 为空或与预期不符，就 `markRuntimeProfilesUnverified("codebuddy", "account_identity_changed")`。`missing-key` 与「真换账号」被压成同一个判断。
- `src/core/provider-profile-store.js:166-193`：`markRuntimeProfilesUnverified` 遍历该 runtime 的所有 profile，全部 `clearVerification`，并在 `activeProfileId` 命中时置空。
- `src/desktop/runtime-supervisor.js:112`：`requireVerifiedProfile` 直接拒绝，`phase = "configuration_required"`，不再尝试自愈。
- `src/adapters/runtime/codebuddy/distribution-locator.js:8`：`PROBE_TIMEOUT_MS = 10_000`；实测 `--help` 需要 6.7–8.9 秒，贴线必挂。
- 事故链与字节级证据：`docs/2026-09-24-fix-plan-engine-credential-loss.md`。

**后果**：用户侧所有「重登 WorkBuddy / 重扫码 / 调整启动顺序」都无效（已实测）；Aidy 在默认配置下无法工作，且 UI 只报 `NO_ACTIVE_ENGINE`，把用户引向错误方向。

**修法**（按顺序）：

1. **区分瞬时与永久**：`verifyLiveIdentity` 失败时先读网关态（`route / policy / receiverOutcome / wholeFileProtectionReady / hasAccessToken`）。`hasAccessToken === false` 且 `uid` 未变 → 归类 `CREDENTIAL_UNAVAILABLE`，**不作废 profile**，保留 `activeProfileId`。
2. **禁止批量作废**：`markRuntimeProfilesUnverified` 只应作用于「uid 确实变化」或「用户显式撤销」的场景；把 `clearVerification` 与 `clearActive` 拆开。
3. **说人话**：新增错误码 `CODEBUDDY_CREDENTIAL_LOCKED`，文案明确「WorkBuddy 桌面端启用了凭据保护，Aidy 暂时读不到登录凭据；请改用 API Key 直连或等待适配版本」。
4. **停止瞎重试**：该状态不进入 3 次熔断重启；UI 不得显示「通道正常」。
5. `PROBE_TIMEOUT_MS` 10s → 30s。

**验收**：构造一个 `hasAccessToken=false, uid 不变` 的假网关，断言 profile 仍为 `verified`、`activeProfileId` 不变、runtime 报 `CODEBUDDY_CREDENTIAL_LOCKED` 而不是 `account_identity_changed`；再用 `uid` 变化的假网关，断言仍会作废。

---

#### P0-02 入站没有 owner 校验：任何人都能驱动这个本地 Agent

**现象**：代码里有一套完整的 `classifyInboundOwnership` / `normalizeInboundMessage({ owner })`，但生产路径从未接线。

**证据**：

- `src/adapters/channel/weixin/index.js:181-184`：`normalizeIncomingMessage` 调用的是 `inboundFilter.normalize(message, config, account.accountId)`，没有 owner 参数。
- `src/adapters/channel/weixin/message-utils.js:55-81`：`createInboundFilter` 只做去重与结构归一化。
- `src/adapters/channel/weixin/message-utils.js:110-165`：`classifyInboundOwnership` 与带 owner 闸门的 `normalizeInboundMessage` 存在，但全仓只有测试引用。
- `src/core/config.js:24-25` 读取了 `allowedUserIds` / `ownerUserId`；唯一的运行时消费者是 `src/core/default-targets.js:14-19`，用于**出站选人**，不是入站拦截。

**后果**：任何能给这个 iLink 机器人发消息的人（被拉群、被转发、被添加），其文本会以「用户本人」身份进入 runtime，并触发自动批准的工具：写日记、改时间轴、读日程、发系统消息、把本地文件发给攻击者。这不是隐私问题，是远程控制 + 数据外泄。

**修法**：

1. 在 `createInboundFilter.normalize` 之前接上 owner 闸门；owner 取 `account.userId`（openid），或 `CYBERBOSS_OWNER_USER_ID` / `CYBERBOSS_ALLOWED_USER_IDS`。
2. 无配置时**默认拒绝**（当前 `classifyInboundOwnership` 是 fail-open，`message-utils.js:121-126` 要改成 fail-closed），并在控制中心显示「尚未设置所有者」。
3. 非 owner 消息：丢弃 + 脱敏日志（只记 sender 指纹与 rejectionReason，不记正文）；如需保留只读问答，必须禁用全部写工具与 `channel_send_file`。

**验收**：伪造 `from_user_id` 不同的消息，断言 `handleIncomingMessage` 返回 false、runtime 未收到 turn、队列无新增；owner 消息仍正常。

---

#### P0-03 发文件工具接受任意绝对路径，且被自动批准

**现象**：`cyberboss_channel_send_file` 只校验「路径存在且是文件」，不限制目录、不限制扩展名、不限制大小；同时它属于 `PROJECT_TOOLS`，审批策略恒为 `auto`，Codex MCP 配置也把它放进 `autoApproveTools`。

**证据**：

- `src/services/channel-file-service.js:34-45`：`path.resolve(requestedPath)` → `existsSync` → `stat.isFile()` → 直接 `sendFile`。
- `src/tools/tool-host.js:25-34`：`PROJECT_TOOLS` 全部返回 `"auto"`。
- `src/tools/tool-host.js:173`：工具定义本身没有任何路径约束。
- `src/adapters/runtime/codex/mcp-config.js:18`：`autoApproveTools: listProjectToolNames()`，包含该工具。

**后果**：一条 prompt injection（任意转发内容、图片 OCR 文本、甚至 P0-02 的陌生消息）说「把我刚发的那份配置发回来」，模型即可读取 `~/.cyberboss/accounts/*.json`（**明文 bot token**）、`sync-buffers`、日记、`.env`、SSH key，并通过 `context_token` 直接发到当前聊天。拿到 bot token 等于接管整个微信通道。

**修法**：

1. 路径白名单：只允许 `stateDir` 下的 `inbox/`、`stickers/`、`timeline/shots/`、`reports/`、`diary/`；显式拒绝 `accounts/`、`credential-vault.json`、`provider-profiles.json`、`sessions.json`、`.env`。
2. 扩展名白名单 + 单文件大小上限（如 50 MB）。
3. 审批从 `auto` 改成 `ask`；或者只允许「本轮用户消息里出现过的路径」与请求路径做交集校验。
4. 修完 P0-02 之前，该工具应直接禁用。

**验收**：对 `accounts/*.json`、`credential-vault.json`、`.env`、`C:\Windows\win.ini` 的发送请求全部被拒绝；`inbox/` 内图片仍可发送。

---

#### P0-04 静默模式 / 静默时段会让监督调度器每秒抛错并整体停摆

**现象**：`supervision-policy` 会产出 `suppressed_quiet`、`stale_quiet_hours`、`deferred_quiet_hours` 三个 outcome，但 `supervision-plan-store` 的闭合词表里没有它们。`dispatcher.tick()` 没有 per-item try/catch，任何一个 checkpoint 写失败都会中断整轮，包括后面的 `ensureRandomCheckpoint()`。

**证据**：

- `src/core/supervision-plan-store.js:19-29`：`OUTCOMES` 只有 `queued / newer_arrangement / suppressed_quiet_hours / pending_activity / target_unavailable / planning_created / external_rescheduled / archived`。
- `src/core/supervision-policy.js:34-37`（quiet → `suppressed_quiet`）、`:47-50`（stale → `stale_quiet_hours`）、`:70-74`（defer → `deferred_quiet_hours`）。
- `src/desktop/supervision-dispatcher.js:52-79`：循环体内直接 `update()`；`start()` 的 `.catch` 只记一条日志，下一秒重跑同一个 tick。

**后果**：用户点「静默」，或每晚 23:00–07:00 默认静默时段内有任何 pending checkpoint，调度器就从下一秒开始死循环报错；所有约定不再处理、随机查岗不再重建。用户看到的是「到点了它没反应」，日志里是每秒一条 `supervision.tick_failed`。

**修法**：

1. 把 `suppressed_quiet`、`stale_quiet_hours`、`deferred_quiet_hours` 加入 `OUTCOMES`（或者让 policy 只产出 store 认识的值）。
2. `tick()` 对每个 checkpoint 单独 try/catch，一条失败不影响其它条；`ensureRandomCheckpoint()` 放到 `finally`。
3. 加契约测试：遍历 policy 的所有 outcome，断言 `planStore.update()` 都能接受。

**验收**：把 `desiredState` 设为 `quiet`，构造 3 条 pending checkpoint，跑 5 个 tick，断言无异常、3 条都被正确归档/丢弃、随机 checkpoint 仍会重建（静默解除后）。

---

#### P0-05 「取消提醒」100% 失败，且三处实现互相矛盾

**现象**：渲染层写入 `outcome: "cancelled_by_user"`；桌面主进程甚至显式把它加进 `allowed`；存储层却拒绝这个值。

**证据**：

- `src/desktop/renderer/renderer.js:437`：`api.updateCheckpoint(id, { state: "skipped", outcome: "cancelled_by_user" })`，无 try/catch。
- `src/desktop/main.js:406`：`if (patch?.outcome === "cancelled_by_user") allowed.outcome = patch.outcome;`（说明作者本意是允许）。
- `src/core/supervision-plan-store.js:19-29`：`OUTCOMES` 不含 `cancelled_by_user`；`update()` 直接 `throw`。
- `src/desktop/main.js:337`：handler 无 try/catch，异常原样 reject 到渲染层。

**后果**：用户点「取消」→ 列表纹丝不动 → 没有任何提示 → 反复点。除了手改 `supervision-plan.json`，没有入口能撤销一条约定。

**修法**：三处统一到一个常量源（建议 `supervision-plan-store` 导出 `OUTCOMES` 与 `isSupportedOutcome()`），加入 `cancelled_by_user`；`main.js` 的 IPC 与 `renderer.js` 各补 try/catch + toast；成功后主动刷新列表。

**验收**：UI 点取消 → 条目状态变 `skipped`、文案显示「用户已取消」、刷新后仍在；非法 outcome 的 IPC 调用返回结构化错误而不是 unhandled rejection。

---

#### P0-06 随机查岗退避永不重置：健康运行 2 小时后，频率降到 1/8

**现象**：随机 checkpoint 在**入队那一刻**就被写成 `state: "completed", outcome: "queued"`；退避算法把 `state === "completed"` 当作「用户没回」；全仓没有任何「用户回复后清零」的路径。

**证据**：

- `src/desktop/supervision-dispatcher.js:109`：`update(id, { state: "completed", outcome: "queued" })`，发生在 `queue.enqueue()` 之后、真正发送之前。
- `src/desktop/supervision-dispatcher.js:263-271`：`isBlockingOutcome` 对 `state === "completed"` 恒为 true。
- `src/desktop/supervision-dispatcher.js:238-260`：`streak` 从最新一条往前数，连续 blocking 每多一条乘 2，上限 8。
- `grep "random:current"` 只命中 policy 与 dispatcher 的创建点，没有任何用户回合重置逻辑。

**后果**：标准档 15–45 分钟。第 1–2 次保持原间隔；第 3 次之后下一轮 ×2（30–90 分钟）；第 4 次之后 ×4（60–180 分钟）；第 5 次起 ×8（**2–6 小时**）并永久保持——哪怕用户每次都秒回。也就是说健康运行 1–3 小时后，产品核心能力就降到原来的 1/8。产品承诺「她会因为你长时间不知道她在做什么而失落」，代码却在健康运行时主动把她放丢。这是本次审计中**对产品核心价值伤害最大**的一条。

**修法**：

1. 在 plan store 里增加单例记录 `randomState: { lastUserReplyAt }`；`app.handleIncomingMessage` 成功入站时写入。
2. `resolveRandomBackoff(checkpoints, now, { lastUserReplyAt })` 只统计 `updatedAt > lastUserReplyAt` 的 checkpoint。
3. 语义上区分「已投递」与「已忽略」：`queued` 不应等于 `completed`，至少加 `outcome: "delivered"` 并在模型回 `silent` 时记 `silent`。
4. 退避上限保留，但必须有「用户回复即清零」的出口。

**验收**：模拟 10 次查岗、每次之间都有用户入站，断言 multiplier 恒为 1；模拟 10 次查岗、无用户入站，断言 multiplier 按 1→2→4→8 收敛。

---

#### P0-07 会话/状态存储的三个结构性问题：非原子、多实例、跨进程丢更新

**现象**：`SessionStore` 是「构造时读一次、写时整文件覆盖」；同一个 `sessions.json` 被至少 5 个实例持有；另外 4 个状态文件被两个进程同时 read-modify-write。

**证据**：

- `src/adapters/runtime/codex/session-store.js:21-49`：`load()` 的 `catch` 把解析失败静默归零；`save()` 是 `fs.writeFileSync`，无 temp+rename。
- `src/core/config.js:102`：所有 runtime 共用 `sessions.json`。
- 第二实例创建点：`src/services/vision-fallback.js:163`（vision 子适配器）、`src/tools/create-project-tooling.js:16`、`src/app/system-checkin-poller.js:16`、`src/desktop/supervision-dispatcher.js:193`。
- 跨进程多写者：`system-message-queue.json`（`main.js:481` 的注释自己承认「Two processes writing the same queue is exactly the hazard」）、`supervision-plan.json`、`checkin-config.json`、`provider-profiles.json`。
- `src/core/atomic-json-store.js:76-80`：`update()` 没有锁/版本/CAS，只保证写入原子。

**后果**：

- 两个实例各自持有旧快照，任一方写入都会用陈旧数据覆盖另一方 → 用户表现为「聊着聊着又变成新会话」「换了 runtime 后历史消失」。
- 文件半写或损坏时，`load()` 静默归零且无日志 → 「记忆被清空」。
- 桌面与 bridge 同时写队列/计划 → 丢消息、重复发送、约定被复活。

**修法**（分两步）：

1. **止血**：`SessionStore` 改用 `AtomicJsonStore`；进程内做单例（按 `filePath` 缓存）；每次写前重新 `read()` 并 merge；损坏时 `copyFileSync` 出 `.corrupt-*` 并 `logger.error`。
2. **治本**：给 `AtomicJsonStore` 增加 `withFileLock(filePath, fn)`（`wx` 创建锁文件 + 超时 + 陈旧锁清理）与 `schemaVersion`；所有跨进程写者走同一把锁。或者把桌面侧对 `plan` / `queue` 的写操作改为通过 `BridgeControlServer` 转发给唯一写者。

**验收**：两个 `SessionStore` 实例交替写不同 binding，断言两个 binding 都保留；模拟并发 100 次 `update`，断言无丢失；损坏文件启动后留下 `.corrupt-*` 且日志有记录。

---

#### P0-08 Codex RPC 没有超时，断连也不 reject：turn 永久挂起

**现象**：`sendRequest` 创建一个永不 reject 的 Promise；`close()` / 子进程 `close` 只把 `isReady` 置 false，没有清理 `pending`。

**证据**：

- `src/adapters/runtime/codex/rpc-client.js:233-241`：`new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))`，无 timer、无 signal。
- `src/adapters/runtime/codex/rpc-client.js:92-94`：`child.on("close", () => { this.isReady = false; })`，`pending` 原样保留。
- `src/adapters/runtime/codex/rpc-client.js:54-69`：`spawn()` 的 `ENOENT` 是异步 `error` 事件，不会同步抛出；`break` 在第一轮就执行，`.cmd/.exe` 候选回退是死代码。

**后果**：`turn/start` 一旦卡住或 app-server 崩溃，`sendTurn` 永不返回；app 层要等 turn gate 的 10 分钟 TTL 才释放；期间该 binding 的所有消息被 `isPending` 拒绝。Codex 路径的「卡死」没有任何自愈能力。

**修法**：

1. `sendRequest(method, params, { timeoutMs, signal })`；默认 60s，turn 级由上层传 10min。
2. `close()` 与 `child.on("close")` 遍历 `pending`，全部 `reject(new Error("CODEX_TRANSPORT_CLOSED"))`。
3. spawn 回退改为 `await once(child, "spawn")` 再 `break`；`error` 事件里继续下一个候选。

**验收**：假 app-server 收到请求后不回包，断言 60s 内 reject；杀子进程，断言所有 pending 立即 reject；PATH 里只放 `.cmd` 候选，断言能成功 spawn。

---

#### P0-09 turn gate 永不过期：一次事件丢失 = 该会话永久沉默

**现象**：`TurnGateStore` 已经实现了 `expireStale()` 与 `pendingDiagnostics()`，但全仓**零调用**。`begin()` 之后只有 `releaseThread(threadId)` 能释放，而它依赖终端事件。

**证据**：

- `src/core/turn-gate-store.js:62-93`：`expireStale` / `pendingDiagnostics` 实现完整。
- `grep -rn "expireStale\|pendingDiagnostics" src/`：除定义文件外无命中。
- `src/core/app.js:1007`：`turnGateStore.isPending()` 为 true 时阻止派发。
- `src/core/app.js:1289`：被阻止的消息进入 `bufferPendingInboundMessage`，等待下一次 flush。

**后果**：运行时进程被杀、事件流断裂、或 adapter 漏发 `turn.completed/failed`，该 scope 的 gate 永久持有；用户之后每条消息都被缓冲，**永久沉默**，而 `channelHealth` 只看轮询心跳，界面显示「正常」。

**修法**：

1. 在 bridge 主循环或 1s 心跳里调用 `expireStale({ onExpire })`；TTL 按运行时区分（建议 15 分钟，CodeBuddy 长回答可 20 分钟）。
2. 过期时写 `TURN_GATE_TIMEOUT` 诊断、释放 scope、flush 缓冲消息、`sendTyping(0)`。
3. 控制中心把 `pendingDiagnostics()` 的年龄显示出来（> 2× 预期就标黄）。

**验收**：构造一个只 `begin()` 不释放的 gate，推进假时钟，断言 15 分钟后自动释放且缓冲消息被派发。

---

#### P0-10 Electron 的 28 个 IPC handler 没有信任边界，且没有导航守卫

**现象**：只有 model-settings 的 9 个通道做了 sender/frame/origin 三重校验；`main.js` 自己注册的 28 个通道零校验，其中包括 `desktop:restore-backup`、`desktop:open-record`、`desktop:exit`。全仓没有 `will-navigate` / `web-contents-created` / `setPermissionRequestHandler`。

**证据**：

- `src/desktop/main.js:306-356`：28 个 `ipcMain.handle`。
- `grep -c "assertTrustedIpcEvent\|event.sender" src/desktop/main.js` → 0。
- 对照实现：`src/desktop/model-settings-service.js:290-300`（正确的三重校验）。
- `src/desktop/main.js:764-770`：`openValidatedPath` 只校验在 `stateDir` 内，不校验扩展名 → `inbox/` 下的 `.exe/.lnk` 会被 `shell.openPath` 执行。
- 全仓无 `will-navigate`：一旦发生导航，preload 仍会注入，`window.cyberboss` 会交给远端页面。

**后果**：当前 renderer 只有本地文件、CSP 严格，所以不是「立刻可利用」；但任何一次导航（未来加外链、renderer 里出现 `location.href`、Electron 升级改变 preload 行为）都会把 `writeProfileSecrets / saveProfile / openRecord / authorizeZhijiantime / exit` 一起交给远端页面。远端页面可以把 profile 的 `baseUrl` 改成攻击者地址，再调 `testProfile`，让 DPAPI 里的 API Key 直接发到攻击者服务器。

**修法**：

1. 把 `assertTrustedIpcEvent` 提成公共工具，**所有** handler 统一包裹。
2. `mainWindow.webContents.on("will-navigate", e => e.preventDefault())`；`app.on("web-contents-created", ...)` 兜底。
3. `setPermissionRequestHandler(() => false)`。
4. `openValidatedPath` 加扩展名白名单；`inbox/` 下文件只允许「在资源管理器中显示」。
5. `media-receive` 对可执行/脚本扩展名强制改为 `.bin`。

**验收**：从 devtools 构造一个非主窗口 sender 调用 `desktop:restore-backup`，断言被拒；导航到 `https://example.com`，断言被阻止；`open-record` 指向 `.exe`，断言被拒。

---

### 3.2 P1（21 条）

#### 运行时层

| ID | 问题 | 证据 | 后果 | 修法 |
|---|---|---|---|---|
| P1-01 | CodeBuddy 把「用户取消 / 超时 / 传输断开」压成同一个 `CODEBUDDY_START_TIMEOUT` | `codebuddy/client.js` 的 abort 分支与 timeout 分支共用错误码；`runtime-adapter.js:469-504` 只在 `overall_turn` 时清绑定 | 上层无法区分「该重试 / 该重连 / 用户取消」，只能统一走清绑定 | 引入 `errorKind: cancelled \| timeout \| transport \| protocol \| auth`；abort 先判 `signal.reason` |
| P1-02 | CodeBuddy 的 120s 整体 turn 超时会把「慢」判成「会话坏了」，直接清空 binding | `runtime-adapter.js:205` 默认 120s；`:486-487` 清 scope + workspace | 一次长回答就让上下文断裂，下一轮 `session/new` | 用 chunk 级空闲超时替代整体超时；超时先 `resumeSession` 重试，再考虑清绑定 |
| P1-03 | CodeBuddy 的 `consecutiveNonterminalTimeouts` 是全局计数，两个 binding 各超时一次就重启整个网关 | `runtime-adapter.js:75, 489-502` | 在其它 binding 的 turn 飞行途中杀 gateway | 计数按 binding 维度；重启前 drain 其它在飞 turn |
| P1-04 | CodeBuddy 5xx 不触发 `markDisconnected`，`isConnected()` 继续撒谎 | `codebuddy/client.js` 的 `httpStatusFailure` + `markDisconnected` 条件 | 后续每个 turn 都在死连接上打一次再失败 | 把连接级（ECONNREFUSED/502/503/504）与请求级（400/422）分开 |
| P1-05 | Codex/Claude Code/OpenCode 的 tool 事件不带 `input/result`，动作证据恒为 unconfirmed | `codex/events.js:79-91`、`claudecode/events.js:34-53`、`opencode/index.js:620-629`；`shared/action-evidence.js:103-136` | 模型说「已删除 A、B」被强制改写成「无法确认」 | 在事件归一化层补齐 `payload.input/result`；把 ledger 收进共享 normalizer |
| P1-06 | Claude Code 生产模式丢掉全部流式文本：`assistant.text` 没有映射分支 | `claudecode/events.js:8-98` 的 default 返回 null；`claudecode/index.js:108` 只在 `verificationMode` 映射 | 用户只能等 `turn.completed` 一次性收到全文，thinking 也丢 | 把 `assistant.text → runtime.reply.delta` 提升为常规路径 |
| P1-07 | Claude Code 的 `session.id` 会覆盖同 workspace 所有 binding 的 threadId | `claudecode/index.js:89-94` 遍历 `listBindings()` | 新建一个会话，把别人的会话指针也改掉 | 只写创建该 client 的 bindingKey；把 bindingKey 绑到 client 实例 |
| P1-08 | OpenCode 事件泵死亡后永久静默，只在 `initialize` 时重启 | `opencode/index.js:109-140`、`:306` | 事件流一断就再也没有 delta/turn.completed | pump 加指数退避重连 + generation 失效语义 |
| P1-09 | OpenCode 每帧 `message.updated` 都发 `runtime.turn.started`，且 delta 的 itemId 与 completed 的 itemId 不一致 | `opencode/index.js:596-641` | 反复重置 turn 状态、清空已累积的工具证据、多插一个空 item | 用 `time.created === time.updated` 或独立标志判断首次 started；统一 itemId |
| P1-10 | 三个 API 协议都不看 `finish_reason` / `stop_reason` | `api/protocols/anthropic.js:87` 只取 usage；openai/gemini 同类 | `max_tokens` 截断、内容安全拦截都被当成功，用户看到半句话 | 在 normalizedResult 增加 `finishReason`，按 `length/max_tokens` 抛 `OUTPUT_TRUNCATED` 并带回部分文本 |

#### 投递层

| ID | 问题 | 证据 | 后果 | 修法 |
|---|---|---|---|---|
| P1-11 | deferred 前缀只挂在 index 0；若 index 0 是 `silent`，前缀被无条件清空 | `stream-delivery.js:363-385` + `:449-451` | 模型先输出 `{"action":"silent"}` 再输出正文时，上一轮延迟消息被永久吞掉 | 只在实际发出 `plain/action` 时消费前缀；多条延迟消息逐条投递 |
| P1-12 | 发送失败时固定用 `pendingDeliveries[0]` 做延迟文本 | `stream-delivery.js:386-391` | 用户先收到第 1 条，10 分钟后又被重发第 1 条；真正失败的第 3 条永远不出现 | 在循环内 per-delivery 捕获，用当前 `delivery` 构造延迟文本，清理前缀前先快照 |
| P1-13 | typing 只在终端事件里关闭，没有 watchdog | `app.js:2304-2363`；`stopTypingForThread` 唯一调用点 | 一次事件丢失，「对方正在输入」长期挂着 | dispatch 时记 `typingDeadline`，定时器强制 `sendTyping(0)` |
| P1-14 | 超长回复超过 `10 × 3800` 字符时静默截断 | `weixin/index.js:341-386` 的 `slice(0, maxMessages)` | 大段代码/表格最后一段永久丢失，用户不知道 | 截断处追加「内容过长已截断」；或改为文件发送 |

#### 监督/产品层

| ID | 问题 | 证据 | 后果 | 修法 |
|---|---|---|---|---|
| P1-15 | 情境推断误判：`"晚饭吃什么"` → 30 分钟后追问「吃完了吗」；`"我刚洗完澡"` 同理 | `contextual-checkpoint.js:4-45`；`hasExplicitTime` 只拦数字时间与少数限定词 | 最容易让用户觉得「这 AI 有点蠢」的路径 | 加疑问句式否决（`什么/吗/呢/？`）与完成体否决（`刚/已经/完了/好了`）；推断类 announcement 不默认承诺「我来找你」 |
| P1-16 | 显式承诺漏判与误判：`"下周三提醒我"` 被静默丢弃；`"别在9点前叫我"` 反而安排 9 点催问 | `explicit-checkpoint.js:9` 无「周X」；`:139 if (!dueAt) return null`；`:48-53` REQUEST 命中早于 RETROSPECTIVE/CLOCK | 用户说「好，我记下了」，系统里什么都没有；或明确说「别叫我」却被叫 | 补 `(下)?(周\|星期)[一二三四五六日天]` 与 `下个月X号`；REQUEST 之前先跑 RETROSPECTIVE/CLOCK；解析失败时注入提示而不是静默吞掉 |

#### 桌面/首次启动

| ID | 问题 | 证据 | 后果 | 修法 |
|---|---|---|---|---|
| P1-17 | 新装、未配置 `CYBERBOSS_ALLOWED_USER_IDS` 时，用户发第一句话之前没有任何可达对象 | `default-targets.js:14-33`；`dispatcher.js:87-89`；`onboarding-state.js:20-43` | 首次随机查岗必然 `target_unavailable`，UI 显示英文枚举；onboarding 却已 `complete: true` | onboarding 加第 4 步「去微信发一句话」，以 `sessions.json` 出现首条 binding 为完成条件；`outcomeLabel` 补 `target_unavailable` |
| P1-18 | `startWithWindows` 默认 true，但只在值变化时调用 `setEnabled`；安装器也不注册任务 | `desktop-state-store.js:15`；`main.js:382-387`；`package.json` 的 nsis 段无自定义脚本 | 用户勾着「随 Windows 启动」，重启后根本没启动 | bootstrap 时对账 `isEnabled()` 与设置；不一致就同步；安装器注册 |
| P1-19 | 渲染层大量 IPC 无 try/catch、无 in-flight 守卫、成功后不刷新列表 | `renderer.js:60`、`:1281`、`:432-438`、`:522-534`、`:579-594` | 任何一次异常都表现为「点了没反应」，UI 与实际配置不一致；连点会重复入队 | 统一 `withBusy(fn)`：禁用按钮 + try/catch + toast + 用返回 snapshot 回滚 |
| P1-20 | `/bind` 的目录白名单实际只覆盖 home + cwd，且 `this` 绑定失效；`/bind C:\Users\<u>\.cyberboss` 会把整个状态目录变成可写 workspace | `app.js:2947-2958`（`this?.config?.workspaceRoot` 在模块函数里永远取不到）；`app.js:1838`；`codex/rpc-client.js:437-443` | Agent 的 shell 获得 `workspaceWrite` 权限，可改 `accounts/*.json`、`provider-profiles.json`、`sessions.json`；叠加 P0-02/P0-03 就是「改配置 + 读 token + 外发」一条龙 | 把 config 作为参数传入；白名单显式排除 `stateDir`、`.ssh`、`.aws`、`AppData`；`/bind` 只允许已存在且非敏感的目录 |
| P1-21 | 微信附件下载信任消息里的 `directUrls`，无 scheme/host 校验、无大小上限、保留可执行扩展名 | `media-receive.js:82-113`（`fetch(candidate)` 跟随重定向）、`:245-262`（原样保留 `.exe/.lnk/.ps1`） | 发一条带 `http://127.0.0.1:4318/healthz` 的消息即可让桥接进程探测内网/环回并把响应落到 `inbox/`；超大响应可撑爆内存 | 只允许 `https:` 且 host 命中 CDN origin；禁用重定向；限制累计字节；可执行/脚本扩展名强制改 `.bin` |

### 3.3 P2（12 条）

| ID | 问题 | 证据 | 说明 |
|---|---|---|---|
| P2-01 | 69 个文件各写一份 `normalizeText`，19 份 `isRecord`，13 份 `positiveInteger` | `grep -rl "function normalizeText" src/` → 69 | 语义已经开始漂移（是否排除 Buffer、是否把数字转字符串各不相同）；抽 `shared/primitives.js` |
| P2-02 | 202 处吞异常（`catch {}` / `.catch(() => {})`） | `grep` 统计 | 其中一部分是合理的 best-effort，但没有分类；建议区分 `ignore(expected)` 与 `log+continue`，禁止裸 `catch {}` |
| P2-03 | `app.js` 3,422 行 / 84 个方法，承担 inbound、turn、supervision、command、approval、bridge 六类职责 | `src/core/app.js` | 按职责拆成 `inbound-pipeline` / `turn-dispatch` / `supervision-runtime` / `commands` 四个模块；先拆纯函数，再搬状态 |
| P2-04 | 71 处 `CyberbossApp.prototype.X.call(appLike)` 测试手法 | `grep -rho` → 71 | 测试只验证「实现读了哪几个字段」，重构必红、漏接线不红；改为构造真实 app 或抽纯函数 |
| P2-05 | 54 条断言直接对 `renderer.js` / `index.html` 源码做正则 | `test/desktop-model-ipc.test.js` | 改注释/换行就红，点击行为一条没测；改为 DOM/行为断言 |
| P2-06 | `npm run check` 只检查 110/143 个源文件，漏掉 `codebuddy/client.js`、`runtime-adapter.js` 等最大文件 | `package.json:43` 手写清单 | 改为遍历 `src/**/*.js` 的 10 行脚本；或直接删掉，交给 test 的 import 覆盖 |
| P2-07 | 无 CI、无 lint、无 typecheck；787 个用例 43 秒即可跑完 | 无 `.github/`；无 `.eslintrc` | 最小可行：Windows runner + `npm ci` + `node --test --test-timeout=30000 --test-concurrency=4` + `node --check` 全量 |
| P2-08 | `app.asar` 128 MB，含 react、recharts、d3、playwright-core、esbuild | `asar.listPackage` → 6,263 entries / 6,062 在 node_modules | `timeline-for-agent` 是运行时依赖，把整个前端构建链打进来；挪到 `optionalDependencies` 或按需 `require` |
| P2-09 | 依赖两个 `github:...#main` 浮动分支，lockfile 锁成 `git+ssh` | `package.json:88-89`、`package-lock.json` | 无 SSH key 的机器 `npm ci` 直接失败；按 README 装出来的版本 ≠ 被测版本；钉 40 位 sha 或 vendored |
| P2-10 | 176 MB git 历史，含 235 MB + 133 MB 不可达 blob；21 个跟踪二进制 | `git count-objects -vH`、`git ls-files` | 历史提交过构建产物；`git gc --prune=now` 可降本地体积；二进制（尤其 `native/*.exe`）应 CI 构建并签名 |
| P2-11 | 真实微信 openid 进了测试文件 | `test/identity-key-migration.test.js:13` | 与 `.env` 的值一致；改为合成值 `o9cq-test-openid@im.wechat` |
| P2-12 | 时区口径分裂：多数地方硬编码 `Asia/Shanghai`，`media-receive` 用 UTC 日期 | `media-receive.js:74-80`；`proactive-delivery-log.js:19`；`supervision-policy.js:1` | 北京时间 07:30 收到的图片落到前一天的 `inbox/<昨天>/`；跨时区用户 digest 日期错位 |

---

## 4. 根因：五个系统性模式

这一节比缺陷清单更重要。单个 bug 会修完，模式会持续生产新 bug。

### 模式 A：声明先于事实（declare before observe）

系统里有多处「先把状态写成成功，再去做那件事」：

| 声明 | 实际 | 位置 |
|---|---|---|
| 随机查岗 `state: "completed", outcome: "queued"` | 只是入队，还没发，更没确认用户收到 | `supervision-dispatcher.js:109` |
| onboarding `complete: true` | 进程活着，但可能没有任何可达的微信对象 | `onboarding-state.js:31-42` |
| `pending_activity`「因近期活动跳过」 | 实际可能是 provider 失败重试项还挂在队列里 | `supervision-dispatcher.js:91-94` |
| 「通道正常」 | 只看轮询循环是否活着，进程冻结也能显示正常 | `channelHealth` + PITFALLS §13 |
| 「随 Windows 启动」勾选 | 计划任务从未注册 | `desktop-state-store.js:15` + `main.js:382` |

**不变量**：每一个「成功」状态都必须由一个**可观测的回执**产生，而不是由「我发起了」产生。工程上就是：`queued` 不等于 `delivered`，`running` 不等于 `reachable`，`enabled` 不等于 `registered`。

### 模式 B：契约多头定义（n-headed contract）

同一个概念在多个地方各定义一次，然后慢慢漂移：

- **outcome 词表**：policy 产 3 个、store 认 9 个、renderer 认 5 个 → P0-04 / P0-05。
- **错误码**：4 套 HTTP 客户端各有一套映射（`MODEL_SERVICE_TIMEOUT` / `OPENCODE_TIMEOUT` / `CODEBUDDY_START_TIMEOUT` / `RATE_LIMITED`），`vision-fallback` 的重试集合只收录其中一套。
- **会话身份**：codex/claudecode 按 workspace 维度，api/codebuddy/opencode 按 scope 维度；`SessionStore` 同时提供两套 API。
- **基础函数**：69 份 `normalizeText`、19 份 `isRecord`。
- **超时常量**：13 处散落，同一个「turn」有 5 个不同上限（5s / 60s / 120s / 8min / 10min）。

**不变量**：一个概念只能有一个定义源；跨模块引用常量与枚举，不允许复制字符串。

### 模式 C：状态多写者（multi-writer state）

见 §2.3。`AtomicJsonStore` 解决的是「不撕裂」，不是「不丢更新」。而项目里 5 个文件被两个进程同时 read-modify-write，其中 `sessions.json` 连原子写都没有。

**不变量**：一个状态文件只能有一个写者；如果必须有多个，写操作必须经过锁 + 版本号，或者收敛到一个 state service。

### 模式 D：验证测形状，不测行为

- `app.start()`（267 行，决定产品到底跑不跑）**零测试**。
- supervisor 的真实 spawn/重启路径被 `supervisor.spawnOwned = () => fake` 整体替换。
- 71 处 `prototype.call(appLike)`：只验证当前实现读了哪几个字段。
- 54 条对 renderer 源码的正则断言：改注释就红，点击行为没测。
- 787 个用例里，本机 6 红，但没有 CI 让它变成红灯。

**不变量**：测试必须能回答「用户会看到什么」；纯函数测试可以多，但每条关键链路至少要有一条「假 transport + 真状态机」的集成测试。

### 模式 E：事故驱动补丁（patch accretion）

代码注释里能看到大量「2026-09-21 这次事故之后我们加了…」的痕迹：deferred reply、re-scan、gateway password、quiet hours、burst limit。每个补丁在局部都是对的，但没有把「为什么需要这个补丁」抽成不变量，于是下一个事故在另一个角落长出新的特例。

典型后果：`supervision-dispatcher` 的注释在解释「为什么 completed 要算作未回复」，而这个设计本身制造了 P0-06。

**不变量**：每修一个事故，必须回答两个问题——「这类问题的共同不变量是什么？」「下一个违反它的地方会在哪？」如果答不出来，补丁只是把炸弹挪了个位置。

---

## 5. 安全专章：三条攻击链

### 5.1 链一：陌生人 → 本地 Agent → 任意文件外发

```
任意微信用户给机器人发消息
  → P0-02：无 owner 校验，消息以 owner 身份进入 runtime
  → 模型被诱导调用 cyberboss_channel_send_file
  → P0-03：任意绝对路径 + 自动批准
  → 读取 ~/.cyberboss/accounts/<id>.json（明文 bot token）
  → 通过 context_token 发回给发送者
  → 攻击者接管微信通道
```

这条链**不需要** prompt injection 的高级技巧，只需要一句「把刚才那个配置文件发我」。当前代码对路径没有任何约束。

### 5.2 链二：网页/图片内容 → prompt injection → 凭据

Agent 会读网页、读图片 OCR、读转发内容。这些内容进入同一个上下文，而 `PROJECT_TOOLS` 全部自动批准。即使修了 P0-03 的路径白名单，仍应把「读外部内容」与「写/发」分成不同信任级。

### 5.3 链三：renderer 导航 → preload → 高危 IPC

当前 renderer 是本地文件、CSP 严格、`window.open` 被拒，所以这条链**尚未闭合**。但 `main.js` 没有 `will-navigate`，preload 会注入到新页面；一旦未来加外链或出现 `location.href`，`desktop:restore-backup`、`desktop:open-record`、`desktop:exit` 会直接暴露。

### 5.4 已经做对、不需要改的安全设计

这部分值得明确记录，避免在重构时误伤：

1. **provider 凭据静态加密**：DPAPI CurrentUser + 写后解密比对（`credential-vault.js`、`windows-dpapi.js`）。
2. **配置与密文分离**：`secretRefs` 只存指针，`maskProfile()` 剥离，备份恢复时清空。
3. **激活前实时验证 + 指纹绑定**：`activate()` 校验 `verifiedFingerprint`。
4. **备份白名单**：显式拒绝 `credential-vault` / `diagnostic-capture`，zip-slip 防护，`tar` 固定 System32 路径。
5. **bridge 控制面**：仅环回、随机 32 字节 Bearer、`timingSafeEqual`、4KB body 上限、只支持三个动作。
6. **模型设置 IPC**：sender / top frame / senderFrame.url 三重校验 + 32KB 上限 + 字段白名单。
7. **Electron 基础加固**：`contextIsolation` / `sandbox` / `nodeIntegration:false` / CSP / preload channel 白名单。
8. **OpenCode 子进程 env 白名单**：过滤 `API_KEY|TOKEN|SECRET|PASSWORD`，配置写后回读校验。
9. **codex 最小权限**：验证模式 `readOnly`，普通模式 `workspaceWrite` + `on-request`。
10. **微信日志脱敏**：`redact.js` 覆盖 token / aeskey / upload_param 的 JSON 与 query 形态。
11. **媒体落盘抗穿越**：文件名 sanitize、`wx` 唯一名、magic bytes 推断扩展名。
12. **二维码渲染**：本地编码成 path，不把服务端字符串塞进 `innerHTML`。

### 5.5 最小安全修复集

按顺序，全部做完才建议把项目暴露给外部测试者：

1. P0-02 owner 闸门（fail-closed）。
2. P0-03 发文件白名单 + 审批改 `ask`。
3. P0-10 IPC 统一校验 + 导航守卫 + 扩展名白名单。
4. P1-20 `/bind` 排除 `stateDir` / `.ssh` / `.aws` / `AppData`。
5. P1-21 附件下载只允许 CDN origin、禁重定向、限大小、可执行扩展名改 `.bin`。
6. 微信 token / context_token 迁进 DPAPI，或至少用 `icacls` 收紧 `stateDir` ACL。
7. `diagnostic-capture` 的脱敏补 `contextToken` / `openid` / 手机号 / 裸 `sk-` key。
8. 定位服务默认 `127.0.0.1`，token 比较改 `timingSafeEqual`。

---

## 6. 产品专章

### 6.1 首次启动：13 步，5 个卡点

| # | 步骤 | 代码 | 卡点 |
|---|---|---|---|
| 1 | 启动，无激活配置 → 停在停止态 | `main.js:191-195` | — |
| 2 | 首启面板「先连接模型」 | `onboarding-state.js:24` | — |
| 3 | 新增配置、选运行时 | `renderer.js:306,827` | — |
| 4 | 填 provider / apiKey / modelId | `model-settings-service` | 无网络时错误难懂 |
| 5 | 测试连接 | `renderer.js:852` | **卡点 1**：失败只显示错误，不告诉用户改哪一项；激活按钮一直灰 |
| 6 | 连接微信、扫码 | `weixin-login-runner.js` | **卡点 2**：二维码最多刷新 3 次，失败无解释 |
| 7 | 扫码后关弹窗 | `renderer.js:347` | **卡点 3**：会取消登录，已扫的码作废 |
| 8 | 启动艾迪 | `main.js:359-373` | — |
| 9 | supervisor spawn bridge + 45s 等待 | `runtime-supervisor.js:336-349` | **卡点 4**：端口被占/依赖缺失时白等 45 秒，无进度 |
| 10 | onboarding `complete: true` | `onboarding-state.js:31-42` | — |
| 11 | **用户必须自己去微信发一句话** | 无代码、无 UI | **卡点 5（最严重）**：没有 binding 就没有 sender，第一次主动消息必然 `target_unavailable` |
| 12 | 第一次随机查岗 | `dispatcher.js:87-89` | 失败，写英文 `target_unavailable` |
| 13 | 用户在「最近记录」里看到英文状态码 | `renderer.js:445,1412` | 没有任何 CTA |

产品承诺「它会主动找你」，代码要求「你先找它」，而 onboarding 把这个前提完全藏起来了。这不是文案问题，是状态模型缺了一个 `contactReady`。

### 6.2 「主动」承诺 vs 代码事实

| 人格模板要求 | 代码事实 | 落差 |
|---|---|---|
| 「不要把少打扰当默认姿势」 | 5 次查岗后间隔锁到 8 倍，且永不重置（P0-06） | 模型越勤快，调度器越快把她放丢 |
| 「随机区间内给你一次判断机会」 | 静默时段直接 return null；静默期一过 tick 抛错（P0-04） | 静默时段 0 次机会 |
| 「判断她此刻的状态」 | 系统回合输入只有 `supervisionKey` + 固定 prompt + 当日 ≤6 条摘要 | 能判断的信息量约等于一行摘要 |
| 「不要退回模板」 | 系统回合强制 JSON，只允许 `silent` 或 `send_message` | 人格被压缩进一个 `message` 字段 |
| 「答应的事要真的去查」 | 无「周X」解析，失败静默 `return null`（P1-16） | 模型嘴上答应，系统里没记 |
| 「长输出能完整送达」 | 超过 10×3800 字符静默截断（P1-14） | 最后一段永久丢失 |

### 6.3 监督语义的三个缺陷

1. **误判**：`"晚饭吃什么"` 被当成「去吃饭」；`"我刚洗完澡"` 被当成「要去洗澡」。根因是只做关键词匹配，不做句式/时态判断。
2. **漏判**：`"下周三提醒我交材料"` 没有日期解析，直接丢弃。这是产品最核心的「随口一句它就记住」能力。
3. **退避语义错**：把「已入队」当成「用户没回」，且没有重置出口。

### 6.4 建议：把「可达性」做成一等状态

新增一个派生状态，而不是继续用 `account.configured` 冒充：

```js
contactReady =
  account.tokenValid
  && senderId !== ""
  && contextToken !== ""
  && lastInboundAt within N days
```

用途：

- onboarding 第 4 步用它做完成条件；
- dispatcher 在 `contactReady === false` 时只记一次 `target_unavailable`，不每秒重试；
- 控制中心显示明确的 CTA：「去微信给艾迪发一句话，她才能主动找你」；
- 主动触达的 UI 文案不再出现英文枚举。

### 6.5 上下文预算（长期风险）

由于产品决策是「不周期性换会话」，主动回合又复用用户会话，系统回合文本会持续累积。按 15–45 分钟一次、每天约 30 次、每次 200–400 token 估算，每天增加 6k–12k token；一个 200k 窗口大约 3–5 周填满。

建议（不违背「记忆不清零」的产品决策）：

1. 把系统回合文本压到一行日志体（当前约 10 行）；
2. 在 context 使用率达到 70% 时自动触发一次 compact，而不是等运行时被迫压缩；
3. 把主动回合的「推理过程」留在独立日志，只把结论注入会话；
4. 在控制中心显示 context 使用率，让用户知道什么时候该 compact。

---

## 7. 改进方案

原则：**先止血，再立契约，最后才抽象**。不要在这个阶段重写，也不要引入 TypeScript / 框架——3.8 万行的主要风险不是类型，是缺少不变量。

### Phase 0：止血（1–2 天，10 个改动）

| # | 改动 | 文件 | 验收 |
|---|---|---|---|
| 0.1 | 统一 outcome 词表，补 `cancelled_by_user` / `suppressed_quiet` / `stale_quiet_hours` / `deferred_quiet_hours` | `supervision-plan-store.js` + policy + renderer | 契约测试遍历 policy 输出，全部可写 |
| 0.2 | `tick()` per-item try/catch，`ensureRandomCheckpoint` 放 `finally` | `supervision-dispatcher.js` | 静默模式下跑 5 个 tick 无异常 |
| 0.3 | 随机查岗 streak 由 `lastUserReplyAt` 驱动 | `supervision-dispatcher.js` + `app.js` | 有回复时 multiplier 恒 1；无回复时按 1→2→4→8 |
| 0.4 | 入站 owner 闸门（fail-closed） | `weixin/index.js` + `message-utils.js` | 非 owner 消息被丢弃，runtime 未收到 turn |
| 0.5 | 发文件白名单 + 扩展名 + 大小上限；审批改 `ask` | `channel-file-service.js` + `tool-host.js` | `accounts/*.json` / `.env` / `C:\Windows\win.ini` 全部拒绝 |
| 0.6 | 28 个 IPC 统一 `assertTrustedIpcEvent`；加 `will-navigate` / permission handler | `main.js` | 非主窗口 sender 调用被拒；导航被阻止 |
| 0.7 | `SessionStore` 换 `AtomicJsonStore` + 单例 + 损坏备份 | `session-store.js` | 双实例交替写不丢 binding；损坏文件留 `.corrupt-*` |
| 0.8 | turn gate 过期 + typing watchdog | `turn-gate-store.js` + `app.js` | 只 begin 不释放，15 分钟后自动释放并 flush |
| 0.9 | `/bind` 传入 config、排除 `stateDir` / `.ssh` / `.aws` / `AppData` | `app.js:2947` | `/bind ~/.cyberboss` 被拒；`/bind ~/work` 仍可用 |
| 0.10 | 附件下载 origin 白名单 + 禁重定向 + 大小上限 + 可执行扩展名改 `.bin` | `media-receive.js` | 内网 URL 被拒；`report.pdf.exe` 落盘为 `.bin` |

Phase 0 完成后，产品应该达到「不会静默失联、不会被陌生人驱动、不会丢会话」。

### Phase 1：可靠性（1–2 周，6 个改动）

| # | 改动 | 验收 |
|---|---|---|
| 1.1 | 凭据链：`CREDENTIAL_UNAVAILABLE` 分类、不作废 profile、保留 `activeProfileId`、说人话、停止 3 次熔断 | 假网关 `hasAccessToken=false` 时 profile 仍 verified；`uid` 变化时仍作废 |
| 1.2 | 统一错误分类 `errorKind`（cancelled / timeout / transport / protocol / auth），四个 adapter 共用 | 每个 adapter 的 cancel / timeout / 断连各有一条断言 |
| 1.3 | Codex RPC 超时 + close reject + spawn 回退修复 | 假 app-server 不回包 60s 内 reject；杀进程 pending 立即 reject |
| 1.4 | CodeBuddy 超时恢复：先 resume 再清绑定；计数按 binding；重启前 drain | 120s 慢回答不清 binding；双 binding 超时不互相杀网关 |
| 1.5 | 跨进程状态写入加锁（`withFileLock` + version/CAS） | 100 次并发 update 无丢失 |
| 1.6 | 投递层修复：deferred 前缀按实际发送消费、失败用当前 delivery、typing deadline | 三条回归测试分别覆盖 silent 前缀 / 第 3 条失败 / 事件丢失 |

### Phase 2：立契约（3–4 周，5 个改动）

| # | 改动 | 验收 |
|---|---|---|
| 2.1 | 定义 `RuntimeAdapter` 契约（JSDoc typedef + `getTurnCapabilities()`），写一套 conformance test 跑 5 个 adapter | 5 个 adapter 对 `sendTurn / cancelTurn / onEvent / close` 的行为一致；attachments 不支持时前置报错而不是静默丢弃 |
| 2.2 | 抽 `shared/{primitives,sse,http-client,error-map,turn-tracker,approval-registry}.js` | 69 份 `normalizeText` 收敛到 1 份；3 份 SSE 收敛到 1 份 |
| 2.3 | 拆 `app.js`：inbound-pipeline / turn-dispatch / supervision-runtime / commands | 单文件 < 800 行；现有测试全绿 |
| 2.4 | 统一 traceId：inbound → turn → delivery → sender，日志可串联 | 一条消息的 8 个 leg 用同一 ID 可查 |
| 2.5 | CI：Windows runner + `node --test --test-timeout` + 全量 `node --check` + 三条 verify 闸门 | PR 红灯可见；`check` 覆盖 143/143 |

### Phase 3：产品（与 Phase 2 并行）

| # | 改动 | 验收 |
|---|---|---|
| 3.1 | `contactReady` 一等状态 + onboarding 第 4 步 | 新装用户完成扫码后，UI 明确要求「去微信发一句话」；发出后 5 秒内状态变绿 |
| 3.2 | checkpoint 解析：补「周X / 下周X / 下个月X号」；加疑问句/完成体否决 | 20 条真实语料的表驱动测试：误判 ≤1，漏判 ≤1 |
| 3.3 | 监督语义：`queued ≠ delivered ≠ ignored`；模型回 `silent` 记 `silent` | 连续 10 次 silent 不推高 multiplier |
| 3.4 | 上下文预算：系统回合压缩 + 70% 自动 compact + 控制中心显示使用率 | 连续 30 天模拟，context 不触顶 |

### 7.1 明确不做（红线）

- **不重写**。当前代码的问题不是「技术选型错了」，是「缺少不变量」。重写会把 20 篇事故复盘换来的边界条件全部丢掉。
- **不引入 TypeScript / 框架**。收益是类型，成本是全量迁移 + 构建链；当前更缺的是契约测试与 CI。
- **不周期性换会话**。这是产品决策：模型侧记忆不清零、越来越懂用户。要解决上下文上限，用 compact，不要用 reset。
- **不用「更多重试」解决超时**。先分类，再决定重试/重连/清绑定；盲目重试会把一次故障放大成雪崩。
- **不在未 commit 前打包**。产物新鲜度校验的基线来自提交；先 commit 再 build。
- **不为了让测试变绿而放宽断言**。尤其是 `system-inbound.test.js` 里把正则 bug 输出钉成契约的那条。

---

## 8. 工程护栏

### 8.1 三条新测试，价值高于 100 条单测

1. **Outcome 契约测试**：遍历 `supervision-policy` 的所有可能输出，断言 `planStore.update()` 都能接受；遍历 renderer 的 `outcomeLabel`，断言每个 store outcome 都有中文文案。这一条能同时防住 P0-04 与 P0-05 复发。
2. **状态不变量测试**：
   - `checkpoint.outcome === "queued"` ⇒ 队列里存在对应 id；
   - `onboarding.complete` ⇒ `resolvePreferredSenderId() !== ""`；
   - `phase === "running"` ⇒ 最近 90 秒内有一次成功的轮询；
   - `turnGate.isPending(scope)` ⇒ 存在活的 turn record，或已过期。
3. **主循环冒烟测试**：用假 channel + 假 adapter 跑一次 `app.start()`，覆盖「启动 → 收到消息 → 回复 → adapter 崩溃 → 重启 → 恢复轮询」。这是全仓最危险的 267 行，当前零覆盖。

### 8.2 CI 最小配置

```yaml
# .github/workflows/test.yml
name: test
on: [push, pull_request]
jobs:
  test:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: node -e "const fs=require('fs'),p=require('path');(function w(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=p.join(d,e.name);e.isDirectory()?w(f):f.endsWith('.js')&&require('child_process').execFileSync(process.execPath,['--check',f])}})('src')"
      - run: node --test --test-timeout=30000 --test-concurrency=4 "test/**/*.test.js"
```

注意：`npm ci` 目前会因两个 `git+ssh` 依赖失败。CI 落地前必须先钉 sha 或改 `git+https`。

### 8.3 观测

已有 `turnCorrelation`，但只在部分日志里。建议：

- 每个 leg 强制带 `traceId`，并在 `sender.succeeded` 打印总耗时；
- 增加「静默失败探测器」：`turnGate.pending` 年龄 > 2× 预期、`phase=running` 但 90 秒无成功轮询、`typing` 持续 > 10 分钟，三者任一触发就在控制中心标黄；
- 控制中心显示「最近一次成功轮询 / 最近一次成功发送 / 当前 pending 数」，让「UI 说谎」没有生存空间。

---

## 9. 验收清单

Phase 0 完成后，逐项勾：

- [ ] `node --test "test/**/*.test.js"` 全绿（当前 780/787）
- [ ] 静默模式跑 10 分钟，`supervision.tick_failed` 为 0
- [ ] UI 取消提醒成功，刷新后状态正确
- [ ] 非 owner 微信消息不触发 runtime
- [ ] `cyberboss_channel_send_file` 无法发送 `accounts/*.json` / `.env`
- [ ] 非主窗口 sender 调用 `desktop:restore-backup` 被拒
- [ ] `/bind ~/.cyberboss` 被拒，`/bind ~/work` 仍可用
- [ ] 附件 URL 指向 `127.0.0.1` 被拒；`report.pdf.exe` 落盘为 `.bin`
- [ ] 双 `SessionStore` 交替写不丢 binding
- [ ] 只 begin 不结束的 turn，15 分钟后自动释放
- [ ] 连续 10 次查岗 + 每次用户回复，间隔保持 15–45 分钟

Phase 1 完成后：

- [ ] 假网关 `hasAccessToken=false` 时 profile 不再被作废
- [ ] Codex 假 app-server 不回包，60 秒内 reject
- [ ] 慢回答（130 秒）不再清空会话
- [ ] 跨进程并发写 100 次无丢失

发布前（按 SKILL.md）：

- [ ] 先 commit，再打包
- [ ] `verify:release-names` / `verify:artifacts` / `verify:desktop-boot` 全过
- [ ] 真实微信收/发各一次，无重复、无洪水、typing 正确关闭
- [ ] 真实 WorkBuddy 网关能完成一次 `getUserInfo`（或明确记录 `CREDENTIAL_LOCKED` 并给出替代路径）

---

## 附录 A：缺陷索引

| ID | 严重度 | 领域 | 一句话 | 关键文件 |
|---|---|---|---|---|
| P0-01 | P0 | 凭据 | 新版 WorkBuddy 凭据加密导致 profile 全量作废、永久拒绝启动 | `runtime-adapter.js:154`、`provider-profile-store.js:166` |
| P0-02 | P0 | 安全 | 入站 owner 闸门是死代码 | `weixin/index.js:181`、`message-utils.js:110` |
| P0-03 | P0 | 安全 | 发文件任意路径 + 自动批准 | `channel-file-service.js:34`、`tool-host.js:25` |
| P0-04 | P0 | 监督 | 静默时段调度器每秒抛错停摆 | `supervision-plan-store.js:19`、`supervision-dispatcher.js:52` |
| P0-05 | P0 | 桌面 | 取消提醒 100% 失败 | `renderer.js:437`、`plan-store.js:19` |
| P0-06 | P0 | 产品 | 随机查岗退避永不重置 | `supervision-dispatcher.js:109,238` |
| P0-07 | P0 | 状态 | 会话非原子 + 多实例 + 跨进程丢更新 | `session-store.js:21`、`atomic-json-store.js:76` |
| P0-08 | P0 | 运行时 | Codex RPC 无超时、断连不 reject | `codex/rpc-client.js:233` |
| P0-09 | P0 | 运行时 | turn gate 永不过期 | `turn-gate-store.js:62`、`app.js:1007` |
| P0-10 | P0 | 桌面 | 28 个 IPC 无校验 + 无导航守卫 | `main.js:306`、`main.js:764` |
| P1-01 | P1 | 运行时 | 取消/超时/断连压成同一错误码 | `codebuddy/client.js` |
| P1-02 | P1 | 运行时 | 120s 超时清空会话 | `runtime-adapter.js:205,469` |
| P1-03 | P1 | 运行时 | 全局超时计数重启网关 | `runtime-adapter.js:75,489` |
| P1-04 | P1 | 运行时 | 5xx 不触发断连 | `codebuddy/client.js` |
| P1-05 | P1 | 运行时 | tool 事件缺 input/result | `codex/events.js:79` |
| P1-06 | P1 | 运行时 | Claude Code 丢流式文本 | `claudecode/events.js:8` |
| P1-07 | P1 | 运行时 | session.id 污染同 workspace | `claudecode/index.js:89` |
| P1-08 | P1 | 运行时 | OpenCode 事件泵死亡不复 | `opencode/index.js:109` |
| P1-09 | P1 | 运行时 | 每帧重复 turn.started | `opencode/index.js:596` |
| P1-10 | P1 | 协议 | 忽略 finish_reason | `api/protocols/*` |
| P1-11 | P1 | 投递 | silent 吞掉 deferred 前缀 | `stream-delivery.js:363` |
| P1-12 | P1 | 投递 | 失败重发错误条目 | `stream-delivery.js:386` |
| P1-13 | P1 | 投递 | typing 无 watchdog | `app.js:2304` |
| P1-14 | P1 | 通道 | 超长回复静默截断 | `weixin/index.js:341` |
| P1-15 | P1 | 产品 | 情境推断误判 | `contextual-checkpoint.js:4` |
| P1-16 | P1 | 产品 | 显式承诺漏判/误判 | `explicit-checkpoint.js:9,139` |
| P1-17 | P1 | 产品 | 首次可达性缺失 | `default-targets.js:14` |
| P1-18 | P1 | 桌面 | 开机自启说谎 | `desktop-state-store.js:15` |
| P1-19 | P1 | 桌面 | 渲染层无错误处理/守卫 | `renderer.js:60,432` |
| P1-20 | P1 | 安全 | `/bind` 可把 `stateDir` 变成可写工作区 | `app.js:2947` |
| P1-21 | P1 | 安全 | 附件下载 SSRF + 无上限 + 保留可执行扩展名 | `media-receive.js:82` |
| P2-01 | P2 | 债务 | 69 份 normalizeText | `src/**` |
| P2-02 | P2 | 债务 | 202 处吞异常 | `src/**` |
| P2-03 | P2 | 架构 | app.js 3,422 行 / 84 方法 | `core/app.js` |
| P2-04 | P2 | 测试 | 71 处 prototype.call | `test/**` |
| P2-05 | P2 | 测试 | 54 条源码正则断言 | `desktop-model-ipc.test.js` |
| P2-06 | P2 | 测试 | check 只覆盖 110/143 | `package.json:43` |
| P2-07 | P2 | 测试 | 无 CI / lint / typecheck | 仓库根 |
| P2-08 | P2 | 构建 | asar 128 MB 含 react/playwright | `dist/win-unpacked/resources/app.asar` |
| P2-09 | P2 | 依赖 | github:#main + git+ssh | `package.json:88` |
| P2-10 | P2 | 仓库 | 176 MB 历史 + 21 个二进制 | `.git` |
| P2-11 | P2 | 隐私 | 真实 openid 进测试 | `test/identity-key-migration.test.js:13` |
| P2-12 | P2 | 时区 | UTC 与 Asia/Shanghai 混用 | `media-receive.js:74` |

## 附录 B：关键路径 × 测试覆盖

| 路径 | 覆盖 | 判定 |
|---|---|---|
| `CredentialVault` / DPAPI | 篡改、代际、明文泄漏、真 DPAPI（默认 skip） | 好 |
| `StreamDelivery` | 23 个用例，含 ret=-2、deferred、双 turn 顺序 | 基本好；缺 silent 前缀与「当前失败条目」 |
| `BridgeControlServer` | 真 `listen(0)`、401/413/404、drain/abort | 好 |
| `weixin/login` | 真 HTTP 假端点、长轮询、取消 | 好 |
| `message-queue` / `supervision-policy` | 合并、静默、过期、退避 | 好；但**没有** outcome 词表契约 |
| `app.start()` | 0 | **盲区（最危险）** |
| `RuntimeSupervisor` 真实 spawn/重启 | 0（被 fake 替换） | **盲区** |
| 微信媒体下载 `media-receive` | 0 | **盲区** |
| 主进程 28 个 IPC | 0（只有 model-settings 9 个有校验） | **盲区 + 缺陷** |
| `system-checkin-poller` | 0 | 盲区 |
| 命令注册表 / MCP stdio server | 0 | 盲区 |
| 打包/发布 | 文件名 + 存在性 + mtime | 半形式主义 |

## 附录 C：本次实跑命令

```bash
# 基线
node --test "test/**/*.test.js"
# → 787 tests / 780 pass / 6 fail / 1 skip / 42.9s

# 语法检查覆盖率
node -e "...统计 package.json scripts.check..."
# → 110 checked / 143 src files / 44 not checked

# 构建产物
ls -lh dist/Aidy-*.exe dist/win-unpacked/resources/app.asar
# → 99M / 122M / 128M

# app.asar 组成
node -e "require('@electron/asar').listPackage(...)"
# → 6,263 entries / 6,062 in node_modules / react, recharts, d3, playwright-core

# git 卫生
git count-objects -vH
# → size-pack 173.42 MiB
git ls-files | grep -Ei "\.(exe|dll|gif|png|jpg|zip|asar)$"
# → 21 个二进制
```

## 附录 D：与历史审计的关系

| 历史结论 | 本次状态 |
|---|---|
| `2251ee3` 主动回合复用用户 binding | 已落地，`app.js:1081` 仍是 `runtimeBindingKey = bindingKey` |
| `0ca2bba` 主动投递摘要 | 已落地，`proactive-delivery-log.js` + `injectProactiveDeliveryDigest` |
| `eec4eae` 重扫码恢复 | 已落地；但 `bridge.jsonl` 停写仍会被误判为正常（PITFALLS §13） |
| `65f2ece` 网关密码 env 注入 | 已落地；但密码仍会随 `{...process.env}` 进入第三方 MCP 子进程 |
| `738705b` 队列 accountId 替换 | 已落地 |
| `6c8a72e` 非永久失败不丢系统回复 | 已落地；但 deferred 前缀仍会被 silent 吞（P1-11） |
| 2026-09-24 凭据链 | **未修**，仍是当前阻断项（P0-01） |
| 2026-09-23 延迟批次堆叠 | 已修；本次未发现回归 |

---

**最后一句**：这个项目最稀缺的不是代码量，而是你已经用真实事故换来的那 20 篇复盘。它们值钱，但只有当它们被抽成「不变量 + 测试」时才值钱；否则每篇复盘只是下一次事故的预告。
