# Phase 0 止血实施记录（2026-11-17）

对应 `docs/audits/2026-11-17-aidy-full-audit.md` §7 Phase 0 的 10 项改动。本文只记录**做了什么、怎么证明它有效、还有什么没覆盖**，不重复审计报告的缺陷分析。

## 结论

| 指标 | 数值 |
|---|---|
| Phase 0 项目 | 10 / 10 完成 |
| 新增测试文件 | 11 个，125 条用例，全绿 |
| 全量测试 | 912 tests / 910 pass / 1 fail / 1 skip（41.7s） |
| 桌面启动闸门 | `node scripts/desktop-smoke.js` → `exit=0`、`heartbeatUntouched=true`、零 console error |
| 行为验证方式 | 每项都做「原版 vs 修复版」对照：原版跑同一组用例必须红 |

唯一红灯 `start-menu-shortcut.test.js` 与本轮改动无关，见 §4。

## 1. 逐项对照结果

每一行都是把**实现文件回退到 `HEAD` 版本**后跑同一个测试文件得到的真实数字，不是推断。

| # | 改动 | 新增测试 | 原版（HEAD） | 修复版 |
|---|---|---|---|---|
| 0.1 | outcome 词表单一真源 | `supervision-outcome-contract` | 词表缺 5 个值，`update()` 直接抛错 | 6 / 6 |
| 0.2 | `tick()` per-item 隔离 | `supervision-dispatcher-tick` | 0 pass / 6 fail（单条异常打断整轮 tick） | 6 / 6 |
| 0.3 | 随机查岗退避由回复驱动 | `supervision-random-backoff` | 4 pass / 4 fail（无回复也恒 1x） | 8 / 8 |
| 0.4 | 入站 owner 闸门 | `inbound-owner-gate` | 9 pass / 1 fail（非 owner 消息进 turn） | 10 / 10 |
| 0.5 | 发文件三重闸门 + 审批 `ask` | `channel-file-policy` | 11 pass / 2 fail（`accounts/*.json` 可外发） | 13 / 13 |
| 0.6 | IPC 信任边界 + 窗口加固 | `ipc-trust` | 9 pass / 1 fail（任意 sender 可调） | 10 / 10 |
| 0.7 | `SessionStore` 换原子存储 + 单例 | `session-store-persistence` | 双实例互相覆盖（手写对照脚本） | 8 / 8 |
| 0.8 | turn gate 过期 + thread 二次沉默 | `turn-gate-recovery` | 2 pass / 9 fail（永不结束的 running） | 11 / 11 |
| 0.9 | `/bind` 路径校验收口 | `workspace-bind-policy` | 12 pass / 5 fail | 17 / 17 |
| 0.10 | 附件下载 origin 白名单 + 钉 IP + 宏内容判定 | `inbound-media-policy` + `media-http-client` | 9 fail（旧测试结构下的原版 `media-receive`）；lookup 断线 1 fail；宏退回按扩展名 2 fail | 21 / 21 + 15 / 15 |

原版跑出来的红灯里，最有说服力的三条（都是「修复前的产品真的会这么干」）：

- **0.9**：`/bind ~/.cyberboss/accounts` 在原版下**写入了 1 条 binding** —— 微信登录令牌目录成了工作目录。`/bind ~/.ssh` 同样成功。
- **0.10**：内网 URL 用例在原版的失败信息是 `no socket may be opened for an intranet URL` —— 即原版**真的对 `169.254.169.254` 开了 socket**，并把响应写进 `stateDir/inbox`，随后被引到运行时回合里。
- **0.7**：原版双实例交替写，`binding = {"senderId":"user-1"}`，`accountId` 被另一个实例的旧快照抹掉。

## 2. 新增模块

| 文件 | 职责 |
|---|---|
| `src/core/supervision-outcomes.js` | outcome 唯一真源 + 中文文案；policy / plan-store / renderer 三处漂移的收敛点 |
| `src/core/inbound-owner-gate.js` | 入站归属判定；`getSessionStore` 以函数注入（runtime adapter 是懒创建的） |
| `src/core/supervision-feedback-store.js` | `lastUserReplyAt` 单写单读，只向前推进 |
| `src/services/sendable-file-policy.js` | 发文件：`realpath` containment + 扩展名/basename denylist + 大小上限 |
| `src/desktop/ipc-trust.js` | `assertTrustedIpcEvent` + `createTrustedHandle` + `hardenWindow` |
| `src/core/workspace-bind-policy.js` | `/bind` 白名单（home/cwd）+ denylist + `~` 展开 + `homeDir` 注入 |
| `src/services/inbound-media-policy.js` | 附件下载：origin 白名单 + 私网地址拒绝 + 扩展名降级 + OOXML 宏内容判定 |
| `src/services/media-http-client.js` | 附件传输：`node:http(s)` + `lookup` 钉 IP + 禁重定向 + 流式大小上限 + gzip 解码 |

## 3. 实施中被证伪的既有假设

审计阶段写下的判断，有一部分在动手时才被证实或被推翻，这里如实记录：

1. **`test/codex-approval.test.js:49` 确实是把缺陷钉成契约** —— 它断言 `cyberboss_channel_send_file` 的 `approval_mode="auto"`。已改为 `doesNotMatch`。这是本次唯一一处「为了让行为正确而修改既有断言」的地方。
2. **`test/identity-key-migration.test.js` 的写法已经失效** —— 它直接 `store.state.bindings[key] = ...` 写快照。`state` 改成 getter 投影后必须走 `updateBinding`。属于测试跟随接口变更，不是放宽断言。
3. **`test/system-inbound.test.js` 的两条图片用例需要改夹具，分两步。** 一、origin 白名单上线后 `https://example.com/photo.jpg` 必然被拒，换成已配置的 CDN 源（`https://cdn.example.com/photo.jpg`）。二、传输层从 `fetch` 换成 `node:http(s)` 后，原来的 `global.fetch` mock 不再生效，改用 `mediaRequest` 注入（与生产默认值同一接口）。**两次都只动夹具，断言一字未改。**
4. **owner 闸门不能纯 fail-closed** —— 默认安装没有 owner 配置，纯拒绝会让新用户收到第一条消息时就是静默失败。最终设计是 lock-on-first-use：唯一宽松分支在写入 lock 后自我关闭；多个 binding 且无 lock 时判 `ambiguous` 并拒绝（猜错就是永久 fail-open）。
5. **P0-09 是两处独立的「永不结束的 running」** —— turn gate 与 `threadState.status` 由不同事件清除，只修一处仍会卡死。
6. **`resolveRandomBackoff` 的 streak 必须忽略「回复之前」的查岗** —— 否则用户回到对话后仍被历史欠账拖住，退避不会归零。
7. **`collectAllowedSendRoots` 的两层嵌套**（`threadIdByWorkspaceRootByRuntime::runtimeId::workspaceRoot`）是测试抓出来的实现 bug，不是测试写错。
8. **「`verify:desktop-boot` 要出包才能跑」是我上一轮的误判。** `scripts/desktop-smoke.js` 用 `require("electron")` 直接 spawn `src/desktop/main.js`，全程源码路径，与 `dist/` 无关。它当时就能跑，一跑就绿。
9. **「DNS rebinding 只能等 Phase 2.2 的统一 http-client」也是误判。** `node:http(s)` 的 `lookup` 选项拿到的返回值就是 socket 实际连接的地址，没有二次解析；把校验放进 `lookup` 就闭合了，不需要等分层重构。`fetch` 做不到，是因为它把解析藏在拿不到的 socket 里 —— 结论应该是「换传输层」，不是「等重构」。
10. **宏文档「按扩展名一刀切」是懒办法。** OOXML 是 zip，`vbaProject.bin` 作为条目名**明文存在**于 local file header，不压缩。扫字节即可精确判断「这个 `.docm` 到底带不带宏」，于是宏无关的文档不再被误伤，而 `.docx` 里走私的宏反而能被抓到。

## 4. 三项残余的处理结果

上一版这里列的三条，现在都闭合了，方式与原来的判断不同：

| 原残余 | 处理 |
|---|---|
| `verify:desktop-boot` 未跑，需重新出包 | **已跑，且不需要出包。** `desktop-smoke.js` 是源码启动。`exit=0`、`heartbeatUntouched=true`、零 console error。另用探针确认 `desktop.jsonl` 里 `guard_denied` 命中为 0 —— 即 `RENDERER_URL` 匹配，渲染进程的合法 `getSnapshot` 没有被 IPC 闸门误杀（若误杀，每次启动都会留一条 WARN）。 |
| DNS rebinding 只校验字面量 | **已闭合。** 传输层从 `fetch` 换成 `node:http(s)`，`lookup` 里校验并返回地址 —— 返回的地址就是 socket 连接的地址，无二次解析。关键用例「the socket really consults the pinned lookup」用错误码区分接线与否（`MEDIA_PRIVATE_ADDRESS` vs `ENOTFOUND`），并把接线断开后确认它变红。 |
| 宏文档按扩展名一刀切 | **已改成按内容判断。** 宏无关的 `.docm` 保持原名，`.docx` 里走私的 `vbaProject` 会被降级。对照实验：退回按扩展名判断，恰好红 2 条（误伤 + 漏检各一条）。 |

## 5. 仍然存在的残余

1. **真实腾讯 CDN 的下载路径没有跑过。** 沙箱到 `novac2c.cdn.weixin.qq.com` 不可达，传输层的行为等价性目前由本地 HTTP server 的 8 条用例支撑（200 / 302 / 503 / 声明超限 / 流式超限 / gzip / 超时 / 钉 IP）。**第一次真机收附件时必须确认图片能正常落盘** —— 这是本轮唯一的「代码没被真实对端验证过」的地方，优先级最高。
2. **老二进制 Office 格式的宏不检测**（`.doc` / `.xls` 的宏流是压缩存储，`vbaProject` 字节扫描无效）。它们不在危险扩展名名单里，双击不会执行任何东西，所以不构成同级风险；真要覆盖需要 OLE 复合文档解析，不属止血范围。
3. **`requestMedia` 只连第一个解析结果，没有 happy-eyeballs。** 若某域名在 IPv6 上不可达而解析结果把 AAAA 排在前，下载会失败。对附件场景可接受（失败会明确报错、可重试），但不如 undici 的 `autoSelectFamily` 健壮。
4. **`start-menu-shortcut.test.js` 常红是环境问题。** 该测试断言 PowerShell 输出的快捷方式属性，而 PowerShell 在 80 列处折行长路径（本沙箱 `%TEMP%` 在 `...\WorkDaddy\client-tmp\workbuddy-cn\` 下）。把 `TEMP` 指到 `C:\cbtmp` 后同一测试通过，`scripts/` 本轮未被修改。修法是在脚本输出处加 `-Width`，属 Phase 2 CI 项。
5. **`verify:artifacts` / `verify:release-names` 是产物校验**，只在出包后有意义，本轮未出包，故未跑。

## 6. 下一步

Phase 1（可靠性）：`1.1` 凭据链是唯一影响「能不能用」的一项 —— 当前 `account_identity_changed` 会把 profile 一次性作废并 3 次熔断，重登 WorkBuddy / 重扫码都修不好（见 `docs/2026-09-24-fix-plan-engine-credential-loss.md`）。建议先做 1.1，再按 1.2 → 1.6 的顺序推进。

