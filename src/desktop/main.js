const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell, Tray } = require("electron");
const dotenv = require("dotenv");
const { rasterizeBrandIcon } = require("./brand-icon");
const { createTrustedHandle, hardenWindow } = require("./ipc-trust");
const { shouldShowWindow, nextHiddenByUser } = require("./window-visibility");

const { CheckinConfigStore, resolveDefaultCheckinRange, listCheckinPresets, resolveCheckinPreset, CUSTOM_PRESET_ID } = require("../core/checkin-config-store");
const { ComponentLogger, queryLogs } = require("../core/component-logger");
const { createCorruptionReporter } = require("../core/atomic-json-store");
const { readConfig } = require("../core/config");
const { DesktopStateStore, DESIRED_STATES } = require("../core/desktop-state-store");
const { PersonaPackStore } = require("../core/persona-pack-store");
const { ProviderProfileStore } = require("../core/provider-profile-store");
const { computeVerificationFingerprint } = require("../core/provider-profile-store");
const { SupervisionPlanStore } = require("../core/supervision-plan-store");
const { WechatActivityStore } = require("../core/wechat-activity-store");
const { DiaryService, formatDate } = require("../services/diary-service");
const { ZhijiantimeClient, ZhijiantimeSyncService } = require("../integrations/zhijiantime");
const { BackupService } = require("../services/backup-service");
const { createOpenCodeRuntimeAdapter } = require("../adapters/runtime/opencode");
const { createCodexRuntimeAdapter } = require("../adapters/runtime/codex");
const { createClaudeCodeRuntimeAdapter } = require("../adapters/runtime/claudecode");
const { createCodeBuddyRuntimeAdapter, verifyCodeBuddyEchoTool } = require("../adapters/runtime/codebuddy");
const { locateCodeBuddyDistribution } = require("../adapters/runtime/codebuddy/distribution-locator");
const { listWeixinAccounts, loadWeixinAccount } = require("../adapters/channel/weixin/account-store");
const { ProviderCatalog } = require("../services/provider-catalog");
const { ProviderVerifier } = require("../services/provider-verifier");
const { CredentialVault } = require("../security/credential-vault");
const { DiagnosticCapture } = require("../security/diagnostic-capture");
const {
  ModelSettingsService,
  buildEngineSnapshot,
  registerModelSettingsIpc,
} = require("./model-settings-service");
const { RecordsService } = require("./records-service");
const { ReportScheduler } = require("./report-scheduler");
const { RuntimeSupervisor } = require("./runtime-supervisor");
const { RuntimeProfileVerifier } = require("./runtime-profile-verifier");
const { SupervisionDispatcher } = require("./supervision-dispatcher");
const { WindowsTaskService } = require("./windows-task-service");
const { resolveOnboardingStatus, resolveWeixinAccountStatus } = require("./onboarding-state");
const { prepareElectronWorkingDirectory } = require("./electron-working-directory");
const { resolveWechatStatus } = require("./connection-diagnostics");
const channelHealthView = require("./channel-health-view");
const { WeixinLoginRunner } = require("./weixin-login-runner");
const { createWechatLoginRecovery } = require("./wechat-login-recovery");
const { BRAND, configureElectronBranding } = require("./brand");

const rootDir = path.resolve(__dirname, "..", "..");
loadEnvironment(rootDir);
process.env.CYBERBOSS_HOME ||= rootDir;

const config = readConfig();
configureElectronBranding(app, path, process.argv);
const stateDir = config.stateDir || path.join(os.homedir(), ".cyberboss");
prepareElectronWorkingDirectory(stateDir);
const logDir = path.join(stateDir, "logs");
const logger = new ComponentLogger({ logDir, component: "desktop" });
// The one URL the control center is allowed to be. Used both as the IPC origin
// allowlist (see ipc-trust.js) and as the navigation target.
const RENDERER_URL = pathToFileURL(path.join(__dirname, "renderer", "index.html")).href;
const stateStore = new DesktopStateStore({
  stateDir,
  onCorrupt: () => logger.error("desktop_state.corrupt", { category: "corrupt-data" }),
});
const planStore = new SupervisionPlanStore({ stateDir });
const recordsService = new RecordsService({ stateDir });
const checkinConfig = new CheckinConfigStore({
  filePath: config.checkinConfigFile,
  onCorrupt: createCorruptionReporter(logger),
});
const personaPackStore = new PersonaPackStore({
  stateDir,
  filePath: config.personaPackFile,
  packsDirs: [config.personaPacksDir, config.personaPacksUserDir],
});
// Read-only here: the bridge child process is the writer. That file is the
// channel heartbeat, and reading it is what lets the control center notice a
// bridge that is still alive but no longer reaching WeChat.
const wechatActivityStore = new WechatActivityStore({ stateDir });
const profileStore = new ProviderProfileStore({ filePath: config.providerProfilesFile });
const supervisor = new RuntimeSupervisor({ rootDir, stateDir, logger, profileStore });
// A successful scan has to revive the background as well. After an expired
// session the supervisor parks in `error` and deliberately never auto-restarts,
// so without this hook the credential the scan just wrote would sit unused and
// the card would keep claiming the session was expired.
const wechatLoginRecovery = createWechatLoginRecovery({ supervisor, logger });
// Login runs in this process so the QR code can be drawn in the control center
// instead of a detached terminal window.
const weixinLoginRunner = new WeixinLoginRunner({
  config,
  onUpdate: (state) => {
    void wechatLoginRecovery.handleStatus(state?.status);
    publishSnapshot();
  },
});
const credentialVault = new CredentialVault({ filePath: config.credentialVaultFile });
const diagnosticCapture = new DiagnosticCapture({ filePath: config.diagnosticCaptureFile });
const providerCatalog = new ProviderCatalog();
const modelCatalog = {
  list: (profile, secrets, options) => profile.runtimeId === "opencode"
    ? listOpenCodeCatalog(profile, secrets, options)
    : profile.runtimeId === "codebuddy"
      ? listCodeBuddyCatalog(profile, secrets, options)
      : providerCatalog.list(profile, secrets, options),
  invalidate: (profileId) => providerCatalog.invalidate(profileId),
};
const providerVerifier = new ProviderVerifier({
  profileStore,
  credentialVault,
  capture: diagnosticCapture,
});
const runtimeProfileVerifier = new RuntimeProfileVerifier({
  profileStore,
  credentialVault,
  stateDir,
  adapterFactory: createVerificationRuntimeAdapter,
});
const modelSettingsService = new ModelSettingsService({
  profileStore,
  credentialVault,
  catalog: modelCatalog,
  verifier: providerVerifier,
  supervisor,
  diagnosticCapture,
  runtimeVerifier: (profileId) => verifyRuntimeProfile(profileId),
});
const dispatcher = new SupervisionDispatcher({ config, desktopStateStore: stateStore, planStore, logger });
const reportLogger = new ComponentLogger({ logDir, component: "reports" });
const backupService = new BackupService({ stateDir, logger });
const integrationLogger = new ComponentLogger({ logDir, component: "integrations" });
const zhijiantimeClient = new ZhijiantimeClient({ rootDir, logger: integrationLogger });
const zhijiantimeSync = new ZhijiantimeSyncService({
  stateDir,
  client: zhijiantimeClient,
  desktopStateStore: stateStore,
  planStore,
  notify: (text) => dispatcher.enqueueNotice(text),
  logger: integrationLogger,
  onStatus: () => publishSnapshot(),
});
const desktopExecutable = app.isPackaged ? process.execPath : path.join(rootDir, "dist", "win-unpacked", BRAND.executableName);
const windowsTaskService = new WindowsTaskService({
  rootDir,
  stateDir,
  executable: desktopExecutable,
  args: [],
  workingDirectory: path.dirname(desktopExecutable),
  logger,
});
let startupTaskError = null;
const reportScheduler = new ReportScheduler({
  stateDir,
  desktopStateStore: stateStore,
  onChange: () => publishSnapshot(),
  logger: reportLogger,
  onGenerated: async ({ kind }) => {
    if (kind !== "daily") return;
    await backupService.createBackup({ kind: "daily" });
    backupService.cleanupAutomaticBackups();
  },
});

let mainWindow = null;
let tray = null;
let quitting = false;
let shutdownStarted = false;
let codeBuddyStatus = { state: "not_checked", label: "尚未检查 WorkBuddy" };
// Whether the user explicitly hid the window to the tray. OS-level `activate`
// events must not override that decision (see window-visibility.js).
let windowHiddenByUser = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showMainWindow("launch"));
  app.whenReady().then(bootstrap).catch((error) => {
    logger.error("desktop.bootstrap_failed", { code: error.code || "BOOTSTRAP_FAILED" });
    app.exit(1);
  });
}

async function bootstrap() {
  registerIpc();
  createMainWindow();
  createTray();
  dispatcher.start();
  reportScheduler.start();
  zhijiantimeSync.start();
  supervisor.on("state", () => {
    if (["running", "quiet"].includes(supervisor.phase)) zhijiantimeSync.sync().catch(() => {});
    updateTrayMenu();
    publishSnapshot();
    const stable = ["running", "quiet", "stopped"].includes(supervisor.phase) ? supervisor.phase : "";
    if (stable) stateStore.markStable(stable);
  });
  let desiredState = stateStore.get().desiredState;
  if (!profileStore.getActive() && desiredState !== "stopped") {
    stateStore.setDesiredState("stopped");
    desiredState = "stopped";
  }
  supervisor.desiredState = desiredState;
  if (desiredState !== "stopped") {
    supervisor.start().catch(() => publishSnapshot());
  }
  logger.info("desktop.ready", { desiredState });
  scheduleArtifactSmokeExit();
  app.on("activate", () => showMainWindow("activate"));
}

function scheduleArtifactSmokeExit() {
  const delayMs = Number.parseInt(String(process.env.CYBERBOSS_ARTIFACT_SMOKE_EXIT_MS || ""), 10);
  if (!Number.isSafeInteger(delayMs) || delayMs < 250 || delayMs > 30_000) return;
  const timer = setTimeout(requestExit, delayMs);
  timer.unref?.();
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 840,
    minWidth: 900,
    minHeight: 640,
    show: false,
    backgroundColor: "#f6f6fb",
    title: `${BRAND.chinese} 控制中心`,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      windowHiddenByUser = nextHiddenByUser({ current: windowHiddenByUser, event: "hide-by-user" });
      logger.info("desktop.window_hidden_by_user", {});
      mainWindow.hide();
    }
  });
  // Deny navigation, webviews, popups and every permission request. The window
  // exists to render one local file; anything else is a defect or an attack.
  hardenWindow({
    window: mainWindow,
    session: mainWindow.webContents.session,
    onDenied: (kind, detail) => logger.warn("desktop.guard_denied", { kind, detail: String(detail || "").slice(0, 200) }),
  });
}

function createTray() {
  tray = new Tray(createTrayIcon());
  tray.setToolTip(`${BRAND.chinese} 控制中心`);
  tray.on("double-click", () => showMainWindow("tray-double-click"));
  updateTrayMenu();
}

function createTrayIcon() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect rx="9" width="32" height="32" fill="#315d52"/><path d="M8 11.5C8 9.6 9.6 8 11.5 8h9C22.4 8 24 9.6 24 11.5v9c0 1.9-1.6 3.5-3.5 3.5h-9A3.5 3.5 0 0 1 8 20.5z" fill="#f7d98b"/><circle cx="13" cy="15" r="1.6" fill="#315d52"/><circle cx="19" cy="15" r="1.6" fill="#315d52"/><path d="M12 19c2.7 1.7 5.3 1.7 8 0" fill="none" stroke="#315d52" stroke-width="1.5" stroke-linecap="round"/></svg>`;
  const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  let trayIcon = nativeImage.createFromDataURL(svgDataUrl).resize({ width: 20, height: 20 });
  if (trayIcon.isEmpty()) {
    // nativeImage documents PNG/JPEG support only, so an SVG data URL can come
    // back empty on some runtimes. Fall back to a hand-rasterized bitmap of the
    // exact same brand geometry (so the tray — the primary way a user finds this
    // app — is never blank) before giving up.
    const fromBitmap = nativeImage.createFromBitmap(rasterizeBrandIcon(32), { width: 32, height: 32 });
    const resized = fromBitmap.resize({ width: 20, height: 20 });
    if (resized.isEmpty()) {
      console.error("Aidy desktop: tray icon is empty — both the SVG brand-mark decode and the bitmap raster fallback failed; the tray icon will be blank. This is an environment limitation, not a code change.");
    } else {
      trayIcon = resized;
    }
  }
  return trayIcon;
}

function updateTrayMenu() {
  if (!tray) return;
  const state = stateStore.get().desiredState;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "打开控制中心", click: () => showMainWindow("tray-menu") },
    { type: "separator" },
    trayStateItem("运行", "running", state),
    trayStateItem("静默", "quiet", state),
    trayStateItem("停止", "stopped", state),
    { type: "separator" },
    { label: `退出 ${BRAND.chinese}`, click: requestExit },
  ]));
}

function trayStateItem(label, desiredState, currentState) {
  return {
    label,
    type: "radio",
    checked: desiredState === currentState,
    enabled: desiredState === "stopped" || Boolean(profileStore.getActive()),
    click: () => applyDesiredState(desiredState).catch(() => {}),
  };
}

function showMainWindow(source = "api") {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const allowed = shouldShowWindow({ hiddenByUser: windowHiddenByUser, source });
  // Log every reveal request so an unexplained popup is diagnosable instead of
  // being an invisible event-handler side effect.
  logger.info("desktop.window_show_request", { source, allowed, hiddenByUser: windowHiddenByUser });
  if (!allowed) return;
  windowHiddenByUser = nextHiddenByUser({ current: windowHiddenByUser, event: "show" });
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function registerIpc() {
  // Every channel below is wrapped by the same trust check. Registering them
  // through `handle` instead of `ipcMain.handle` means a future handler cannot
  // be added without one — the omission would be a missing call, not a missing
  // `if`.
  const handle = createTrustedHandle({
    ipcMain,
    getMainWindow: () => mainWindow,
    rendererUrl: RENDERER_URL,
  });
  registerModelSettingsIpc({
    ipcMain,
    service: modelSettingsService,
    getMainWindow: () => mainWindow,
    rendererUrl: RENDERER_URL,
    onMutation: () => { updateTrayMenu(); publishSnapshot(); },
  });
  handle("desktop:get-snapshot", () => buildSnapshot());
  handle("desktop:set-state", (_event, desiredState) => applyDesiredState(desiredState));
  handle("desktop:retry", async () => { await supervisor.retry(); return buildSnapshot(); });
  handle("desktop:check-codebuddy", async () => checkCodeBuddyEnvironment());
  handle("desktop:start-wechat-login", () => startWeixinLogin());
  handle("desktop:wechat-login-status", () => weixinLoginRunner.snapshot());
  handle("desktop:cancel-wechat-login", () => cancelWeixinLogin());
  handle("desktop:refresh-onboarding", () => buildSnapshot());
  handle("desktop:update-settings", (_event, patch) => updateSettings(patch));
  handle("desktop:create-checkpoint", (_event, payload = {}) => createCheckpointFromUi(payload));
  handle("desktop:run-checkin", () => runCheckinFromUi());
  handle("desktop:set-checkin-config", (_event, payload = {}) => setCheckinConfigFromUi(payload));
  handle("desktop:list-diary", (_event, options) => recordsService.listDiary(options));
  handle("desktop:add-diary", async (_event, text) => {
    if (typeof text !== "string" || !text.trim() || text.length > 4000) throw new Error("Invalid entry");
    const entry = await new DiaryService({ config }).append({ text: text.trim(), title: "随手记" });
    return { date: entry.date };
  });
  handle("desktop:list-reports", () => recordsService.listReports());
  handle("desktop:backfill", (_event, action) => {
    if (action === "pause") reportScheduler.pauseBackfill();
    if (action === "resume") reportScheduler.resumeBackfill();
    return buildSnapshot();
  });
  handle("desktop:retry-report", (_event, date) => reportScheduler.retry(date || formatDate(new Date())));
  handle("desktop:list-logs", (_event, options) => queryLogs({ logDir, ...sanitizeLogOptions(options) }));
  handle("desktop:sync-zhijiantime", async () => { await zhijiantimeSync.sync(); return buildSnapshot(); });
  handle("desktop:authorize-zhijiantime", async (_event, token) => {
    try {
      await zhijiantimeClient.reauthorize(String(token || ""));
      await zhijiantimeSync.sync();
      return { authorized: true, snapshot: buildSnapshot() };
    } catch (error) {
      return { authorized: false, error: error.message || "指尖时光授权失败。", snapshot: buildSnapshot() };
    }
  });
  handle("desktop:update-checkpoint", (_event, id, patch) => updateCheckpoint(id, patch));
  handle("desktop:list-persona-packs", () => personaPackStore.snapshot());
  handle("desktop:set-persona-pack", (_event, id) => {
    try {
      personaPackStore.setActiveId(id);
      return { ok: true, error: "", personaPack: personaPackStore.snapshot() };
    } catch (error) {
      return {
        ok: false,
        error: error?.message || "人格包切换失败。",
        personaPack: personaPackStore.snapshot(),
      };
    }
  });
  handle("desktop:open-record", (_event, targetPath) => openValidatedPath(targetPath));
  handle("desktop:record-preview", (_event, targetPath) => readRecordPreview(targetPath));
  handle("desktop:open-data-folder", () => shell.openPath(stateDir));
  handle("desktop:create-backup", (_event, kind) => createBackupFromUi(kind));
  handle("desktop:restore-backup", () => restoreBackupFromUi());
  handle("desktop:exit", () => requestExit());
}

async function applyDesiredState(desiredState) {
  if (!DESIRED_STATES.has(desiredState)) throw new Error("invalid desired state");
  if (desiredState !== "stopped" && !profileStore.getActive()) {
    throw Object.assign(new Error("请先新增、验证并激活模型配置。"), { code: "NO_ACTIVE_ENGINE" });
  }
  stateStore.setDesiredState(desiredState);
  updateTrayMenu();
  publishSnapshot();
  try {
    await supervisor.setDesiredState(desiredState);
  } catch {
    // The friendly error is included in the supervisor snapshot.
  }
  return buildSnapshot();
}

async function updateSettings(patch) {
  const allowed = {};
  for (const key of ["startWithWindows", "randomCheckinsEnabled", "reportEnabled", "reportTime", "contextDurations", "backfillPaused", "quietHours"]) {
    if (Object.prototype.hasOwnProperty.call(patch || {}, key)) allowed[key] = patch[key];
  }
  const previous = stateStore.get();
  stateStore.patch(allowed);
  if (Object.prototype.hasOwnProperty.call(allowed, "startWithWindows") && allowed.startWithWindows !== previous.startWithWindows) {
    try {
      await windowsTaskService.setEnabled(Boolean(allowed.startWithWindows));
      startupTaskError = null;
    } catch (error) {
      stateStore.patch({ startWithWindows: previous.startWithWindows });
      startupTaskError = {
        category: "permission",
        code: error.code || "WINDOWS_TASK_UPDATE_FAILED",
        capability: "随 Windows 启动",
        summary: "无法更新 Windows 自动启动任务。",
        repairAction: "打开诊断后重试",
        timestamp: new Date().toISOString(),
      };
    }
  }
  dispatcher.ensureRandomCheckpoint();
  publishSnapshot();
  return buildSnapshot();
}

function updateCheckpoint(id, patch) {
  const allowed = {};
  if (patch?.state === "skipped") allowed.state = "skipped";
  if (patch?.outcome === "cancelled_by_user") allowed.outcome = patch.outcome;
  if (patch?.dueAt && Number.isFinite(Date.parse(patch.dueAt))) allowed.dueAt = new Date(patch.dueAt).toISOString();
  const result = planStore.update(String(id || ""), allowed);
  publishSnapshot();
  return result;
}

function buildSnapshot() {
  const settings = stateStore.get();
  const range = checkinConfig.getRange(resolveDefaultCheckinRange());
  const supervisorRuntime = supervisor.snapshot();
  const runtime = !profileStore.getActive() && supervisorRuntime.phase === "stopped"
    ? { ...supervisorRuntime, phase: "configuration_required" }
    : supervisorRuntime;
  const engine = buildEngineSnapshot({ activeProfile: profileStore.getActive(), runtime });
  // Built before `wechat` on purpose: the WeChat card has to be able to see the
  // channel heartbeat, otherwise it claims "已连接" off the supervisor phase
  // alone while nothing is actually being delivered.
  const channelHealth = buildChannelHealth(runtime);
  const wechat = resolveWechatStatus(runtime, resolveWeixinAccountStatus({
    config,
    listAccounts: listWeixinAccounts,
    loadAccount: loadWeixinAccount,
  }), channelHealth);
  return {
    settings,
    personaPack: personaPackStore.snapshot(),
    runtime,
    engine,
    wechat,
    wechatLogin: weixinLoginRunner.snapshot(),
    channelHealth,
    onboarding: resolveOnboardingStatus({ engine, runtime, wechat, settings }),
    codeBuddy: codeBuddyStatus,
    supervision: {
      random: {
        enabled: settings.randomCheckinsEnabled,
        minMinutes: Math.round(range.minIntervalMs / 60_000),
        maxMinutes: Math.round(range.maxIntervalMs / 60_000),
        presetId: checkinConfig.getPresetId(),
        presetLabel: resolveCheckinPreset(checkinConfig.getPresetId())?.label || "自定义",
        presets: listCheckinPresets(),
        nextCheckinMinutes: resolveNextRandomCheckinMinutes(),
      },
      checkpoints: planStore.list({ includeRandom: false }).filter((item) => item.state === "pending").slice(0, 50),
      recent: planStore.list({ includeRandom: true }).filter((item) => item.state !== "pending").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 20),
      todayDispatched: countTodayDispatched(),
    },
    reports: {
      backfillPaused: settings.backfillPaused,
      runningDate: reportScheduler.currentDate,
      queue: reportScheduler.queueStore.list().slice(-20),
    },
    zhijiantime: zhijiantimeSync.snapshot(),
    startupTaskError,
    stateDir,
  };
}

// The staleness maths lives in ./channel-health-view so it can be unit-tested;
// this only supplies the bridge's heartbeat file and the queued-message count.
let channelSilenceSince = null;

function buildChannelHealth(runtime) {
  const health = channelHealthView.resolveChannelHealth({
    activity: wechatActivityStore.read(),
    runtimePhase: runtime?.phase,
    pendingMessages: countPendingWechatMessages(),
    silenceSinceMs: channelSilenceSince,
  });
  channelSilenceSince = health.silenceSinceMs;
  return health;
}

// Read-only on purpose: the bridge owns this queue and
// SystemMessageQueueStore.load() rewrites the file while coalescing. Two
// processes writing the same queue is exactly the hazard P2-3 was about.
function countPendingWechatMessages() {
  try {
    const parsed = JSON.parse(fs.readFileSync(config.systemMessageQueueFile, "utf8"));
    return Array.isArray(parsed?.messages) ? parsed.messages.length : 0;
  } catch {
    return 0;
  }
}

function resolveNextRandomCheckinMinutes() {
  const next = planStore.list({ state: "pending", includeRandom: true }).find((item) => item.source === "random");
  if (!next) return null;
  const remainingMs = Date.parse(next.dueAt) - Date.now();
  if (!Number.isFinite(remainingMs)) return null;
  return Math.max(0, Math.round(remainingMs / 60_000));
}

function countTodayDispatched() {
  const today = new Date();
  return planStore.list({ includeRandom: true }).filter((item) => {
    if (item.state !== "completed" || item.outcome !== "delivered" || !["manual", "random"].includes(item.source)) return false;
    const when = new Date(item.updatedAt);
    return when.getFullYear() === today.getFullYear()
      && when.getMonth() === today.getMonth()
      && when.getDate() === today.getDate();
  }).length;
}

function createCheckpointFromUi(payload = {}) {
  try {
    const dueMs = Date.parse(payload?.dueAt);
    if (!Number.isFinite(dueMs) || dueMs <= Date.now()) {
      return { ok: false, error: "请选择一个未来的时间。", snapshot: buildSnapshot() };
    }
    const safeText = typeof payload?.text === "string" ? payload.text.trim() : "";
    const title = (safeText.slice(0, 36) || "按约定时间跟进").slice(0, 36);
    const slug = (safeText.replace(/[\s\p{P}]/gu, "").toLowerCase().slice(0, 48)) || "follow-up";
    const canonicalTaskId = `conversation:${slug}`;
    planStore.supersedeCanonical(canonicalTaskId);
    const checkpoint = planStore.add({
      source: "conversation",
      title,
      canonicalTaskId,
      dueAt: new Date(dueMs).toISOString(),
      timezone: "Asia/Shanghai",
      exemptQuietHours: true,
      prompt: "结合最近和用户的对话，自然地问问这件事进展得怎么样了。如果有具体约定，确认是否按时完成；如果还没有新进展，简短提醒一次就好，不要反复追问。",
    });
    publishSnapshot();
    return { ok: true, checkpoint, snapshot: buildSnapshot() };
  } catch (error) {
    return { ok: false, error: error?.message || "安排提醒失败。", snapshot: buildSnapshot() };
  }
}

function runCheckinFromUi() {
  try {
    const result = dispatcher.runCheckinNow();
    publishSnapshot();
    return { ok: result.ok, error: result.error || "", snapshot: buildSnapshot() };
  } catch (error) {
    return { ok: false, error: error?.message || "立即查岗失败。", snapshot: buildSnapshot() };
  }
}

function setCheckinConfigFromUi(payload = {}) {
  try {
    if (typeof payload?.presetId === "string" && payload.presetId) {
      checkinConfig.setPreset(payload.presetId);
    } else if (Number.isFinite(payload?.minMinutes) && Number.isFinite(payload?.maxMinutes)) {
      checkinConfig.setRange({
        minIntervalMs: payload.minMinutes * 60_000,
        maxIntervalMs: payload.maxMinutes * 60_000,
      });
    } else {
      return { ok: false, error: "请提供 presetId 或 minMinutes / maxMinutes。", snapshot: buildSnapshot() };
    }
    dispatcher.ensureRandomCheckpoint();
    publishSnapshot();
    return { ok: true, snapshot: buildSnapshot() };
  } catch (error) {
    return { ok: false, error: error?.message || "更新查岗频率失败。", snapshot: buildSnapshot() };
  }
}

async function checkCodeBuddyEnvironment() {
  codeBuddyStatus = { state: "checking", label: "正在检查 WorkBuddy…" };
  publishSnapshot();
  try {
    const distribution = await locateCodeBuddyDistribution();
    // distribution.version is the bundled CLI version (e.g. 2.137.1) — showing
    // it as the WorkBuddy app version misled users into thinking their app was
    // outdated. The app version comes from install-manifest.json (e.g. 5.5.6);
    // standalone CLI installs have no manifest and fall back to the CLI number,
    // labeled as such.
    const cliVersion = distribution.version || "";
    const appVersion = distribution.appVersion || "";
    codeBuddyStatus = {
      state: "installed",
      label: "已检测到 WorkBuddy",
      detail: appVersion
        ? `WorkBuddy ${appVersion}（内置 CLI ${cliVersion || "未知"}）。登录状态和模型可用性会在连接测试中确认。`
        : cliVersion
          ? `CLI 版本 ${cliVersion}。登录状态和模型可用性会在连接测试中确认。`
          : "已检测到可用安装。登录状态和模型可用性会在连接测试中确认。",
    };
  } catch (error) {
    codeBuddyStatus = {
      state: "missing",
      code: error.code || "CODEBUDDY_BINARY_NOT_FOUND",
      label: "未检测到 WorkBuddy",
      detail: "请先安装并登录 WorkBuddy，然后重新检查。",
    };
  }
  publishSnapshot();
  return codeBuddyStatus;
}

function startWeixinLogin() {
  const result = weixinLoginRunner.start();
  return { ...result, wechatLogin: weixinLoginRunner.snapshot() };
}

function cancelWeixinLogin() {
  const result = weixinLoginRunner.cancel();
  return { ...result, wechatLogin: weixinLoginRunner.snapshot() };
}

async function listOpenCodeCatalog(profile, secrets, options = {}) {
  const adapter = createOpenCodeRuntimeAdapter({
    config: { stateDir, workspaceRoot: rootDir },
    profile,
    secrets,
  });
  try {
    return await adapter.listCatalog({ reason: options.reason || "display" });
  } finally {
    await adapter.close();
  }
}

async function listCodeBuddyCatalog(profile, secrets) {
  const adapter = createCodeBuddyRuntimeAdapter({
    config: { stateDir, workspaceRoot: rootDir, discoveryOnly: true },
    profile: { ...profile, modelId: profile.modelId || "auto", capabilities: {} },
    secrets,
  });
  try {
    return await adapter.listModels();
  } finally {
    await adapter.close();
  }
}

async function verifyRuntimeProfile(profileId) {
  const profile = profileStore.get(profileId);
  if (profile?.runtimeId !== "codebuddy") return runtimeProfileVerifier.verify(profileId);
  const secretGeneration = credentialVault.getGeneration(profileId);
  const secrets = await credentialVault.read(profileId) || {};
  const startingFingerprint = computeVerificationFingerprint({ ...profile, secretGeneration });
  const verificationRoot = fs.mkdtempSync(path.join(stateDir, "codebuddy-verification-"));
  try {
    const result = await verifyCodeBuddyEchoTool({
      config: {
        stateDir,
        workspaceRoot: verificationRoot,
        verificationServerPath: path.join(__dirname, "runtime-verification-mcp-server.js"),
      },
      profile: { ...profile, secretGeneration },
      secrets,
    });
    if (!result?.ok) return result;
    if (credentialVault.getGeneration(profileId) !== secretGeneration) {
      return { ok: false, error: { code: "CREDENTIAL_CHANGED", message: "Credentials changed during verification." } };
    }
    const current = profileStore.get(profileId);
    if (!current || computeVerificationFingerprint({ ...current, secretGeneration }) !== startingFingerprint) {
      return { ok: false, error: { code: "PROFILE_CHANGED", message: "Profile changed during verification." } };
    }
    const capabilities = {
      authentication: true,
      modelAccess: true,
      streaming: true,
      tools: result.toolVerified === true,
      toolContinuation: result.toolVerified === true,
      cancellation: false,
      imageInput: false,
      accountIdentityFingerprint: result.identityFingerprint,
    };
    const verifiedAt = new Date().toISOString();
    profileStore.markVerified(profileId, {
      fingerprint: startingFingerprint,
      secretGeneration,
      capabilities,
      verifiedAt,
    });
    return { ok: true, capabilities, verifiedAt };
  } catch (error) {
    return { ok: false, error: { code: error.code || "MODEL_SERVICE_UNAVAILABLE", message: error.message || "WorkBuddy verification failed." } };
  } finally {
    try { fs.rmSync(verificationRoot, { recursive: true, force: true }); } catch {}
  }
}

function createVerificationRuntimeAdapter({ profile, secrets, workspaceRoot, verification }) {
  const sessionsFile = path.join(workspaceRoot, "verification-sessions.json");
  if (profile.runtimeId === "opencode") {
    return createOpenCodeRuntimeAdapter({
      config: {
        ...config,
        stateDir: path.join(workspaceRoot, "opencode-state"),
        workspaceRoot,
        verificationMode: true,
        endpoint: profile.baseUrl || config.opencodeEndpoint,
      },
      profile,
      secrets,
    });
  }
  if (profile.runtimeId === "codex") {
    return createCodexRuntimeAdapter({
      ...config,
      stateDir: workspaceRoot,
      sessionsFile,
      codexEndpoint: profile.baseUrl || config.codexEndpoint,
      codexModel: profile.modelId,
      codexModelProvider: profile.options?.modelProvider || "",
      codexVerificationMode: true,
      codexVerificationMcpServer: verification.mcpServer,
    });
  }
  if (profile.runtimeId === "claudecode") {
    const mcpConfigPath = writeClaudeVerificationConfig(workspaceRoot, verification.mcpServer);
    return createClaudeCodeRuntimeAdapter({
      ...config,
      stateDir: workspaceRoot,
      sessionsFile,
      claudeModel: profile.modelId,
      claudeVerificationMode: true,
      claudeVerificationMcpConfigPath: mcpConfigPath,
    });
  }
  throw Object.assign(new Error("Unsupported runtime verification profile."), { code: "UNSUPPORTED_RUNTIME" });
}

function writeClaudeVerificationConfig(workspaceRoot, mcpServer) {
  if (!mcpServer?.command || !Array.isArray(mcpServer.args)) {
    throw Object.assign(new Error("The verification MCP server is invalid."), { code: "RUNTIME_INCOMPATIBLE" });
  }
  const configPath = path.join(workspaceRoot, "claude-verification-mcp.json");
  const document = {
    mcpServers: {
      cyberboss_verifier: {
        command: mcpServer.command,
        args: [...mcpServer.args],
        ...(mcpServer.env && Object.keys(mcpServer.env).length ? { env: { ...mcpServer.env } } : {}),
      },
    },
  };
  fs.writeFileSync(configPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  const reopened = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (reopened?.mcpServers?.cyberboss_verifier?.command !== mcpServer.command) {
    throw Object.assign(new Error("The isolated Claude verification config could not be reopened."), { code: "RUNTIME_CONFIG_WRITE_FAILED" });
  }
  return configPath;
}

function publishSnapshot() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("desktop:snapshot", buildSnapshot());
}

function sanitizeLogOptions(options) {
  const value = options && typeof options === "object" ? options : {};
  return {
    component: typeof value.component === "string" ? value.component : "",
    level: typeof value.level === "string" ? value.level : "",
    text: typeof value.text === "string" ? value.text.slice(0, 100) : "",
    limit: Math.min(500, Math.max(1, Number.parseInt(value.limit, 10) || 200)),
  };
}

function openValidatedPath(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  const relative = path.relative(stateDir, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`record path is outside ${BRAND.chinese} data`);
  if (!fs.existsSync(resolved)) throw new Error("record no longer exists");
  return shell.openPath(resolved);
}

function readRecordPreview(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  const relative = path.relative(stateDir, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || !fs.existsSync(resolved)) return "";
  const extension = path.extname(resolved).toLowerCase();
  const mime = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" })[extension];
  if (!mime || fs.statSync(resolved).size > 20 * 1024 * 1024) return "";
  return `data:${mime};base64,${fs.readFileSync(resolved).toString("base64")}`;
}

async function createBackupFromUi(kind) {
  const selectedKind = ["manual", "diary-export", "reports-export"].includes(kind) ? kind : "manual";
  const classes = selectedKind === "diary-export" ? ["diary"] : selectedKind === "reports-export" ? ["reports"] : ["settings", "diary", "reports"];
  const defaultName = `${selectedKind}-${new Date().toISOString().slice(0, 10)}.zip`;
  const result = await dialog.showSaveDialog(mainWindow, {
    title: selectedKind === "manual" ? `创建 ${BRAND.chinese} 备份` : `导出 ${BRAND.chinese} 数据`,
    defaultPath: path.join(stateDir, "backups", defaultName),
    filters: [{ name: `${BRAND.chinese} 备份`, extensions: ["zip"] }],
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  const created = await backupService.createBackup({ targetPath: result.filePath, classes, kind: selectedKind });
  return { canceled: false, filePath: created.filePath };
}

async function restoreBackupFromUi() {
  if (stateStore.get().desiredState !== "stopped" || supervisor.phase !== "stopped") {
    return { restored: false, error: `请先把 ${BRAND.chinese} 切换为“停止”，再恢复备份。` };
  }
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: `选择 ${BRAND.chinese} 备份`,
    properties: ["openFile"],
    filters: [{ name: `${BRAND.chinese} 备份`, extensions: ["zip"] }],
  });
  if (picked.canceled || !picked.filePaths[0]) return { canceled: true, restored: false };
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: "warning",
    buttons: ["取消", "恢复备份"],
    defaultId: 0,
    cancelId: 0,
    title: "确认恢复？",
    message: "日记、报表、监管计划和桌面设置可能会被备份中的版本替换。",
    detail: "恢复前会自动创建一份当前数据备份。微信和 Codex 登录信息不会改变。",
  });
  if (confirmation.response !== 1) return { canceled: true, restored: false };
  try {
    const restored = await backupService.restore({ archivePath: picked.filePaths[0] });
    stateStore.setDesiredState("stopped");
    publishSnapshot();
    return restored;
  } catch (error) {
    return { restored: false, error: error.message || "恢复失败。" };
  }
}

function requestExit() {
  if (shutdownStarted) return;
  shutdownStarted = true;
  quitting = true;
  dispatcher.stop();
  reportScheduler.stop();
  Promise.all([supervisor.stop(), zhijiantimeSync.stop()]).finally(() => app.exit(0));
}

function loadEnvironment(projectRoot) {
  const candidates = [path.join(projectRoot, ".env"), path.join(os.homedir(), ".cyberboss", ".env")];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      dotenv.config({ path: filePath });
      return;
    }
  }
}

module.exports = { buildSnapshot, openValidatedPath };
