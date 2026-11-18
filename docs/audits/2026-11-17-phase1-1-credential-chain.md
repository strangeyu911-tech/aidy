# Phase 1.1 凭据链实施记录（2026-11-17）

对应 `docs/audits/2026-11-17-aidy-full-audit.md` §7 Phase 1 的第 1 项（P0-01）。本文只记录**做了什么、怎么证明它有效、还有什么没闭合**。

前置阅读：`docs/2026-09-24-fix-plan-engine-credential-loss.md` §0.1 是这一项的定案——根因在 WorkBuddy 侧，Aidy 侧只能识别与止损。

## 结论

| 指标 | 数值 |
|---|---|
| 审计列出的 5 条修法 | 4 条按原文落地，1 条以等价方式落地（见 §4） |
| 新增测试 | `credential-diagnostics` 18 条、`codebuddy-credential-chain` +5 条（7→12）、`codebuddy-distribution-locator` 加 1 条断言 |
| 全量测试 | **953 tests / 951 pass / 1 fail / 1 skip**（~40s；Phase 0 后为 930） |
| 桌面启动闸门 | `node scripts/desktop-smoke.js` → `exit=0`、`heartbeatUntouched=true` |
| 行为验证 | 4 次「去掉修复」对照实验 + 3 个真实历史故障日的日志回放 |
| **根因是否闭合** | **否。** Aidy 侧不再被误伤，但引擎本身仍读不到凭据（见 §6） |

## 1. 审计原文列出的 5 条修法

| # | 原文要求 | 落地情况 |
|---|---|---|
| 1 | 区分瞬时与永久，`hasAccessToken === false` 且 `uid` 未变 → `CREDENTIAL_UNAVAILABLE`，不作废 profile | ✅ `verifyLiveIdentity` 拆成「读不到身份」与「身份不同」两条路径，只有后者调用 `markRuntimeProfilesUnverified` |
| 2 | 禁止批量作废 | ✅ 语义达成（读失败不再调用该 API）。未把 `clearVerification` / `clearActive` 拆成两个 API，理由见 §4 |
| 3 | 说人话，错误码 + 明确文案 | ⚠️ 错误码名与原文不同（`CREDENTIAL_UNAVAILABLE` 而非 `CODEBUDDY_CREDENTIAL_LOCKED`），理由见 §4 |
| 4 | 停止瞎重试，不进 3 次熔断 | ✅ 进 `BLOCKING_STARTUP_CODES`；`runtime-supervisor` 识别后立即 `phase:"error"`，不消耗重试预算 |
| 5 | `PROBE_TIMEOUT_MS` 10s → 30s | ✅ 实测 `--help` 需 6.7–8.9s，10s 会把装好的 CLI 报成 `CODEBUDDY_BINARY_NOT_FOUND` |

另外补了 09-24 文档 §7.5 P1 的遗留项：**把 `route / policy / receiverOutcome / wholeFileProtectionReady / hasAccessToken` 提进 Aidy 侧日志**（原文 C4）。这一项审计报告没列，但它是「下次再发生时不用再挖三天日志」的唯一保障。

## 2. 一个更上游的独立缺陷（实施中才发现）

审计说「`verifyLiveIdentity` 判定太粗」。读代码后发现**上游还有一层**：

`bin/cyberboss.js` 的 fatal handler 只打印 `error.message`，**从不打印 `error.code`**：

```js
// 修改前
console.error(`[cyberboss] ${message}`);
```

后果是 `runtime-supervisor` 里所有靠正则扫 stderr 的错误分类（`WECHAT_SESSION_EXPIRED`、以及本轮新加的 `CREDENTIAL_UNAVAILABLE`）**全部失效**——任何分类错误都降级成「崩了、重启它」。这正是凭据故障会烧掉 3 次熔断预算、并在 UI 上显示「连续退出 3 次」的原因。

修法：`formatFatalError()` 在消息末尾追加 `[CODE]`，并做幂等检查（message 里已含该码时不重复追加）。这一条不改，第 4 条修法「停止瞎重试」根本无法生效。

## 3. 新增模块：`credential-diagnostics.js`

`src/adapters/runtime/codebuddy/credential-diagnostics.js` —— 从 CLI 自己的日志里把这五个字段结构化读出来。

**关键发现：这五个字段不在 `/api/v1/health` 里。** `protocol-adapter.js:11 decodeHealth` 只保留 `ok/status/version`，而 09-24 的证据显示它们来自 CLI 的一条日志行：

```
[CredentialBootstrap] CBC receiver {"route":"standalone","policy":"unset",
  "readyConfig":"disabled","receiverOutcome":"not-applicable",
  "runtimeStatus":"disabled","wholeFileProtectionReady":false,"cbcPid":16884,...}
```

所以「先读网关态」的实现方式是**读它写在磁盘上的日志**，不是加一个 API 调用。解析器同时认另外三类行（`AuthDoInitProbe` 的 `hasSession` / `hasAccessToken` / `uid`、`AtRestEncryption ... category=`、`account list is empty`）。`uid` 的值**从不复制出来**，只记「曾经出现过身份」。

产出的日志记录（真机生成，未编辑）：

```json
{"event":"runtime.credential.evidence","data":{
  "phase":"identity_verify",
  "verdict":"gateway_credential_locked","blocked":true,
  "summary":"gateway_credential_locked: route=standalone policy=unset receiverOutcome=not-applicable wholeFileProtectionReady=false hasAccessToken=false hasSession=true encryption=missing-key upstream=account list is empty",
  "route":"standalone","policy":"unset","receiverOutcome":"not-applicable",
  "wholeFileProtectionReady":false,"authPresent":false,"hasSession":true,
  "identityObserved":true,"encryptionCategory":"missing-key",
  "upstream":"account_list_empty","errorCode":"CREDENTIAL_UNAVAILABLE"}}
```

⚠️ **字段名为什么是 `authPresent` 而不是 `hasAccessToken`**：`component-logger.js:6` 的 `SENSITIVE_KEY` 正则会 redact 任何含 `token` 的**键**，原名会被写成 `"[REDACTED]"`——把唯一决定性的字段抹成空白。因此布尔值用 `authPresent`，原始拼写放进 `summary` 字符串里保持可 grep。`test/credential-diagnostics.test.js` 最后一条用例把「redactor 不得改动这些键」钉死，防止将来有人「顺手改名」。

## 4. 与审计原文的差异（3 处，都有理由）

1. **错误码名**：审计写 `CODEBUDDY_CREDENTIAL_LOCKED`，实现用 `CREDENTIAL_UNAVAILABLE` + `verdict:"gateway_credential_locked"` 两级表达。前者是错误码（粗分类，同时覆盖「凭据读不到」与「已签出」两种），后者是精确病名。**字面未满足，语义是超集**：原来审计想要的「锁定」信息现在精确到可枚举的 `verdict`。全仓 `CODEBUDDY_*` 前缀留给网关/协议错误，`CREDENTIAL_UNAVAILABLE` 属于 profile/凭据层，命名层级更一致。
2. **未拆 `clearVerification` / `clearActive`**：审计要求拆 API，实际做法是让「读失败」这条路径根本不调用批量作废。真正的 uid 变化仍然批量作废该 runtime 的所有 profile——它们指向同一个账号，一起作废是对的。拆 API 的收益是「部分作废」能力，而目前没有需要部分作废的场景。
3. **没有新增 `CODEBUDDY_CREDENTIAL_LOCKED` 的 UI 分支**：`connection-diagnostics.js` 用的是 `CREDENTIAL_UNAVAILABLE` 分支，文案已明确「重登、重扫码、换启动顺序都修不好这一条」。UI 尚未展示 `verdict`，见 §6。

## 5. 对照实验（4 次）

每一项都做了「去掉修复 → 同一用例必须红」的验证，不是推断。

| 实验 | 做法 | 结果 |
|---|---|---|
| 整体回退 | `runtime-adapter.js` 换回 `HEAD` 版本跑 `codebuddy-credential-chain` | 5 pass / **5 fail**（原版把「读不到」判成 `CODEBUDDY_LOGIN_REQUIRED` 并作废 profile） |
| 只停日志 | 保留分类逻辑，仅让 `logDiagnostic("runtime.credential.evidence")` 不执行 | 恰好 1 条红：`'the evidence must reach the component log, not just the thrown error'` |
| 去掉节流 | 删掉 60s 节流判断 | 恰好 1 条红：`two failures inside the window must collapse into one record`（`2 !== 1`） |
| 回退超时 | `PROBE_TIMEOUT_MS = 10_000` | 恰好 1 条红：`probe budget 10000ms is too tight for a ~7s --help` |

### 5.1 真实日志回放（不是夹具）

解析器在本机三个**真实故障日**的 CLI 日志上跑出的结果：

| 日志来源 | 期望 | 实际 |
|---|---|---|
| `2026-09-24/resources__6bcf7f99.log`（09-24 事故当天的 Aidy 进程） | 锁定 | `gateway_credential_locked` / `auth=false` / `route=standalone` / `files=5/5` |
| `2026-09-24/electron-runtime__1d71227.log` | 锁定 | 同上 |
| `2026-10-27/wbtest__89bb3c64.log`（另一次真实发生） | 锁定 | `gateway_credential_locked` / `auth=false` / `route=standalone` / `files=2/2` |
| `2026-10-11/operit-bridge-run__49b0896.log`（当天没有凭据日志） | 不猜 | `unknown` / `auth=null` / `blocked=false` |

**这一步抓到了一个设计缺陷**：最初按「新→旧逐字段合并」实现，在真机上把 A 进程的 `route=standalone` 拼到 B 进程的 `hasAccessToken=true` 上，得出「签出被拒」——一个从未存在过的状态组合。已改成**一个文件、一个进程、一个答案**：优先选「真的走过 `CBC receiver` 引导」的文件，再按工作目录名与 mtime 决胜；同一文件内后出现的行覆盖先出现的行（这才是要观察的「状态转折」）。真实数据才能暴露的问题，夹具没有暴露。

## 6. 仍然存在 / 未闭合

1. **根因没有、也不可能在 Aidy 侧闭合。** WorkBuddy 新版把凭据做成字段级加密（`$wbEncrypted` + `~/.workbuddy/keyblob`），解密密钥只由 Desktop 通过 sidecar socket 投递给它自己拉起的 CLI。Aidy 走 `standalone` 就永远 `missing-key`。本轮做的是「不再被误伤 + 说清原因 + 不再瞎重试」。真正恢复只有两条路：官方修；或改用 `builtin-api` + API Key 直连（审计 P1-06）。
2. **本轮没有在「活着的坏网关」上端到端验证。** 本机今天（11-17）没有任何 CLI 日志，无法制造一次真实锁定。证据链的验证靠：真实历史日志回放（§5.1）+ 注入式端到端（夹具日志 → 真 reader → 真 `ComponentLogger` → 落盘 JSONL → 断言五个字段未被 redact）。**下一次真机遇到该故障时，应确认 `~/.cyberboss/logs/bridge.jsonl` 里出现 `runtime.credential.evidence`。**
3. **UI 还没有展示 `verdict`。** 现在只有 `error.code === "CREDENTIAL_UNAVAILABLE"` 的固定文案。要把「这台机器是 `route=standalone` 导致的结构性锁定」显示给用户，需要把 `credentialEvidence` 从 bridge 进程通过 `blockingStartupError` 的 stderr 通道带到 desktop 进程——本轮未做，因为 stderr 通道是文本协议，加字段要改两端的解析契约。
4. **证据读取依赖 CLI 的日志格式。** 格式一变，解析器退化为 `unknown`（fail-safe，不会误报 `blocked`）。测试用例 1 钉的是 2026-09-24 的逐字格式，格式变更会在测试里红，而不是在事故里哑。
5. **跨进程误读的残余风险。** 已用「优先选带 `CBC receiver` 的文件」压到很低，但没有用 pid 硬过滤——`process-host.js` 的 `child.pid` 与日志里的 `cbcPid`/`parentPid` 到底哪个对应，**未在活网关上验证过**，猜错会让功能静默失效。`readCredentialEvidence({ pids })` 已实现并有用例，等真机确认映射后再接。
6. **`start-menu-shortcut.test.js` 的唯一红灯仍是环境问题**（PowerShell 在 80 列处折行；`TEMP=C:\cbtmp` 下同一条通过），`scripts/` 本轮零改动。

## 7. 改动清单

| 文件 | 改动 |
|---|---|
| `src/adapters/runtime/codebuddy/credential-diagnostics.js` | **新增**：五字段解析 + 有界读取 + verdict 归纳 |
| `src/adapters/runtime/codebuddy/runtime-adapter.js` | `verifyLiveIdentity` 分流；`host.start` 失败时取证；60s 节流；`credentialEvidence` 挂在错误上（不可枚举） |
| `src/adapters/runtime/codebuddy/distribution-locator.js` | `PROBE_TIMEOUT_MS` 10s → 30s |
| `src/desktop/runtime-supervisor.js` | `BLOCKING_STARTUP_CODES` 加 `CREDENTIAL_UNAVAILABLE`；错误对象附带 profile 统计 |
| `src/desktop/connection-diagnostics.js` | 按「没配置 / 被作废」分流文案 + `CREDENTIAL_UNAVAILABLE` 分支 |
| `src/desktop/model-settings-service.js` | 同一错误码的引导文案指向 API Key 替代路径 |
| `bin/cyberboss.js` | `formatFatalError` 打印错误码（否则 supervisor 的分类全部失效） |

## 8. 下一步

Phase 1 剩余：`1.2` 会话/队列、`1.3` 桌面状态机、`1.4` 主动触达可靠性、`1.5` 观测性、`1.6` 恢复策略。建议先做 `1.5`（观测性）——本轮已经证明「错误码不到 stderr」这种单点能让整层容错失效，同类问题值得先系统性排查一遍。
