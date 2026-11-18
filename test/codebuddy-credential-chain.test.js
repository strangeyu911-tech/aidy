/**
 * Tests for the CodeBuddy credential chain (audit item 1.1).
 *
 * `verifyLiveIdentity` used to treat two completely different situations as one:
 *
 *     if (!fingerprint || (expectedIdentity && fingerprint !== expectedIdentity))
 *
 * The second half is real evidence — a different account is signed in. The first
 * half is *no evidence at all*: the gateway could not read an identity, usually
 * because it cannot decrypt the credential file. Both branches ran
 * `markRuntimeProfilesUnverified`, which wipes every profile for the runtime and
 * clears `activeProfileId`. That is how a WorkBuddy credential-encryption change
 * became "Aidy lost its engine": the uid never changed, but nothing could recover
 * without a re-verify that needed the very credential that was unreadable.
 *
 * The rule these tests pin down: **only a readable, different identity may
 * invalidate a profile.** Absence of evidence is not evidence of a changed
 * account.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createCodeBuddyRuntimeAdapter } = require("../src/adapters/runtime/codebuddy");
const { ProviderProfileStore } = require("../src/core/provider-profile-store");

const IDENTITY = "a".repeat(64);
const OTHER_IDENTITY = "b".repeat(64);

function tempRoot(prefix = "cyberboss-credential-chain-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Records calls to the destructive API so a test can assert it never ran. */
function spyProfileStore() {
  const calls = [];
  return {
    calls,
    async markRuntimeProfilesUnverified(runtimeId, reason) {
      calls.push({ runtimeId, reason });
      return [];
    },
  };
}

function buildAdapter({ root, profile, profileStore, fingerprint, logger = null, readCredentialEvidenceImpl = undefined }) {
  const client = {
    async connect() {},
    async initialize() { return { protocolVersion: 1 }; },
    async getIdentityFingerprint() {
      return typeof fingerprint === "function" ? fingerprint() : fingerprint;
    },
    async newSession() { return { sessionId: "session-1", modelId: "auto" }; },
    async prompt() { return { text: "reply", stopReason: "end_turn" }; },
    async disconnect() {},
  };

  return createCodeBuddyRuntimeAdapter({
    config: {
      stateDir: root,
      workspaceRoot: "D:\\CyberBoss",
      sessionsFile: path.join(root, "sessions.json"),
      runtimeInstanceId: "runtime-1",
      ...(logger ? { logger } : {}),
    },
    profile,
    secrets: { servicePassword: "gateway-secret" },
    profileStore,
    locateDistribution: async () => ({ source: "test", version: "2.147.0", command: "codebuddy.exe", argsPrefix: [] }),
    processHostFactory: () => ({
      async start() { return { endpoint: "http://127.0.0.1:45000", health: { ok: true } }; },
      async stop() {},
    }),
    clientFactory: () => client,
    ...(readCredentialEvidenceImpl ? { readCredentialEvidenceImpl } : {}),
  });
}

/** Captures component-logger calls so a test can assert what reached the log. */
function spyLogger() {
  const records = [];
  return {
    records,
    info(event, data) { records.push({ event, data }); },
    warn(event, data) { records.push({ event, data }); },
    error(event, data) { records.push({ event, data }); },
    debug(event, data) { records.push({ event, data }); },
  };
}

function draftProfile(overrides = {}) {
  return {
    id: "profile-1",
    runtimeId: "codebuddy",
    modelId: "hy3",
    secretGeneration: 1,
    options: {},
    capabilities: { accountIdentityFingerprint: IDENTITY },
    ...overrides,
  };
}

/** A real store with one verified, activated CodeBuddy profile. */
function seededStore(root) {
  const store = new ProviderProfileStore({ stateDir: root });
  store.upsertDraft({ id: "profile-1", name: "我的 WorkBuddy", runtimeId: "codebuddy", modelId: "hy3", options: {} });
  store.markVerified("profile-1", { capabilities: { accountIdentityFingerprint: IDENTITY } });
  store.activate("profile-1");
  return store;
}

// ---------------------------------------------------------------------------
// The decision itself
// ---------------------------------------------------------------------------

test("an unreadable identity is reported as unavailable, not as a changed account", async () => {
  const root = tempRoot();
  const store = spyProfileStore();
  const adapter = buildAdapter({ root, profile: draftProfile(), profileStore: store, fingerprint: "" });

  await assert.rejects(() => adapter.initialize(), (error) => {
    assert.equal(error.code, "CREDENTIAL_UNAVAILABLE", "a read failure is its own state, not a login change");
    return true;
  });

  assert.equal(store.calls.length, 0, "no profile may be invalidated when no identity could be read");
  await adapter.close?.();
});

test("a different live identity invalidates the profile, exactly once", async () => {
  const root = tempRoot();
  const store = spyProfileStore();
  const adapter = buildAdapter({ root, profile: draftProfile(), profileStore: store, fingerprint: OTHER_IDENTITY });

  await assert.rejects(() => adapter.initialize(), (error) => {
    assert.equal(error.code, "CODEBUDDY_LOGIN_REQUIRED");
    return true;
  });

  assert.equal(store.calls.length, 1, "a different account is the one case that must invalidate");
  assert.deepEqual(store.calls[0], { runtimeId: "codebuddy", reason: "account_identity_changed" });
  await adapter.close?.();
});

test("a matching identity passes without touching the profile", async () => {
  const root = tempRoot();
  const store = spyProfileStore();
  const adapter = buildAdapter({ root, profile: draftProfile(), profileStore: store, fingerprint: IDENTITY });

  const ready = await adapter.initialize();
  assert.ok(ready);
  assert.equal(store.calls.length, 0);
  await adapter.close?.();
});

test("a malformed fingerprint is treated as unreadable, never as a mismatch", async () => {
  // `normalizeIdentity` only accepts 64 hex characters. Anything else means we
  // did not get an identity — an uppercase uid, a nickname, a truncated value.
  // None of those are evidence that a different account is signed in.
  for (const value of ["", "not-an-identity", IDENTITY.toUpperCase().slice(0, 32), "   "]) {
    const root = tempRoot();
    const store = spyProfileStore();
    const adapter = buildAdapter({ root, profile: draftProfile(), profileStore: store, fingerprint: value });

    await assert.rejects(() => adapter.initialize(), (error) => {
      assert.equal(error.code, "CREDENTIAL_UNAVAILABLE", `${JSON.stringify(value)} must be treated as unreadable`);
      return true;
    });
    assert.equal(store.calls.length, 0, `${JSON.stringify(value)} must not invalidate anything`);
    await adapter.close?.();
  }
});

test("a probe that throws is not mistaken for a mismatch either", async () => {
  const root = tempRoot();
  const store = spyProfileStore();
  const adapter = buildAdapter({
    root,
    profile: draftProfile(),
    profileStore: store,
    fingerprint: () => { throw Object.assign(new Error("gateway exited"), { code: "CODEBUDDY_START_TIMEOUT" }); },
  });

  await assert.rejects(() => adapter.initialize());
  assert.equal(store.calls.length, 0, "a failed probe is not an identity change");
  await adapter.close?.();
});

// ---------------------------------------------------------------------------
// Against a real profile store — the audit's acceptance criteria
// ---------------------------------------------------------------------------

test("hasAccessToken=false leaves the active profile verified and activated", async () => {
  const root = tempRoot();
  const store = seededStore(root);
  assert.equal(store.getActive()?.id, "profile-1", "fixture precondition");

  const adapter = buildAdapter({
    root,
    profile: store.getActive(),
    profileStore: store,
    fingerprint: "", // exactly what the gateway returns when it cannot decrypt the token
  });

  await assert.rejects(() => adapter.initialize(), (error) => {
    assert.equal(error.code, "CREDENTIAL_UNAVAILABLE");
    return true;
  });

  const after = store.get("profile-1");
  assert.equal(after.status, "verified", "the profile must survive a credential read failure");
  assert.equal(after.verificationError, "", "no false 'account_identity_changed' may be recorded");
  assert.ok(after.verifiedFingerprint, "the verification fingerprint must not be wiped");
  assert.equal(store.getActive()?.id, "profile-1", "activeProfileId must be preserved");
  await adapter.close?.();
});

test("a genuinely different uid still invalidates and clears the active profile", async () => {
  const root = tempRoot();
  const store = seededStore(root);

  const adapter = buildAdapter({
    root,
    profile: store.getActive(),
    profileStore: store,
    fingerprint: OTHER_IDENTITY,
  });

  await assert.rejects(() => adapter.initialize(), (error) => {
    assert.equal(error.code, "CODEBUDDY_LOGIN_REQUIRED");
    return true;
  });

  const after = store.get("profile-1");
  assert.equal(after.status, "unverified", "a real account change must invalidate");
  assert.equal(after.verificationError, "account_identity_changed");
  assert.equal(store.getActive(), null, "and must clear the active pointer");
  await adapter.close?.();
});

// ---------------------------------------------------------------------------
// What reaches Aidy's own log when the credential cannot be read
// ---------------------------------------------------------------------------

function lockedEvidence() {
  return {
    hasAccessToken: false,
    hasSession: true,
    identityObserved: true,
    bootstrap: {
      route: "standalone",
      policy: "unset",
      receiverOutcome: "not-applicable",
      wholeFileProtectionReady: false,
    },
    encryption: { category: "missing-key" },
    upstream: null,
    markers: 4,
    filesRead: 1,
    filesConsidered: 1,
  };
}

test("an unreadable credential records the gateway state instead of only an error code", async () => {
  const root = tempRoot();
  const logger = spyLogger();
  const adapter = buildAdapter({
    root,
    profile: draftProfile(),
    profileStore: spyProfileStore(),
    fingerprint: "",
    logger,
    readCredentialEvidenceImpl: () => lockedEvidence(),
  });

  await assert.rejects(() => adapter.initialize(), (error) => {
    assert.equal(error.code, "CREDENTIAL_UNAVAILABLE");
    assert.equal(error.credentialEvidence.verdict, "gateway_credential_locked", "the error carries the diagnosis");
    return true;
  });

  const record = logger.records.find((entry) => entry.event === "runtime.credential.evidence");
  assert.ok(record, "the evidence must reach the component log, not just the thrown error");
  assert.equal(record.data.phase, "identity_verify");
  assert.equal(record.data.verdict, "gateway_credential_locked");
  assert.equal(record.data.route, "standalone");
  assert.equal(record.data.policy, "unset");
  assert.equal(record.data.receiverOutcome, "not-applicable");
  assert.equal(record.data.wholeFileProtectionReady, false);
  assert.equal(record.data.authPresent, false);
  assert.match(record.data.summary, /hasAccessToken=false/, "the original field name must stay greppable");
  await adapter.close?.();
});

test("a successful identity check logs no credential evidence", async () => {
  const root = tempRoot();
  const logger = spyLogger();
  const adapter = buildAdapter({
    root,
    profile: draftProfile(),
    profileStore: spyProfileStore(),
    fingerprint: IDENTITY,
    logger,
    readCredentialEvidenceImpl: () => lockedEvidence(),
  });

  await adapter.initialize();
  assert.equal(
    logger.records.filter((entry) => entry.event === "runtime.credential.evidence").length,
    0,
    "a healthy runtime must not write credential diagnostics on every start",
  );
  await adapter.close?.();
});

test("a broken evidence reader cannot break the runtime", async () => {
  // Diagnostics exist to explain failures, so they must never become one.
  for (const broken of [
    () => { throw new Error("log dir vanished"); },
    () => null,
    () => undefined,
    () => ({ bootstrap: null }),
  ]) {
    const root = tempRoot();
    const adapter = buildAdapter({
      root,
      profile: draftProfile(),
      profileStore: spyProfileStore(),
      fingerprint: "",
      logger: spyLogger(),
      readCredentialEvidenceImpl: broken,
    });

    await assert.rejects(() => adapter.initialize(), (error) => {
      assert.equal(error.code, "CREDENTIAL_UNAVAILABLE", "the classification must survive a broken reader");
      return true;
    });
    await adapter.close?.();
  }
});

// ---------------------------------------------------------------------------
// End to end: a real log file in, a real JSONL record out
// ---------------------------------------------------------------------------

test("the five gateway fields survive from the CLI log into Aidy's own log file", async () => {
  // This is the whole feature in one assertion chain: the real reader parses a
  // real-shaped CLI log, the real ComponentLogger writes it, and the redactor
  // must not eat the decisive field on the way through.
  const { ComponentLogger, queryLogs } = require("../src/core/component-logger");
  const root = tempRoot();
  const logDir = path.join(root, "logs");
  const cliLogRoot = path.join(root, "codebuddy-logs");
  const day = new Date();
  const cliDayDir = path.join(cliLogRoot, `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`);
  fs.mkdirSync(cliDayDir, { recursive: true });
  fs.writeFileSync(path.join(cliDayDir, "CyberBoss__6bcf7f99.log"), [
    '[2026/9/24 22:36:59.527] [Info] [pid=16884] [CliDispatcher]  [CredentialBootstrap] CBC receiver {"eventAtMs":1790260617777,"elapsedMs":0,"route":"standalone","policy":"unset","readyConfig":"disabled","cbcPid":16884,"parentPid":29808,"receiverOutcome":"not-applicable","runtimeStatus":"disabled","wholeFileProtectionReady":false}',
    '[2026/9/24 22:36:59.527] [Warning] [pid=16884] [FileAuthenticationStorage]  [AtRestEncryption] unavailable adapter=credential-fields resource=auth/workbuddy-desktop.info operation=read category=missing-key role=cbc; continuing',
    "[2026/9/24 22:36:59.600] [Info] [pid=16884] [AuthenticationManager]  [FirstScreen] [AuthDoInitProbe] stage=afterRestore hasSession=true hasAccessToken=false",
    "[2026/9/24 22:37:00.404] [Error] [pid=16884] [ExternalLinkAuthenticationProvider]  SignError: Failed to refresh session: account list is empty",
  ].join("\n"), "utf8");

  const adapter = buildAdapter({
    root,
    profile: draftProfile(),
    profileStore: spyProfileStore(),
    fingerprint: "",
    logger: new ComponentLogger({ logDir, component: "bridge" }),
    readCredentialEvidenceImpl: ({ workspaceRoot }) => require("../src/adapters/runtime/codebuddy/credential-diagnostics")
      .readCredentialEvidence({ logRoot: cliLogRoot, workspaceRoot }),
  });

  await assert.rejects(() => adapter.initialize(), (error) => {
    assert.equal(error.code, "CREDENTIAL_UNAVAILABLE");
    return true;
  });
  await adapter.close?.();

  const records = queryLogs({ logDir, component: "bridge", text: "runtime.credential.evidence" });
  assert.equal(records.length, 1, "exactly one credential record per failure");
  const data = records[0].data;
  assert.equal(data.verdict, "gateway_credential_locked");
  assert.equal(data.route, "standalone");
  assert.equal(data.policy, "unset");
  assert.equal(data.receiverOutcome, "not-applicable");
  assert.equal(data.wholeFileProtectionReady, false);
  assert.equal(data.authPresent, false, "the decisive field must not be redacted");
  assert.equal(data.hasSession, true, "identity was readable — only the token was not");
  assert.equal(data.encryptionCategory, "missing-key");
  assert.equal(data.upstream, "account_list_empty");
  assert.match(data.summary, /hasAccessToken=false/);

  const raw = fs.readFileSync(path.join(logDir, "bridge.jsonl"), "utf8");
  assert.equal(raw.includes("[REDACTED]"), false, "nothing in this record is a secret");
  assert.equal(raw.includes("aa16772f"), false, "the account uid must never be logged");
});

test("repeated per-turn failures log one credential record, not one per turn", async () => {
  // `verifyLiveIdentity` runs before every turn. Without the throttle a runtime
  // that lost its credential mid-session would re-read the CLI log on each retry
  // and bury the first record — the only one that still shows the transition.
  const root = tempRoot();
  const logger = spyLogger();
  let probes = 0;
  const adapter = buildAdapter({
    root,
    profile: draftProfile(),
    profileStore: spyProfileStore(),
    // Healthy on the identity probe that `initialize` performs, unreadable after.
    fingerprint: () => (++probes === 1 ? IDENTITY : ""),
    logger,
    readCredentialEvidenceImpl: () => lockedEvidence(),
  });

  await adapter.initialize();
  const attempts = [
    { bindingKey: "binding-1", workspaceRoot: "D://CyberBoss", text: "第一轮" },
    { bindingKey: "binding-1", workspaceRoot: "D://CyberBoss", text: "第二轮" },
  ];
  for (const args of attempts) {
    await assert.rejects(() => adapter.sendTurn(args), (error) => {
      assert.equal(error.code, "CREDENTIAL_UNAVAILABLE");
      return true;
    });
  }

  const records = logger.records.filter((entry) => entry.event === "runtime.credential.evidence");
  assert.equal(records.length, 1, "two failures inside the window must collapse into one record");
  assert.equal(records[0].data.phase, "identity_verify");
  await adapter.close?.();
});
