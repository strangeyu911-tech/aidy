/**
 * Tests for the supervisor half of audit item 1.1.
 *
 * Two things changed here:
 *
 *  1. `CREDENTIAL_UNAVAILABLE` is now a *blocking* startup condition. It used to
 *     be an ordinary crash: the bridge exited, the supervisor restarted it,
 *     three times inside ten minutes, then replaced the real reason with "kept
 *     exiting 3 times". The real reason is unreadable credentials, and no number
 *     of restarts changes that.
 *
 *  2. "No engine" now carries enough context to tell "nothing is configured"
 *     apart from "the profile was invalidated". Same code, two different fixes,
 *     and choosing the wrong one sends the user in circles.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { RuntimeSupervisor, blockingStartupError } = require("../src/desktop/runtime-supervisor");
const { ProviderProfileStore } = require("../src/core/provider-profile-store");

const IDENTITY = "a".repeat(64);

function seededStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-supervisor-blocking-"));
  const store = new ProviderProfileStore({ stateDir: root });
  store.upsertDraft({ id: "profile-1", name: "我的 WorkBuddy", runtimeId: "codebuddy", modelId: "hy3", options: {} });
  store.markVerified("profile-1", { capabilities: { accountIdentityFingerprint: IDENTITY } });
  store.activate("profile-1");
  return store;
}

test("an unreadable credential blocks startup instead of burning the retry budget", () => {
  const error = Object.assign(new Error("credential unreadable"), { code: "CREDENTIAL_UNAVAILABLE" });
  assert.equal(blockingStartupError(error), error, "it must stop the retry loop");

  // The WeChat gates keep working exactly as before.
  for (const code of ["WECHAT_LOGIN_REQUIRED", "WECHAT_ACCOUNT_SELECTION_REQUIRED", "WECHAT_SESSION_EXPIRED"]) {
    assert.equal(blockingStartupError({ code })?.code, code, `${code} must stay blocking`);
  }

  // Everything else must still retry: a transient gateway crash is not a block.
  for (const code of ["CODEBUDDY_TURN_FAILED", "CODEBUDDY_START_TIMEOUT", "BRIDGE_NOT_READY", ""]) {
    assert.equal(blockingStartupError({ code }), null, `${code} must remain retryable`);
  }
  assert.equal(blockingStartupError(null), null);
});

test("a verified active profile passes the gate unchanged", () => {
  const store = seededStore();
  const profile = store.getActive();
  assert.ok(profile, "fixture precondition");

  const returned = RuntimeSupervisor.prototype.requireVerifiedProfile.call(
    { profileStore: store },
    profile,
  );
  assert.equal(returned.id, "profile-1");
});

test("an invalidated profile explains itself instead of looking unconfigured", () => {
  const store = seededStore();
  // Reproduce what the old code did to this machine: wipe verification and drop
  // the active pointer, without removing the profile itself.
  store.markRuntimeProfilesUnverified("codebuddy", "account_identity_changed");

  let caught = null;
  try {
    RuntimeSupervisor.prototype.requireVerifiedProfile.call(
      { profileStore: store },
      store.getActive(),
      "NO_ACTIVE_ENGINE",
    );
  } catch (error) {
    caught = error;
  }

  assert.ok(caught, "an unverified profile must not be treated as usable");
  assert.equal(caught.code, "NO_ACTIVE_ENGINE");
  assert.equal(caught.profilesConfigured, 1, "the profile still exists — say so");
  assert.equal(caught.invalidatedProfileCount, 1);
  assert.deepEqual(caught.verificationErrors, ["account_identity_changed"]);
});

test("an empty store is reported as genuinely empty", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-supervisor-empty-"));
  const store = new ProviderProfileStore({ stateDir: root });

  let caught = null;
  try {
    RuntimeSupervisor.prototype.requireVerifiedProfile.call({ profileStore: store }, null, "NO_ACTIVE_ENGINE");
  } catch (error) {
    caught = error;
  }

  assert.ok(caught);
  assert.equal(caught.profilesConfigured, 0);
  assert.equal(caught.invalidatedProfileCount, 0);
  assert.deepEqual(caught.verificationErrors, []);
});

test("a store without listMasked still yields a usable error", () => {
  // The supervisor accepts an injected store; an older/simplified one must not
  // turn a configuration problem into a TypeError.
  let caught = null;
  try {
    RuntimeSupervisor.prototype.requireVerifiedProfile.call({ profileStore: {} }, null, "NO_ACTIVE_ENGINE");
  } catch (error) {
    caught = error;
  }
  assert.ok(caught);
  assert.equal(caught.code, "NO_ACTIVE_ENGINE");
  assert.equal(caught.profilesConfigured, 0);
});
