# 状态文件跨进程加锁与丢失更新（审计项 1.5）

日期：2026-11-18
范围：`src/core/atomic-json-store.js`、`src/core/system-message-queue-store.js`、四个队列 store
结论：**原报告对 1.5 的描述低估了问题。** 实测发现三项彼此独立的缺陷，其中两项（R2、R3）不是「后写者覆盖先写者」，而是更糟的形态：一项会把已经发出的消息**复活**回队列，另一项会让并发写**直接抛异常**。

---

## 1. 原审计项的描述与偏差

原描述：

> 1.5 加锁 + version/CAS。现状是多进程同时写同一状态文件（bridge 和 desktop 都会构造 `SystemMessageQueueStore`）靠原子 rename 防撕裂，但没有版本号，后写者会覆盖先写者 —— 上面那五个 store 的 `.corrupt-*` 备份只是取证，挡不住这种覆盖。

实测修正两点：

1. **「靠原子 rename 防撕裂」在 Windows 上不成立。** 两个进程同时把各自的临时文件 rename 到同一目标时，`rename` 会抛 `EPERM`（errno -4048，`operation not permitted`）。也就是说并发写的现实形态不是「静默覆盖」，而是**写入方抛异常**。对照实验 A 复现（见 §5）。
2. **存在一个与「无版本号」无关的第二条丢失路径**，它在加锁之后依然成立：`SystemMessageQueueStore.load()` 会「发现规范化结果与原文不同 → `save()`」。这次写用的是**锁外读到的快照**，而等锁可以阻塞 —— 于是它可能在「排干之后」才落地，把已发送的消息写回队列。对照实验 C 复现（见 §5）。

---

## 2. 三个根因

### R1 顺序读—改—写，跨进程无互斥（丢失更新）

```
bridge   读 [m0]          →  写 [m0, m1]
desktop      读 [m0]                    →  写 []
```

两次写都是完整合法的文件，`m1` 被报告为「已入队」后消失，无日志、无备份、无痕迹可查。

盘点（`grep "new SystemMessageQueueStore\|new AtomicJsonStore"`）确认多进程写者有三类：

| 进程 | 写的状态文件 |
| --- | --- |
| bridge（`src/core/app.js`） | system-message-queue / deferred-reply / checkin-config / reminder / desktop-state / supervision-plan |
| desktop（`src/desktop/main.js`、`supervision-dispatcher.js`） | system-message-queue / checkin-config / session / desktop-state / supervision-plan |
| checkin-poller 子进程（`src/app/system-checkin-poller.js`） | system-message-queue / checkin-config / session |

**修复**：锁挂在**文件**上，不挂在类上 —— `withFileLock(filePath, fn)` 保护 `<file>.lock`。这一点是设计关键：`SystemMessageQueueStore` 并不继承 `AtomicJsonStore`，两者必须竞争同一把锁，否则只修一半。

### R2 `load()` 用锁外快照回写文件（复活已发消息）

探针证据（4 个入队进程 + 1 个排干进程，800 条种子消息，逐操作日志）：

```
  0  15464:drain    SAVE 800      ← 构造函数 load() 判定需要规范化 → save()
  1  24796:enqueue  SAVE 800      ← 记完日志后阻塞在锁上……
  6  15464:drain    save 0        ← 排干，文件变成 0 条
 28  4984:enqueue   load 800      ← 文件又变回 800 条了
 30  15464:drain    load 800
 31  15464:drain    save 0
 32                drain drained=seed-0..seed-799   ← 同一批种子被排干了第二次
```

第 1 行那次写在第 6 行之后才落地，把它读到的 800 条**写回**了已排空的队列，同时抹掉期间入队的消息。这比「丢一条」更糟：用户已经被通知过这些消息。

**修复**：`load()` 改为纯读（`_readState()` 只返回 `{state, needsRepair}`）；需要持久化规范化结果时走 `_repairPersistedNormalisation()` —— **在锁内重新读一遍**，只有「锁内这一份仍然需要修复」才写。若期间已被排干/入队，就什么都不写。

行为保持不变：重启后仍会丢弃安静时段的过期积压、仍会迁移旧 supervision id（`test/proactive-coalescing.test.js` 两条断言逐字保留）。

### R3 并发 rename 抛 EPERM（不是丢数据，是写失败）

对照实验 A：HEAD 版本 `atomic-json-store.js` + 5 个进程 × 20 次 `update()`，**486ms 内即有一个进程崩溃**：

```
Error: EPERM: operation not permitted, rename
  '...\entries.json.11664.1794959168386.tmp' -> '...\entries.json'
  errno: -4048, code: 'EPERM', syscall: 'rename'
```

同类错误还出现在锁文件创建上，而且有**两种码**：

| 场景 | 错误码 | 何时出现 |
| --- | --- | --- |
| 并发 rename 到同一目标 | `EPERM` (errno -4048) | 稳定复现（486ms 内） |
| `openSync(lock, "wx")`，另一进程刚删锁 | `EPERM` | 高频 |
| 同上，同一窗口的另一种表现 | `ENOENT` | **1/25 轮**，只在全量并行的高争用下出现 |

两者都是 NTFS「删除挂起」：名字还在（或刚没），暂时无法 `CREATE_NEW`。

**修复**：

- `renameWithRetry()`：EPERM/EACCES/EBUSY 退避重试，最多 6 次，总上限约 55ms；
- 锁创建把 EEXIST/EPERM/EACCES/EBUSY 视为「暂时不是我的」，超时后以 `causeCode` 报出真实原因；
- `ENOENT` **不能无条件重试**（父目录真没了时重试只会把错误伪装成超时）⇒ 先 `statSync(dirname)` 确认目录还在，再重试。判别函数 `isTransientCreateMiss`。

> 这一条是压力测试逼出来的，不是读代码想出来的：单跑 12 次全绿，只有在「全量套件并行 + 并发用例」的组合下 25 轮才崩 1 次。定位后同样条件下 30 轮 0 次。

---

## 3. 实现

### 3.1 锁

- `<file>.lock`，`openSync(path, "wx")` 独占创建，写入 `{pid, at, token}` 后立即关闭句柄。
- 退避：`Atomics.wait(SharedArrayBuffer)` 同步睡 4ms 起、×1.5 上界 40ms、±25% 抖动（避免多个等待者步调一致地撞车）。
- **默认值顺序是硬约束**：`DEFAULT_LOCK_STALE_MS = 2000` **必须小于** `DEFAULT_LOCK_TIMEOUT_MS = 5000`。否则崩溃进程留下的锁永远等不到「按年龄回收」就被判定超时，之后所有写入整天失败。
- 陈旧判定两条独立信号：持有者 pid 已不存在（`process.kill(pid,0)` → ESRCH；EPERM 视为活着），或锁年龄超过 `staleMs`。删除前**重读一次内容比对**，避免删掉刚刚被别人接手的新锁。
- 释放只删「读回来 token 是我自己的」锁。读不到内容时**不删** —— 空锁属于「刚 openSync 还没写 payload」的别人。
- 可重入：同一进程对同一路径的重入用深度计数放行（`SystemMessageQueueStore.mutate()` → `save()` 就是这种合法重入），不会自锁。

### 3.2 CAS（版本校验）

原计划在文档里加 `version` 字段。**没有这样做**，理由：

- 每次写都是 `update()` 内「读→改→写」一次完成，没有调用方持有期望版本号，字段没有消费者；
- 七个 store 各自的 `normalize()` 会把它剥掉，加字段等于改七个 schema；
- 同一保证在存储层用**文件指纹**就能拿到，且不侵入 schema。

指纹 = `mtimeMs:size:ino`。**必须带 `ino`** —— NTFS 上 rename 会换 inode，而同一毫秒内的两次写可能让 mtime 和 size 完全相同，只比这两项会把「已替换」误判为「没变」。

`update()`/`updateIfChanged()` 在锁内：记录指纹 → 读 → 跑 mutator → 再取指纹；不一致说明有绕过锁的写者，**放弃本次写、在新鲜数据上重跑**，超过 5 次抛 `STATE_CONFLICT`。

因此对 mutator 有一条新约束：**必须对所给文档纯函数**。三处「往外部数组 push 结果」的写法已改为赋值式（下标），否则重跑会把同一批数据报告两次：

- `src/core/deferred-system-reply-store.js` `drainForSender`（`drained` / `discarded`）
- `src/core/timeline-screenshot-queue-store.js` `drainForAccount`
- `src/adapters/channel/weixin/reminder-queue-store.js` `listDue`

同时新增显式守卫：**mutator 内再写同一个文件**抛 `STATE_NESTED_WRITE`。它本来会与外层 CAS 冲突（外层的指纹永远对不上，重试到 `STATE_CONFLICT` 才报错），现在立刻报错。注意与「持锁期间再进 `update`」区分 —— 后者是合法的（`withFileLock(path, () => store.update(...))` 有测试覆盖）。

---

## 4. 改动清单

| 文件 | 改动 |
| --- | --- |
| `src/core/atomic-json-store.js` | `withFileLock` / `acquireLock` / `clearStaleLock` / `releaseLock` / `fileFingerprint` / `renameWithRetry` / `isFileLockHeldByProcess`；`read()` 缓存键改为含 inode 的指纹，且**读期间文件变化就不缓存**；`write()`/`update()`/`updateIfChanged()` 走锁；`_mutate` 内置 CAS 重试 |
| `src/core/system-message-queue-store.js` | 新增 `mutate()`（锁 + 重读）；`enqueue`/`drainForAccount`/`inheritMessagesFromPriorAccounts` 改走它；`save()` 加锁；`load()` 拆成 `_readState()` + `_repairPersistedNormalisation()`（锁内重读再修）；`save()` 用 `renameWithRetry` |
| `src/core/deferred-system-reply-store.js` | mutator 纯化 + `save()` 警示注释 |
| `src/core/timeline-screenshot-queue-store.js` | 同上 |
| `src/adapters/channel/weixin/reminder-queue-store.js` | 同上 |
| `test/state-store-concurrency.test.js` | 新建，10 条 |
| `test/fixtures/state-writer-child.js`、`test/fixtures/system-queue-child.js` | 新建，真实子进程 |

---

## 5. 对照实验（全部实跑，不是推演）

### A. 回退 `atomic-json-store.js` 到 HEAD，跑验收用例

```
not ok 1 - 100 concurrent updates across 5 processes lose nothing
  a writer process failed: Error: EPERM: operation not permitted, rename
  errno: -4048, code: 'EPERM', syscall: 'rename'
  duration_ms: 486.95
```

**不是丢数据，是写失败。**

### A'. 只关锁（保留重试与 CAS），同场景 100 次并发更新

| 配置 | 结果 |
| --- | --- |
| 关锁 | **22 / 100 条存活**，丢失 78 条，5 个子进程里 4 个以 `STATE_CONFLICT` 崩溃 |
| 带锁 | **100 / 100 条**，0 丢失，0 崩溃 |

说明：CAS 单独存在只能把「静默丢失」变成「响亮失败」；是锁让它变成成功。补丁只改了 `withFileLock` 首行为直通，其余（重试、CAS、指纹）全部保留。

### B. 回退 `system-message-queue-store.js` 到 HEAD，跑队列守恒

3/3 失败，失败形态同样是 `rename` EPERM 崩溃（`system-message-queue-store.js:61`）。

### C. 锁保留、但修复不重读（只用陈旧快照写回）—— 隔离 R2

2/3 失败：

```
error: 't3-0 was enqueued and then lost: neither drained nor still queued'
error: 't1-0 was enqueued and then lost: neither drained nor still queued'
```

**这是 1.5 最重要的一条证据：加了锁也不够**，`load()` 的回写必须在锁内重读，否则仍会复活/覆盖。修复后 5/5 通过（连跑 5 遍）。

### D. 桌面启动闸门

```
[desktop-smoke] ok
exit=0
heartbeatUntouched=true
stateFiles=accounts,desktop-state.json,electron-runtime,logs,reports,runtime-switch.json,supervision-plan.json,wechat-activity.json
```

state 目录**无 `.lock` 残留**。

### E. 全量

`998 tests / 996 pass / 1 fail / 1 skip`。唯一红仍是环境性的 `start menu sync points to the verified unpacked artifact`（PowerShell 80 列折行长路径，`TEMP=C:\cbtmp` 下即绿），与 1.5 前基线一致。新增 11 条全部通过。

### F. 高争用压力（定位 ENOENT 偶发崩溃）

| 条件 | 结果 |
| --- | --- |
| 单跑 12 次（含 2 个忙循环进程） | 12/12 通过 |
| 全量并行 + 并发用例 25 轮 | **1 轮崩**：`openSync: ENOENT ... system-messages.json.lock` |
| 修复（ENOENT 父目录判别）后同样条件 30 轮 | **0 轮失败** |

**教训**：单进程/低负载下反复通过，不能证明并发实现没问题。这条缺陷只在「全量套件并行」这种真实争用下每 25 次露一次头。

---

## 6. 测试清单（`test/state-store-concurrency.test.js`）

1. 5 进程 × 20 次 `update()` 无丢失（= 验收标准「100 次并发 update 无丢失」），并断言无 `.lock`/`.tmp` 残留；
2. **`DEFAULT_LOCK_STALE_MS < DEFAULT_LOCK_TIMEOUT_MS`**（顺序反了则崩溃留下的锁永远等不到回收）；
3. 死进程留下的锁被回收；
4. 年龄超窗的锁被回收（即使 pid 看起来还活着 —— 模拟 pid 复用）；
5. 活进程持有的锁**只等待、不偷**，超时抛 `STATE_LOCK_TIMEOUT`，且期间不写文件；
6. `write()` 与 `update()` 抢同一把锁；
7. mutator 抛错 → 锁释放、文件不变、后续可写；
8. mutator 内写同一 store → `STATE_NESTED_WRITE`，且不留锁；
9. `withFileLock` 内调 `update` 合法且不自锁；
10. 绕过锁的写被检测并合并（`["seed","external","mine"]`）；
11. 4 个入队进程 + 1 个排干进程（800 条种子）**消息守恒**：每条消息要么被排干、要么仍在队列，且不得凭空出现。

第 10 条的判别力来自 800 条种子：`SystemMessageQueueStore` 每次变更都重写整个文档，文件够大才能让 load 与 save 相隔毫秒级 —— 那正是队列积压时产品的真实窗口。

---

## 7. 刻意没做 / 残留

- **没有文档级 `version` 字段**。理由见 §3.2。若将来有「读一次、很久以后再写」的调用方，那时才需要它；目前指纹已覆盖。
- **「写整份内存快照」的 store 仍是 last-writer-wins**：`wechat-activity-store`、`proactive-delivery-log`、`credential-vault`、`diagnostic-capture`、`codex/session-store`、`daily-supervisor` 走 `write()`。锁会把文件操作串行化，但**不会**让「用旧快照覆盖」变成正确语义 —— 那是各 store 自己的调用模式问题，不在 1.5 范围。
- **四个 store 的 `save()` 是死 API**（`deferred-system-reply-store` / `reminder-queue-store` / `timeline-screenshot-queue-store` 外部无调用者；`checkin-config-store.setRange` 用的是「按入参构造整份文档」，不读旧内容，安全）。已加警示注释，未删除 —— 删除是行为变更，应单独做。
- **不支持跨机器/网络盘**：锁依赖本机 pid 存活检查。指向 SMB/OneDrive 同步目录的状态文件不在保证范围内。
- **`ENOENT` 的父目录判别没有单元测试**：`isTransientCreateMiss` 无法在测试里可靠伪造「目录存在但 `CREATE_NEW` 返回 ENOENT」，目前只有压力实验（§5 F）作为证据。
- **未验证**：真实多进程压测只覆盖 `AtomicJsonStore` 与 `SystemMessageQueueStore`；`SessionStore`、`DesktopStateStore`、`SupervisionPlanStore` 走的是同一条 `AtomicJsonStore` 路径，但没有各自独立的并发用例。
- `state.corrupt` 与 `STATE_LOCK_TIMEOUT` 都还没有接入 UI 健康面板，只在 `bridge.jsonl` 里可查。
