# 观测性扫描记录（2026-11-18）

对应审计报告 §8.3「观测」与 Phase 2.4「统一 traceId」的前置工作。**起因**：Phase 1.1 里发现一个单点（`bin/cyberboss.js` 不打印 `error.code`）就能让整层 stderr 错误分类全部失效。同类单点值得系统性扫一遍，而不是等下一次事故。

本文记录**扫描方法、发现、改了什么、哪些刻意没改**。

> ⚠️ 编号更正：审计报告 §7 的 `1.5` 是「跨进程状态写入加锁（`withFileLock` + version/CAS）」，**不是观测性**。观测性是 `2.4`（traceId）与 §8.3。本文不覆盖 `1.5` 的加锁工作。

## 结论

| 指标 | 数值 |
|---|---|
| 扫描范围 | `src/` + `bin/`，153 个 `.js` |
| `catch` 总数 | 297（rethrow 82 / 有日志 22 / 委托 4 / **无日志无抛出 189**） |
| 无 `code` 的 `throw` | 165 |
| **会造成静默数据丢失的** | **5 个存储类** |
| 已修 | 5 个存储类 + 1 个共享实现 + 34 条契约用例 |
| 全量测试 | 987 tests / 985 pass / 1 fail / 1 skip（Phase 1.1 后为 953；唯一红仍是环境性的 `start-menu-shortcut`） |
| 桌面启动闸门 | `desktop-smoke.js` → `exit=0`、`heartbeatUntouched=true` |

**最重要的一条**：这 189 个「静默」catch 里，真正的缺陷只有 5 个，而且全部集中在**状态文件存储**上。桌面层与渲染层的 28 个「静默」catch 经逐个核对**全部正确**——它们通过返回值或 UI 回执把错误交给了用户，是我的扫描器把「没有日志调用」误判成了「没有观测」。这个误判本身值得记下来：**判据应该是「失败有没有在某个地方可观测」，不是「有没有调 logger」**。

## 1. 扫描方法

一次性脚本（不进仓库）：正则找 `catch`，括号配对取块体，剥注释后按块体内容分类：

| 分类 | 判据 | 含义 |
|---|---|---|
| `rethrow` | 块体内有 `throw` | 向上传播，正常 |
| `logged` | 有 `logger.*` / `logDiagnostic` / `console.*` / `emit(` / `onXxx` 回调 | 有日志，正常 |
| `delegated` | `return xxx(...)` | 交给上层，需人工看 |
| `swallowed` | 只有赋值/return 值 | **需人工判断** |
| `empty` | 剥注释后为空 | **需人工判断** |

另外单独找 `throw new Error(` / `Object.assign(new Error(` 且同一行附近没有 `code:` 的位置。

第一遍出来的 189 条不能直接当缺陷数用——它们必须按**调用点语义**分诊。分诊标准：这个 catch 吞掉失败之后，`(a)` 用户会不会感觉到？`(b)` 会不会有状态被写坏或丢失？两个都「是」才是缺陷。

## 2. 缺陷：五个状态存储「读失败 = 空状态」

五个队列/配置存储是同一个形状：

```js
load() { try { ...JSON.parse(readFileSync) } catch { this.state = { items: [] } } }
save() { fs.writeFileSync(this.filePath, JSON.stringify(this.state)) }   // 非原子
```

**真正的伤害不是读失败，是下一次写。** 崩溃在 `writeFileSync` 中途 → 文件被截断 → 下次启动把解析错误当成「队列是空的」→ 下一次 `enqueue()` 把这个空队列写回文件 → 所有待发的提醒/延迟回复**永久消失，零日志、零备份、零痕迹**。

受影响（全部已修）：

| 存储 | 丢的是什么 | 用户感知 |
|---|---|---|
| `src/adapters/channel/weixin/reminder-queue-store.js` | 待发提醒 | 让我 3 点提醒 → 到点没响 |
| `src/core/deferred-system-reply-store.js` | 发失败待重投的主动回复 | 某次发送失败后，Aidy 就不再补话 |
| `src/core/system-message-queue-store.js` | 待发系统消息（查岗/计划） | 查岗突然不来了 |
| `src/core/checkin-config-store.js` | 查岗频率档位 | 明明设了「紧密」，自己变回默认 |
| `src/core/timeline-screenshot-queue-store.js` | 待生成截图任务 | 截图请求没反应 |

### 修法

统一走 **Phase 0 已经建立的 `AtomicJsonStore`**（0.7 引入，`session-store` / `credential-vault` / `runtime-supervisor` 已在用）：

- 写：`temp 文件 + rename`，崩溃只能留下完整旧文件，不可能留下截断文件；
- 读失败：把原文件复制成 `<file>.corrupt-<ts>`，再回落到空状态 —— **字节还在，可人工恢复**；
- 新增 `onCorrupt` 回调 → 由 `createCorruptionReporter(logger)` 变成一条 `state.corrupt` ERROR 日志。

`system-message-queue-store` 本来就会原子写（自己实现了一份），所以它**没有**整体迁移，只补了隔离 + 告警——避免为统一而重写最关键的发件队列。

### 共享实现：`quarantineCorruptFile`

隔离逻辑抽成 `atomic-json-store.js` 里的一个函数，`AtomicJsonStore.read()` 与 `SystemMessageQueueStore.load()` 共用：

```js
function quarantineCorruptFile({ filePath, error, onCorrupt, fsImpl = fs }) { ... }
// 指纹 = mtime + size，模块级 Map，按路径去重：
//   同一个损坏版本只备份一次（store 可能被定时器反复读，否则一天能复制上千份）
//   文件不存在 ⇒ 什么都不做（首次运行不是损坏）
//   成功写入后清掉指纹（下次损坏是新版本，值得一份新拷贝）
//   onCorrupt 抛错不影响备份，也不影响构造（这些 store 在启动期就会被 new）
```

## 3. 刻意没改的（附理由）

| 位置 | 数量 | 为什么不动 |
|---|---|---|
| `src/desktop/main.js` | 12 | 每条都 `return { ok: false, error: ... }`——IPC 契约本身把错误交给渲染进程，UI 会显示。加日志只会制造重复 |
| `src/desktop/renderer/renderer.js` | 16 | 每条都 `showToast(friendlyUiError(error))` / `setProfileResult(...)` / `textContent = ...`——错误直接显示给用户，这就是回执 |
| `main.js:392` / `main.js:706` / `renderer:381` / `renderer:741` | 4 空 catch | 逐个核对：前两条分别是「错误已在 supervisor 快照里」和 `finally` 里的 `rmSync` 清理；后两条是有注释说明的有意忽略（轮询兜底、localStorage 不可用） |
| `runtime-supervisor.js:800` `resolve({})` | 1 | PowerShell 探测失败 → 返回空对象 → 上层走"进程不属于我"分支，行为安全且后果可见 |
| `stream-delivery.js:1173` `return null` | 1 | `tryParseJson` 的标准形状，调用方本来就把 `null` 当"不是 JSON"处理 |
| 165 处无 `code` 的 `throw` | 165 | 绝大多数是校验器（`throw new Error("invalid reminder")`），由调用方转成带码错误。**审计担心的"靠正则扫 stderr 分类"只影响跨进程边界**，那些位置在 `bin/cyberboss.js` 出口已经带码。系统性补 `code` 属于 Phase 1.2（`errorKind`）的工作，不在这里做 |

## 4. 正向发现（本来就是对的）

- **`src/desktop/channel-health-view.js` 已经是正确写法**：`healthy` 必须由 `lastSuccessAt`（真实回执）支撑，只有 `recordedAt` 不算心跳；「从未成功」和「曾经正常后失联」用了两套不同阈值。这正是审计 §489 那条「`queued` 不等于 `delivered`」的落地。改这条之前先读它的注释。
- `AtomicJsonStore` 的既有设计（缓存按 mtime+size、每版本只备份一次、写后失效缓存）是对的，本次只是把它的隔离逻辑抽出来复用，没有改行为。

## 5. 对照实验（5 次，逐存储）

把每个存储文件单独回退到 `HEAD`，再跑该存储对应的契约用例：

| 回退的文件 | HEAD 版结果 | 修复版 |
|---|---|---|
| `deferred-system-reply-store.js` | 3 pass / **3 fail** | 6 / 6 |
| `checkin-config-store.js` | 3 pass / **3 fail** | 6 / 6 |
| `timeline-screenshot-queue-store.js` | 3 pass / **3 fail** | 6 / 6 |
| `reminder-queue-store.js` | 3 pass / **3 fail** | 6 / 6 |
| `system-message-queue-store.js` | 3 pass / **3 fail** | 6 / 6 |

五次都恰好红同样三条：`an unreadable file is preserved and reported`、`the first write after a corrupt read cannot destroy the old state`、`repeated reads of the same broken file back it up once`。

另三条在 HEAD 上也绿，这是**有意为**：`a missing file is empty, silent, and creates no backup`、`a healthy file is read as-is and never reported`、`a write leaves no temp file behind` 是护栏（防将来有人把"首次运行"或"正常文件"误报成损坏），不是这次缺陷的证据。

## 6. 契约测试（`test/state-store-corruption.test.js`，34 条）

对五个存储各自跑同一组不变量：

1. 文件不存在 ⇒ 空状态、不告警、不留备份（首次运行）；
2. 文件有效 ⇒ 原样读出、**不告警**（告警误报比没告警更糟，会训练人忽略它）；
3. 文件损坏 ⇒ 不抛异常、留一份逐字相等的 `.corrupt-*`、告警恰好一次；
4. 损坏后第一次写入 ⇒ 活文件重新合法、**旧字节仍可从备份恢复**（这条是复合故障的正面）；
5. 同一损坏文件连读 20 次 ⇒ 只备份一次、只告警一次；
6. 写入不留 `.tmp`、结果永远是合法 JSON。

外加 `updateIfChanged` 两条（不变则不写、变了才写）与告警器两条（只记 basename 不记全路径、告警器抛错不影响备份与构造）。

## 7. 仍然存在的 / 下一步

1. **`src/` 里还有约 40 个未逐个分诊的 `swallowed`/`empty` catch**，集中在 `diagnostics/codex-auth/*`（11）、`runtime/claudecode/ipc-server.js`（6）、`runtime/codebuddy/client.js`（6）、`sticker-service.js`（4）、`vision-fallback.js`（4）。这些都不在「用户可见状态被写坏」的路径上，按现有效率收益低。**重新扫描前先读本文 §1 的判据**，别把「没有 logger」当成「没有观测」。
2. **`runtime` 日志组件是死声明**：`component-logger.js` 的 `COMPONENTS` 含 `"runtime"`，但全仓没有任何地方实例化它，`queryLogs({component:"runtime"})` 永远返回空。目前 UI 没有按组件筛日志的入口，所以不构成「UI 说谎」；将来加筛选前必须先决定这个组件的归属，否则会做出一个永远空的筛选项。
3. **指纹去重的边界**：模块级 `Map` 按路径存 `mtime:size`。若同一路径在一次写入后以**完全相同的 mtime 与字节数**再次损坏，会被当成同一版本而跳过备份。概率极低，且备份只是取证手段（活文件仍会被新写入修复），不做额外处理。
4. **`quarantineCorruptFile` 的反应式告警**：损坏发生前没有任何征兆。真正的方向是 §8.3 的「写入回执」（每次 `write` 后校验可读、失败则保留旧文件并告警），属于 Phase 2 的 `writeFileLock` + CAS 一起做。
5. **`1.5`（加锁 + version/CAS）仍未开始**，本文不含它。多进程同时写同一状态文件（bridge + desktop 都构造 `SystemMessageQueueStore`）目前靠「原子 rename + 读时重新 load」保证不撕裂，但**没有版本号，后写者会覆盖先写者**。这是下一项。
