# 修复计划：Aidy 引擎丢失（CodeBuddy 凭据解密失效 → profile 被作废）

- 日期：2026-09-24 ｜ 状态：**计划定稿，未写代码**（待用户确认后执行）
- 触发：用户报「今晚 Aidy 微信连接又断开了」，怀疑与出门时 WiFi 断开有关
- 相关：`docs/2026-09-22-fix-plan-identity-and-gateway.md`（W1.1 网关密码 env 注入**已落地**）
- 证据明细：`.workbuddy/memory/2026-09-24.md`、`PITFALLS.md` §10

---

## 0. 结论摘要

**用户的猜测不成立**：WiFi 断开不是今晚彻底断连的原因。

真正链条（四段，每段都有直接证据）：

```
CodeBuddy CLI 读不出 access token（解密 key 缺失）
  → 网关 getUserInfo 401 / account list is empty
  → Aidy verifyLiveIdentity 判定「身份不匹配」
  → markRuntimeProfilesUnverified 把两个 profile 全部作废 + 清空 activeProfileId
  → requireVerifiedProfile 直接拒绝 → bridge exit 1（现为 NO_ACTIVE_ENGINE 快速失败）
  → 微信通道死
```

**中间还有一层独立故障**：15:45–22:36 期间 bridge 进程活着但 poll 请求全部 timeout（`httpStatus:0`, 37s）。这一段**与 WiFi 有关与否待定**（见 §5 待查）。

---

## 0.1 🔴 定案（2026-09-25 01:15 补充，覆盖 §2 / §3-Phase A）

**最上游根因已证到字节级：WorkBuddy 新版把凭据做成了「字段级加密」（`$wbEncrypted` 信封 + `~/.workbuddy/keyblob`），而解密密钥只由 WorkBuddy Desktop 通过 sidecar socket 投递给它自己拉起的 CLI。Aidy 以 `standalone` 拉起 CLI ⇒ 永远拿不到密钥 ⇒ `missing-key`。**

| 维度 | WorkBuddy Desktop 拉起的 CLI ✅ | Aidy 拉起的 CLI ❌ |
|---|---|---|
| `route` | `sidecar-socket` | `standalone` |
| `policy` | `fields` | `unset` |
| `receiverOutcome` | `received` | `not-applicable` |
| `wholeFileProtectionReady` | `true` | `false` |
| `hasAccessToken` | `true` | `false` |

**由此产生三个必须修正的原计划结论：**

1. **§2「最强假设」方向对了一半，但归因错了**：不是「Desktop 是否在运行」（它 15:43:10 起一直开着），而是 **Desktop 在 9-24 15:40 第一次运行新版时做了凭据格式迁移**。
2. **§3 Phase A 的 A1/A2/A2'' 全部无效，A2'（重登）已实测无效**：用户 23:51 重登后，23:46–23:52 的 12 条日志 **`hasAccessToken=false` 12/12**、`missing-key` 仍在（唯一变化是 22:36 那批的 `401` 消失）。
   ⇒ **「重登 / 重扫码 / 调启动顺序」这类用户侧动作一个都修不好 Aidy。** 原文里 A2' 的建议作废，勿再执行。
3. **§3 Phase C 从「并行小改进」升级为「唯一出路」**，但要按 §7 重写（原 C2/C3「不要销毁 profile」仍成立且更重要——本次 `uid` 全程没变，profile 却被作废了）。

---

## 1. 确证事实（可直接复查）

### 1.1 profile 已被作废
`~/.cyberboss/provider-profiles.json`：

| 字段 | 值 |
|---|---|
| `activeProfileId` | `""`（空） |
| `profiles[0]` `hy3` | `status:"unverified"`, `verifiedFingerprint:""`, `verificationError:"account_identity_changed"` |
| `profiles[1]` `我的 WorkBuddy` (deepseek-v4.1-flash) | 同上 |

### 1.2 bridge 当前拒绝启动（最新形态）
手动复现 `Aidy.exe <resources>/app.asar/bin/cyberboss.js start`：

```
[1086ms] [cyberboss] No active model profile is configured.
         Open Control Center to verify and activate one. [NO_ACTIVE_ENGINE]
→ 存活 1176ms 后 EXIT code=1
```

早前形态（22:40–22:53）依次是：`No compatible CodeBuddy command was found`（探测超时）→ `The active CodeBuddy login no longer matches this profile`（身份不匹配）→ 现在的前置快速失败。

### 1.2b A1 实测结果（23:53 用户执行）
用户在控制中心重实验证「我的 WorkBuddy」（modelId `deepseek-v4.1-flash`）→ **失败**：

```
配置“我的 WorkBuddy”测试失败：模型 ID “deepseek-v4.1-flash”未通过连接测试。
连接测试未通过。此配置尚未激活，不会改变当前运行配置。
（CODEBUDDY_START_TIMEOUT）
```

界面同时显示模型下拉为**静态兜底列表**，且当前项标注「**目录未返回**」——动态模型目录也拉不到（同一条鉴权链）。

**`CODEBUDDY_START_TIMEOUT` 的确切含义**（`process-host.js`，三处抛出，本例落到第二处）：

| 行 | 抛出条件 | 文案 |
|---|---|---|
| `:44` | 已有 child 在跑 | `Managed CodeBuddy is already running.` |
| **`:105-111`** | **child `exit` 事件先于 readiness** | **`Managed CodeBuddy exited before readiness (<code>).`** |
| `:96-103` | child `error` 事件 | `Managed CodeBuddy failed before readiness.` |

⇒ **不是超时等待，是网关进程自己早退了**。这与 `bridge.jsonl` 里 22:37/22:40/22:43 的 `runtime.transport.lifecycle process_exit` 是同一现象。

**完整因果链（已闭合，每一环都有证据）**：

```
access token 是加密字段，解密 key 不可用（AtRestEncryption missing-key
  + wholeFileProtectionReady:false + route:standalone）
  → 网关拿不到身份（401 / account list is empty）
  → 网关进程早退（exited before readiness）
  → aidy 报 CODEBUDDY_START_TIMEOUT / BRIDGE_NOT_READY
```

### 1.3 网关侧根因（关键，来自 `~/.codebuddy/logs/2026-09-24/resources__6bcf7f99*.log`）

`hasAccessToken` 是**唯一变量**，`hasSession` 与 `uid` 全程不变：

| 时间 | pid | hasSession | **hasAccessToken** |
|---|---|---|---|
| 10:32:38 | 15052 | true | **true** |
| 10:34:59 | 21372 | true | **true** |
| **22:36:59 起（共 18 次）** | 多 | true | **false** |
| 22:43:31 | 8476 | true | false |

`uid` 全过程恒为 `aa16772f-5b7d-4ffb-9207-da0194a15afe`（身份**没变**）。

配套错误（**均为 22:36:59 首次出现，10:3x 完全没有**）：

```
[Error]   [ExternalLinkAuthenticationProvider] fetch auth accounts error: Request failed with status code 401
[Error]   [ExternalLinkAuthenticationProvider] SignError: Failed to refresh session: account list is empty
[Error]   [ExternalLinkAuthenticationProvider] refresh token error: SignError: Failed to refresh session: account list is empty
[Warning] [FileAuthenticationStorage] [AtRestEncryption] unavailable adapter=credential-fields
            resource=auth/workbuddy-desktop.info operation=read category=missing-key role=cbc; continuing
[Info]    [CliDispatcher] [CredentialBootstrap] CBC receiver {"route":"standalone","policy":"unset",
            "readyConfig":"disabled","receiverOutcome":"not-applicable","wholeFileProtectionReady":false}
```

**读法**：CLI 需要解密 `auth/workbuddy-desktop.info`（WorkBuddy **桌面版**的凭据资源），但解密 key 取不到（`missing-key` / `wholeFileProtectionReady:false`），且这次启动走的是 **standalone** 路由、没有从父进程接收凭据。

### 1.4 代码侧对应点
- `runtime-adapter.js:154 verifyLiveIdentity` —— 每次派发都校验实时身份；失败即 `markRuntimeProfilesUnverified("codebuddy","account_identity_changed")` 并抛 `CODEBUDDY_LOGIN_REQUIRED`
- `core/provider-profile-store.js:166 markRuntimeProfilesUnverified` —— **批量作废该 runtime 全部 profile + 清空 activeProfileId**
- `runtime-supervisor.js:282 requireVerifiedProfile` —— 之后**直接拒绝**，不再尝试自愈
- `runtime-supervisor.js:445-450` —— bridge 的 blocking 错误会进 `phase:"error"` 并**停止重试**
- `distribution-locator.js:8` —— `PROBE_TIMEOUT_MS = 10_000`（实测 `--help` 需 7.7s，贴线）
- `process-host.js:79` —— W1.1 网关密码 env 注入**已在位**（本次故障**不是**密码问题，无 `CODEBUDDY_AUTH_FAILED`）

### 1.5 排除项
- **不是微信登录过期**：全程 `rpcCode` 无 `-14` → **不要重扫码**
- **不是网络**：系统代理 `ProxyEnable=0`；User/Machine 级无 `*_PROXY`；`dns.lookup` 11ms（无 AAAA）；`fetch https://ilinkai.weixin.qq.com/` 163ms/404
- **不是网关密码**：无 `CODEBUDDY_AUTH_FAILED`

---

## 2. 最强假设

**Aidy 拉起的 CodeBuddy 网关拿不到解密凭据的 key（`wholeFileProtectionReady:false` + standalone 路由），因此读不出 access token。**

10:32–10:35 时是好的，10:35 → 22:36 之间劣化。**未证实**劣化的直接触发者。

时间上的可疑邻居（**相关性未证实**）：
- `~/.codebuddy/local_storage/` 目录 mtime = **22:36:59**（与转折点同秒），其中两个 `.info` 同秒被改写
- WorkBuddy Desktop 主进程（PID 7312）= **15:43:10** 启动；2 分钟后（15:45）poll 开始超时
- WorkBuddy `debug.log` 最后写入 = **15:40:28**

---

## 3. 修复方案（分级，逐级验证）

### Phase A — 立即恢复（用户操作）

> **A1 已于 23:53 实测失败**（`CODEBUDDY_START_TIMEOUT`，见 §1.2b）。下面是**修正版**——原 A2 的假设已被证伪。

**为什么原「重启顺序」方案大概率无效**：WorkBuddy Desktop 主进程（PID 7312）自 **15:43:10** 起一直开着、从未关闭，而故障发生在 **22:36:59**。⇒「Desktop 是否在运行」**不是变量**，重启顺序改变不了 key 的可用性。

**A2'（新首选）在 WorkBuddy 里退出登录 → 重新登录**

- 依据：唯一失效的是**解密凭据的 key**（`AtRestEncryption missing-key`、`wholeFileProtectionReady:false`）；token 是加密字段，而明文字段（`uid`、`hasSession`）全程读得出。**重新登录会重建加密凭据及其保护**，这是唯一直接打中病根的动作。
- 操作：WorkBuddy 内退出登录 → 重新登录 → 回 Aidy 重跑 A1
- ⚠️ **代价：会中断当前对话的 WorkBuddy 会话**（本诊断会话就跑在 WorkBuddy 上）。重登后回来继续即可。
- **成功判据**：网关日志出现 **`hasAccessToken=true`**（最硬指标）；随后 A1 通过

**A2''（备选，更轻）完全退出 Aidy + WorkBuddy 后重来**

- 全退（含托盘）→ **先启 WorkBuddy 并确认登录** → 再启 Aidy → 重跑 A1
- 期望值较低（理由见上），但成本仅 1 分钟，可作为 A2' 前的一次尝试

**A3. 若 A2'/A2'' 都失败 → 升级为「凭据保护机制」专项排查**

- 目标：查清 `AtRestEncryption` 的 key 来源（§5.1）。命中文件：
  `cli/dist/codebuddy-lite-wb.mjs`、`cli/dist/codebuddy-headless.js`（均已压缩，需解压定位
  `createCredentialFieldCodec` / `isWholeFileProtectionReady` / `CredentialBootstrap`）
- **本轮已拿到的关键线索**：CLI 期望父进程以 **`managed-ready`** 模式启动它
  （源码：`receiverOutcome: "managed-ready"===kind ? "waiting" : "not-applicable"`），
  而 aidy 走的是 **`standalone`**。⇒ 需要判断 aidy 是否**本应**以 managed-ready 方式拉起网关，还是必须等 Desktop 先解锁凭据。

### Phase B — 验证（我做，只读）

每步之后我执行：

```bash
# B1 profile 状态
node -e "const j=require(require('os').homedir()+'/.cyberboss/provider-profiles.json');
console.log('active:',JSON.stringify(j.activeProfileId));
for(const p of j.profiles) console.log(p.name,p.status,p.verificationError,JSON.stringify(p.verifiedFingerprint).length);"

# B2 网关是否拿到 token（今天最新那份日志）
grep -c 'hasAccessToken=true'  ~/.codebuddy/logs/$(date +%F)/resources__*.log
grep -c 'hasAccessToken=false' ~/.codebuddy/logs/$(date +%F)/resources__*.log

# B3 bridge 是否起来
node -e "const fs=require('fs');const l=fs.readFileSync(require('os').homedir()+'/.cyberboss/logs/desktop.jsonl','utf8').trim().split('\n');
console.log(l.slice(-6).map(x=>JSON.parse(x).event).join(' | '));"
```

### Phase C — 治本（代码改动，需打包；**本轮不动**）

| # | 目标 | 位置 | 改动要点 |
|---|---|---|---|
| **C1** | 探测超时太紧 | `distribution-locator.js:8` | `PROBE_TIMEOUT_MS` 10s → 30s。实测 `--help` 7.7s、连跑 3 次 6.7/7.7/8.9s，**贴线必挂**；这是 22:40–22:43「找不到 CodeBuddy」的直接原因 |
| **C2** | 作废策略过激 | `runtime-adapter.js:154`、`provider-profile-store.js:166` | **瞬时错误不应销毁 profile**：区分「身份真的变了」（uid 不同）与「凭据/网络暂时读不到」（uid 相同但 token 缺失）。本例 `uid` 全程相同，却被判成 `account_identity_changed` |
| **C3** | 无自愈路径 | `runtime-supervisor.js:282` | profile 为 unverified 时，若原因是瞬时类，**自动重跑一次验证**（有限次 + 退避），而不是永久拒绝；或**保留 `activeProfileId`**，只标 unverified，让 UI 提示「需重新验证」而非「没有引擎」 |
| **C4** | 凭据引导诊断力弱 | 如需改 aidy 侧 | 把 `wholeFileProtectionReady` / `route` / `hasAccessToken` 这类网关态**提升到 aidy 侧日志**，避免每次都要去挖 CLI 日志 |

**C1 是独立的小 diff**，优先级最高（它单独就能消掉一整类崩溃循环）。C2/C3 是同一设计问题的两面，建议一次成型。

### Phase D — 发布纪律

按 `PITFALLS.md` §2/§8：产物冻结后不碰被打包路径 → **先 commit 再打包** → 每个 electron-builder 目标单独调用 → 补跑 `desktop:sync-start-menu` → 三闸门（`verify:release-names` / `verify:artifacts` / `verify:desktop-boot`）全过。改桌面端接线必须跑最后一条。

---

## 4. 明确不做（红线）

- ❌ **不要重新扫微信码** —— 无 `-14`，重扫会吊销正常会话（既有教训）
- ❌ **不要手改 `provider-profiles.json`** —— `verifiedFingerprint` 由代码计算，手填必被后续校验打回；且上游不通时改也白改
- ❌ **不要删 `~/.codebuddy/local_storage/`** —— 里面是凭据/配置条目，删了可能丢登录态
- ❌ **不要改 WorkBuddy 安装目录或版本**
- ❌ **在 C1/C2 打包前反复重启 Aidy** —— 9-22 计划已警告过「重启运行时」的风险；本机已实测重启会触发 profile 作废链
- ❌ 不要为绕开 `dist/` 锁另建一堆 dist 备份目录

---

## 5. 待查项（未证实，需要时再挖）

1. **`AtRestEncryption missing-key` 的 key 到底从哪来** —— 命中文件：`cli/dist/codebuddy-lite-wb.mjs`、`cli/dist/codebuddy-headless.js`（均已压缩，需解压定位）。**这是全链条最上游**，查清它才能确定 A2/A3 是否够、是否必须走 A4。
2. **22:36:59 是谁改写了 `local_storage/` 的两个 `.info`** —— 与转折点同秒，但写入者未确认。
3. **15:43:10 WorkBuddy 重启 与 15:45 poll 超时是否相关** —— 目前只有时间相邻，无因果证据。需要用户提供出门时刻来判断 poll 那一段是否真的是 WiFi 断。
4. **为什么 10:32 那条路径能拿到 key（无 CredentialBootstrap 记录）而 22:36 走 standalone** —— 两者启动上下文差异未查明。

---

## 6. 风险表

| 风险 | 缓解 |
|---|---|
| A1 触发 `CODEBUDDY_AUTH_FAILED`，被误判为「网关密码坑」 | 两码事：密码坑错误码是 AUTH_FAILED；本例是 401 + `missing-key`。先看网关日志再定性 |
| 用户按旧习惯「重扫码」 | 已列入红线；诊断结论里显式说明无 `-14` |
| 反复重启 Aidy 反而加重作废 | Phase A 的 A2 要求**有顺序地**全退全起，不是随机重启 |
| C2/C3 改动影响正常作废路径（真换账号场景） | 判据用 `uid` 是否变化区分，真换账号仍必须作废；单测覆盖两种情况 |
| 打包期新鲜度校验失败 | 沿用既有发布纪律 |

---

## 7. 根因定案与修订方案（2026-09-25 01:15，覆盖 §5 第 1 项）

### 7.1 完整因果链（每一环都有文件级证据）

```
9-21 20:37  WorkBuddy 升级落盘（5.6.2 / CLI 2.147.0）—— 但 Desktop 未重启，旧版本继续用
9-22/23    Desktop 一次都没运行（logs/migration/ 无该两日文件）
9-24 10:32  Aidy 引擎正常（凭据当时仍是【明文】）
9-24 15:33/15:40/15:43  Desktop 首次运行新版本
9-24 15:40  ★ 凭据格式迁移：
              · ~/.workbuddy/keyblob 落盘（protectorKeyId = 9127dea1b44020a7）
              · %LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info
                4137 B 明文 → 9093 B（敏感字段变 $wbEncrypted 信封）
9-24 ~22:36  Aidy 引擎进程重启 → 重读凭据 → 解不开
9-24 22:36:59→  AtRestEncryption category=missing-key / hasAccessToken=false（18 次）
             → 网关 getUserInfo 401 → verifyLiveIdentity 判「身份不匹配」
             → markRuntimeProfilesUnverified 作废全部 profile、清空 activeProfileId
             → bridge BRIDGE_NOT_READY / NO_ACTIVE_ENGINE → 微信通道死
9-25 01:0x   用户重登 WorkBuddy → hasAccessToken 仍 12/12 = false（无效）
```

**为什么「早上好的、晚上突然全断」**：Aidy 引擎进程（pid 21372）从 10:34 起一直活着，token 缓存在内存里；15:40 的格式迁移对它**没有即时影响**，直到 22:36 进程重启重读凭据才暴露。

### 7.2 凭据文件与密钥的对应关系

| 对象 | 路径 / 值 |
|---|---|
| 凭据文件 | `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info` |
| 迁移前形态 | 4137 B，`{"account":{"uid":"…","nickname":"Strange🌈⃤","uin":"…","lastLogin":true,…}}`（`$wbEncrypted` 0 次） |
| 迁移后形态 | 9093 B，`{"account":{"uid":"…"(明文),"nickname":{"$wbEncrypted":1,"envelope":"…"}}}` |
| 信封 keyId | `9127dea1b44020a7` |
| keyblob | `~/.workbuddy/keyblob`（全盘唯一）：`{"version":1,"keyId":"a5974826da2f68ba","slots":[{"type":"static-v1","protectorKeyId":"9127dea1b44020a7","wrapped":"…"}]}` |
| 解包条件 | `unwrapStaticV1Slot()` 要求 `slot.protectorKeyId === protectorKey.keyId`，否则 `unavailable("missing-key")` |
| **protectorKey 来源** | **不在 keyblob 内**，只能由父进程经 sidecar socket 投递（见 7.3） |

### 7.3 启动模式决定一切（CLI 产物原文）

```js
ek = getCredentialProtectionPolicy(process.env);
ex = classifyStartupCredentialProtectionMode(ek, eE, process.argv.includes("--prewarm"));
//   --prewarm                          → "prewarm"
//   ek === undefined                   → "standalone"      ← Aidy 走这条
//   ek 无效 / eE.kind !== "ready"       → "managed-invalid"
//   否则                                → "managed-ready"
route = ex === "prewarm" ? "prewarm" : ex === "managed-ready" ? "sidecar-socket" : "standalone";
```

投递相关环境变量：`CODEBUDDY_SIDECAR_CREDENTIAL_BOOTSTRAP_SOCKET`、`CODEBUDDY_SIDECAR_READY_SESSION_ID`、`CODEBUDDY_SIDECAR_READY_SOCKET`、`CODEBUDDY_SIDECAR_READY_TOKEN`。

**CLI 自身的缺口**：`standalone` ⇒ `policy="unset"` ⇒ `resolveAtRestEncryptionMode()` 判 **`disabled`** ⇒ CLI **主动关掉 at-rest 解密层**，却仍去读一个**已经是密文**的文件 ⇒ `CRYPTO_UNAVAILABLE` ⇒ 归类 `missing-key`。**这是产品侧缺陷，不是 Aidy 调错 API。**

### 7.4 已排除（勿再回头查）

- ❌ WiFi 断开导致（网络体检全绿、时间窗也对不上）
- ❌ 微信登录过期（全程无 `rpcCode -14`）→ **不要重扫码**
- ❌ 网关密码坑（无 `CODEBUDDY_AUTH_FAILED`；W1.1 已落地）
- ❌ 「先启 WorkBuddy 再启 Aidy」的启动顺序（Desktop 全程没关过）
- ❌ 重新登录 WorkBuddy（09-25 01:0x 实测无效）
- ❌ `[LocalStorage] Pending payload … awaiting renderer apply`（自 9-10 起每次启动都有，长期常态）
- ❌ `~/.codebuddy/local_storage/entry_*.info`（不是凭据，别删）

### 7.5 修订后的方案（按性价比排序）

**P1 — Aidy 侧：识别该状态并「说人话 + 停止瞎重试」**（低风险、必须先做）
- 探测信号（任一命中即定性）：`provider-profiles.json` 的 `verificationError`、网关日志 `AtRestEncryption … category=missing-key`、`CredentialBootstrap.route === "standalone"`、`wholeFileProtectionReady === false`。
- 行为：**不进入 3 次熔断重试**；UI **不得**显示"通道正常"（PITFALLS §13 的 UI 说谎问题会在这里复现）；给出明确文案，例如「WorkBuddy 桌面端已启用凭据保护，Aidy 无法读取其登录凭据；请待适配版本」。
- 同时把 `route / policy / receiverOutcome / wholeFileProtectionReady / hasAccessToken` 提进 Aidy 侧日志（原 C4）。

**P2 — Aidy 侧：改用不依赖该凭据文件的凭据来源**（真正能恢复可用）
- CLI 支持 `CODEBUDDY_API_KEY`、`CODEBUDDY_AUTH_TOKEN`、`CODEBUDDY_CREDENTIALS_IN_MEMORY`（`"1"` 表示凭据在内存、不读文件）。
- Aidy 侧已有 `builtin-api` runtime 分支 ⇒ **让用户在 Aidy 里填一个 CodeBuddy/兼容 API Key 走直连**，即可绕开整条 at-rest 链。
- 待验证：`CODEBUDDY_AUTH_TOKEN` 是否足以让网关完成 getUserInfo（否则仍挂身份校验）。

**P3 — Aidy 侧：自建 sidecar 投递**（工作量大、前提未验证）
- 需注入 `CODEBUDDY_SIDECAR_*` 环境变量并自己扮演投递方，**前提是能自行算出 protector key**。
- `static-v1` 的「static」暗示密钥可能内置于构建产物（`normalizeAtRestBuildKeyPayload` / `atRestSecretKey` / `product.json`），**未验证**，先做只读调研再决定。

**P4 — 给 WorkBuddy 官方报缺陷**（并行）
- ① `standalone` 下 crypto 层被禁用却仍要读密文凭据；② 错误被包装成"登录失效"（`CODEBUDDY_LOGIN_REQUIRED` / `account_identity_changed`），**误导用户反复重登/重扫码**。

**P5 — 仍然独立成立、要单独修的原 C 系列**
- C1 `PROBE_TIMEOUT_MS` 10s → 30s（实测 `--help` 6.7/7.7/8.9s 贴线）。
- C2 瞬时错误不得批量销毁 profile —— **本次 `uid` 全程没变，profile 却被全量作废**，这条现在证据更硬。
- C3 保留 `activeProfileId` / 加自愈路径。

### 7.6 ⚠️ 运维提醒

`%LOCALAPPDATA%\@genieworkbuddy-desktop-updater\installer.exe`（530 MB，mtime **9-23 11:48**）是**尚未安装的待更新包**。**下一次升级后的「首次运行」极可能再次触发凭据层改写**，届时 Aidy 需要重新确认状态。**不要为了绕开本问题而手动安装/回滚 WorkBuddy 版本**（红线不变）。

### 7.7 对用户的结论口径

- 是 **WorkBuddy 新版凭据加密**导致的，`9-24 15:40` 生效；**不是** WiFi、**不是**微信登录过期、**不是** Aidy 配置错。
- **用户侧已无任何可执行的修复动作**（重登已实测无效）。
- 要恢复只能二选一：**WorkBuddy 官方修**，或 **Aidy 侧改造**（P1 必做、P2 最可能真恢复）。

