/**
 * Tests for CodeBuddy credential evidence collection (audit item 1.1, follow-up).
 *
 * The managed CLI already decides whether it can reach the account, and writes
 * the decision into its own log:
 *
 *     route / policy / receiverOutcome / wholeFileProtectionReady / hasAccessToken
 *
 * Aidy kept none of them. Every time the engine died, the answer was sitting in
 * ~/.codebuddy/logs and the support path was "go read them by hand". These tests
 * pin the parser to the *verbatim* line shapes from the 2026-09-24 incident log,
 * so a future CLI format change surfaces here instead of in an outage.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  VERDICT_ABSENT,
  VERDICT_LOCKED,
  VERDICT_REJECTED,
  VERDICT_UNKNOWN,
  parseCredentialEvidence,
  readCredentialEvidence,
  summarizeCredentialEvidence,
} = require("../src/adapters/runtime/codebuddy/credential-diagnostics");
const { redact } = require("../src/core/component-logger");

// Verbatim from ~/.codebuddy/logs/2026-09-24/resources__6bcf7f99*.log.
const INCIDENT_LINES = [
  '[2026/9/24 22:36:59.527] [Info] [pid=16884] [CliDispatcher]  [CredentialBootstrap] CBC receiver {"eventAtMs":1790260617777,"elapsedMs":0,"route":"standalone","policy":"unset","readyConfig":"disabled","cbcPid":16884,"parentPid":29808,"receiverOutcome":"not-applicable","runtimeStatus":"disabled","wholeFileProtectionReady":false}',
  '[2026/9/24 22:36:59.527] [Warning] [pid=16884] [FileAuthenticationStorage]  [AtRestEncryption] unavailable adapter=credential-fields resource=auth/workbuddy-desktop.info operation=read category=missing-key role=cbc; continuing',
  '[2026/9/24 22:36:59.600] [Info] [pid=16884] [AuthenticationManager]  [FirstScreen] [AuthDoInitProbe] stage=afterRestore totalMs=448 sinceLastMs=9 hasSession=true hasAccessToken=false',
  '[2026/9/24 22:36:59.601] [Info] [pid=16884] [AuthenticationManager]  [FirstScreen] [AuthDoInitProbe] stage=fastPathBeforeEmit totalMs=448 sinceLastMs=0 uid=aa16772f-5b7d-4ffb-9207-da0194a15afe hasAccessToken=false',
  "[2026/9/24 22:37:00.404] [Error] [pid=16884] [ExternalLinkAuthenticationProvider]  fetch auth accounts error: Error: Request failed with status code 401",
  "[2026/9/24 22:37:00.404] [Error] [pid=16884] [ExternalLinkAuthenticationProvider]  SignError: Failed to refresh session: account list is empty",
];

// The same process an hour earlier, when it still worked.
const HEALTHY_LINES = [
  '[2026/9/24 10:32:38.424] [Info] [pid=15052] [CliDispatcher]  [CredentialBootstrap] CBC receiver {"eventAtMs":1790217158424,"elapsedMs":0,"route":"sidecar-socket","policy":"fields","readyConfig":"enabled","cbcPid":15052,"parentPid":7312,"receiverOutcome":"received","runtimeStatus":"enabled","wholeFileProtectionReady":true}',
  '[2026/9/24 10:32:38.424] [Info] [pid=15052] [AuthenticationManager]  [FirstScreen] [AuthDoInitProbe] stage=afterRestore totalMs=448 sinceLastMs=9 hasSession=true hasAccessToken=true',
];

const INCIDENT_UID = "aa16772f-5b7d-4ffb-9207-da0194a15afe";

function tempLogRoot(files = {}, { dayOffset = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-credential-evidence-"));
  const day = new Date(Date.now() - dayOffset * 24 * 60 * 60_000);
  const dir = path.join(root, `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), body, "utf8");
  }
  return { root, dir };
}

// ---------------------------------------------------------------------------
// The parser — pinned to real line shapes
// ---------------------------------------------------------------------------

test("the 2026-09-24 incident log is classified as a structural credential lockout", () => {
  const evidence = parseCredentialEvidence(INCIDENT_LINES.join("\n"));
  assert.equal(evidence.hasAccessToken, false, "the decisive field must be read");
  assert.equal(evidence.hasSession, true, "a session existed even though the token was unreadable");
  assert.equal(evidence.bootstrap.route, "standalone");
  assert.equal(evidence.bootstrap.policy, "unset");
  assert.equal(evidence.bootstrap.receiverOutcome, "not-applicable");
  assert.equal(evidence.bootstrap.wholeFileProtectionReady, false);
  assert.equal(evidence.encryption.category, "missing-key");
  assert.equal(evidence.upstream.accountListEmpty, true);
  assert.equal(evidence.identityObserved, true, "a uid was printed — which is why 'identity changed' was the wrong story");

  const summary = summarizeCredentialEvidence(evidence);
  assert.equal(summary.verdict, VERDICT_LOCKED);
  assert.equal(summary.blocked, true);
});

test("the healthy sidecar route is never reported as blocked", () => {
  const summary = summarizeCredentialEvidence(parseCredentialEvidence(HEALTHY_LINES.join("\n")));
  assert.equal(summary.route, "sidecar-socket");
  assert.equal(summary.policy, "fields");
  assert.equal(summary.receiverOutcome, "received");
  assert.equal(summary.wholeFileProtectionReady, true);
  assert.equal(summary.authPresent, true);
  assert.equal(summary.verdict, VERDICT_UNKNOWN, "a working gateway explains nothing and must accuse nothing");
  assert.equal(summary.blocked, false);
});

test("a missing token without the structural markers is a plain sign-out", () => {
  const summary = summarizeCredentialEvidence(parseCredentialEvidence(
    "[Info] [AuthDoInitProbe] stage=afterRestore hasSession=true hasAccessToken=false",
  ));
  assert.equal(summary.verdict, VERDICT_ABSENT, "no standalone route, no encryption failure — just no credential");
  assert.equal(summary.wholeFileProtectionReady, null, "an absent field must stay unknown, not become false");
});

test("an empty account list is reported as a rejected sign-in", () => {
  const summary = summarizeCredentialEvidence(parseCredentialEvidence(
    "[Error] SignError: Failed to refresh session: account list is empty",
  ));
  assert.equal(summary.verdict, VERDICT_REJECTED);
  assert.equal(summary.upstream, "account_list_empty");
  assert.equal(summary.authPresent, null, "no token state was observed, so none may be invented");
});

test("no recognised lines yields an unknown verdict instead of a guess", () => {
  for (const text of ["", "unrelated chatter\n", null, undefined, 42]) {
    const summary = summarizeCredentialEvidence(parseCredentialEvidence(text));
    assert.equal(summary.verdict, VERDICT_UNKNOWN);
    assert.equal(summary.blocked, false);
    assert.match(summary.summary, /no recognised credential lines/);
  }
});

test("the account uid is never copied into the evidence", () => {
  const evidence = parseCredentialEvidence(INCIDENT_LINES.join("\n"));
  const serialized = JSON.stringify(summarizeCredentialEvidence(evidence));
  assert.equal(serialized.includes(INCIDENT_UID), false, "the uid is identity material and must not travel");
  assert.equal(serialized.includes("aa16772f"), false, "not even a prefix");
  assert.equal(evidence.identityObserved, true, "only the fact that an identity existed is kept");
});

test("a later line supersedes an earlier one within the same log", () => {
  // A process that starts with a token and loses it must report the loss: the
  // whole point is to catch the transition, not the recollection of a good hour.
  const text = `${HEALTHY_LINES.join("\n")}\n${INCIDENT_LINES.join("\n")}`;
  const summary = summarizeCredentialEvidence(parseCredentialEvidence(text));
  assert.equal(summary.authPresent, false);
  assert.equal(summary.verdict, VERDICT_LOCKED);
  assert.equal(summary.markers >= 5, true, "every marker class must be counted");
});

// ---------------------------------------------------------------------------
// The reader — bounded, ordered, and silent on failure
// ---------------------------------------------------------------------------

test("the freshest file in today's log directory is read", () => {
  const { root } = tempLogRoot({ "resources__deadbeef.log": INCIDENT_LINES.join("\n") });
  const evidence = readCredentialEvidence({ logRoot: root, workspaceRoot: "D:\\CyberBoss" });
  assert.equal(evidence.filesRead, 1);
  assert.equal(evidence.hasAccessToken, false, "evidence must survive the trip through the file reader");
  assert.equal(evidence.bootstrap.route, "standalone");
});

test("the workspace-matching file wins over a newer unrelated one", () => {
  // Recovery depends on reading the log of the CLI Aidy actually spawned. When a
  // second workspace happens to be active, its newer log must not answer for it.
  const { root, dir } = tempLogRoot({
    "CyberBoss__11111111.log": INCIDENT_LINES.join("\n"),
    "other-project__22222222.log": HEALTHY_LINES.join("\n"),
  });
  // Make the unrelated file strictly newer so only the name can decide.
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(dir, "other-project__22222222.log"), later, later);

  const evidence = readCredentialEvidence({ logRoot: root, workspaceRoot: "D:\\CyberBoss" });
  assert.equal(evidence.hasAccessToken, false, "the workspace file is the one that describes this runtime");
  assert.equal(evidence.bootstrap.route, "standalone");
});

test("a log directory from yesterday is still found just after midnight", () => {
  const { root } = tempLogRoot({ "resources__deadbeef.log": INCIDENT_LINES.join("\n") }, { dayOffset: 1 });
  const now = new Date();
  now.setHours(0, 5, 0, 0); // 00:05 today — the failure happened before the rollover
  const evidence = readCredentialEvidence({ logRoot: root, workspaceRoot: "D:\\CyberBoss", now: now.getTime() });
  assert.equal(evidence.hasAccessToken, false, "a midnight rollover must not erase the evidence");
});

test("only the tail of a large log is read, which is where the failure is", () => {
  const filler = Array.from({ length: 4000 }, (_, index) => `[2026/9/24 10:00:00.000] [Info] [pid=1] padding line ${index} ${"x".repeat(120)}`);
  const { root } = tempLogRoot({ "resources__deadbeef.log": [...filler, ...INCIDENT_LINES].join("\n") });
  const size = fs.statSync(path.join(root, fs.readdirSync(root)[0], "resources__deadbeef.log")).size;
  assert.equal(size > 512 * 1024, true, "fixture must actually exceed the read budget");

  const evidence = readCredentialEvidence({ logRoot: root, workspaceRoot: "D:\\CyberBoss" });
  assert.equal(evidence.hasAccessToken, false, "the failure is at the end, so a bounded tail read must find it");
});

test("a missing or unreadable log root is never fatal", () => {
  for (const logRoot of ["", path.join(os.tmpdir(), "cyberboss-does-not-exist-" + process.pid)]) {
    const evidence = readCredentialEvidence({ logRoot, workspaceRoot: "D:\\CyberBoss" });
    assert.equal(evidence.filesRead, 0);
    assert.equal(evidence.markers, 0);
    assert.equal(summarizeCredentialEvidence(evidence).verdict, VERDICT_UNKNOWN);
  }
});

test("a filesystem that throws everywhere still produces empty evidence", () => {
  const hostileFs = {
    readdirSync() { throw new Error("EPERM"); },
    statSync() { throw new Error("EPERM"); },
    openSync() { throw new Error("EPERM"); },
    readSync() { throw new Error("EPERM"); },
    closeSync() { throw new Error("EPERM"); },
  };
  const evidence = readCredentialEvidence({ logRoot: "C:\\anywhere", fsImpl: hostileFs });
  assert.equal(evidence.filesRead, 0);
  assert.equal(summarizeCredentialEvidence(evidence).blocked, false);
});

test("non-log files are never opened", () => {
  const { root } = tempLogRoot({
    "resources__deadbeef.log": INCIDENT_LINES.join("\n"),
    "notes.txt": INCIDENT_LINES.join("\n"),
    "resources__deadbeef.log.gz": INCIDENT_LINES.join("\n"),
  });
  const evidence = readCredentialEvidence({ logRoot: root, workspaceRoot: "D:\\CyberBoss" });
  assert.equal(evidence.filesConsidered, 1, "only *.log is considered");
});

test("evidence written by a different managed CLI process can be filtered out", () => {
  const { root } = tempLogRoot({ "resources__deadbeef.log": INCIDENT_LINES.join("\n") });
  const foreign = readCredentialEvidence({ logRoot: root, workspaceRoot: "D:\\CyberBoss", pids: [999999] });
  assert.equal(foreign.hasAccessToken, null, "another process's credential state says nothing about this one");
  const own = readCredentialEvidence({ logRoot: root, workspaceRoot: "D:\\CyberBoss", pids: [16884] });
  assert.equal(own.hasAccessToken, false, "the matching cbcPid must still be read");
});

// ---------------------------------------------------------------------------
// The invariant that makes the log record useful at all
// ---------------------------------------------------------------------------

test("the log redactor leaves every diagnostic field intact", () => {
  // ComponentLogger redacts any key matching /token|secret|password|credential/
  // — which is exactly why `hasAccessToken` is emitted as text rather than as a
  // boolean key. If this test fails, the one decisive field is logged as
  // "[REDACTED]" and the whole feature silently stops working.
  const summary = summarizeCredentialEvidence(parseCredentialEvidence(INCIDENT_LINES.join("\n")));
  const record = {
    phase: "identity_verify",
    verdict: summary.verdict,
    route: summary.route,
    policy: summary.policy,
    receiverOutcome: summary.receiverOutcome,
    wholeFileProtectionReady: summary.wholeFileProtectionReady,
    authPresent: summary.authPresent,
    hasSession: summary.hasSession,
    identityObserved: summary.identityObserved,
    encryptionCategory: summary.encryptionCategory,
    upstream: summary.upstream,
    summary: summary.summary,
  };

  assert.deepEqual(redact(record), record, "no key may be collateral damage of the redactor");

  const rendered = JSON.stringify(redact(record));
  assert.equal(rendered.includes("[REDACTED]"), false);
  assert.equal(rendered.includes("hasAccessToken=false"), true, "the original field name must stay greppable");
  assert.equal(rendered.includes('"route":"standalone"'), true);
  assert.equal(rendered.includes('"wholeFileProtectionReady":false'), true);
});

test("evidence never splices fields from two different processes", () => {
  // Found on this machine's real logs: a newest-first merge of `route` from one
  // process onto `hasAccessToken` from another produced a combination that never
  // existed — `route=standalone` plus a present token, read back as "sign-in
  // rejected" for a gateway that was fine. One file, one process, one answer.
  const { root, dir } = tempLogRoot({
    "CyberBoss__11111111.log": HEALTHY_LINES.join("\n"), // token present
    "CyberBoss__22222222.log": INCIDENT_LINES.join("\n"), // token absent
  });
  const older = new Date(Date.now() - 120_000);
  fs.utimesSync(path.join(dir, "CyberBoss__11111111.log"), older, older);

  const evidence = readCredentialEvidence({ logRoot: root, workspaceRoot: "D://CyberBoss" });
  const summary = summarizeCredentialEvidence(evidence);
  // The newest file wins outright — it is not merged with the older one.
  assert.equal(summary.verdict, VERDICT_LOCKED);
  assert.equal(summary.authPresent, false);
  assert.equal(summary.hasSession, true);
  assert.equal(evidence.bootstrap.receiverOutcome, "not-applicable");

  // And the other way round: when the newest file is the healthy one, the older
  // incident must not bleed in.
  const flipped = tempLogRoot({
    "CyberBoss__11111111.log": HEALTHY_LINES.join("\n"),
    "CyberBoss__22222222.log": INCIDENT_LINES.join("\n"),
  });
  const newer = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(flipped.dir, "CyberBoss__11111111.log"), newer, newer);
  const healthy = summarizeCredentialEvidence(readCredentialEvidence({ logRoot: flipped.root, workspaceRoot: "D://CyberBoss" }));
  assert.equal(healthy.authPresent, true);
  assert.equal(healthy.verdict, VERDICT_UNKNOWN, "the last good process state is not a failure");
  assert.equal(healthy.blocked, false);
});

test("a 401 seen while a token was present is not reported as the current cause", () => {
  const text = [
    "... [ExternalLinkAuthenticationProvider]  fetch auth accounts error: Request failed with status code 401",
    "... [AuthDoInitProbe] stage=afterRestore hasSession=true hasAccessToken=true",
  ].join("\n");
  const summary = summarizeCredentialEvidence(parseCredentialEvidence(text));
  assert.equal(summary.authPresent, true);
  assert.equal(summary.verdict, VERDICT_UNKNOWN, "a recovered 401 must not be presented as a rejection");
  assert.equal(summary.blocked, false);
  assert.equal(summary.upstream, "unauthorized_401", "it is still kept as context");
});
