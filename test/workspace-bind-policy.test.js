/**
 * Tests for `/bind` path policy.
 *
 * `/bind` used to accept anything under the home directory, and the configured
 * workspace was never actually part of the allowlist because the check read
 * `this?.config?.workspaceRoot` from a module-level function where `this` is
 * undefined. So `~/.cyberboss` (the live WeChat token), `~/.ssh` (private keys)
 * and `~/AppData` (everything else) were all valid workspaces — reachable from a
 * chat message.
 *
 * Every fixture below lives under `os.tmpdir()` via an injected `homeDir`. The
 * real home directory is never created in, written to, or enumerated.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  evaluateWorkspaceBind,
  expandHomePath,
  isWithin,
  isAncestorOf,
} = require("../src/core/workspace-bind-policy");
const { CyberbossApp } = require("../src/core/app");

function makeHomeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-fake-home-"));
  const stateDir = path.join(home, ".cyberboss");
  return {
    home,
    stateDir,
    config: { stateDir, workspaceRoot: path.join(stateDir, "workspace") },
  };
}

function makeDir(...segments) {
  const dir = path.join(...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function realOf(target) {
  return fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

test("Aidy's own workspace is allowed even though it lives in the state directory", () => {
  const { home, config } = makeHomeFixture();
  const workspace = makeDir(config.workspaceRoot);
  const verdict = evaluateWorkspaceBind(workspace, { config, homeDir: home });
  assert.equal(verdict.ok, true, verdict.detail);
});

test("the state directory and its credential subdirectories are refused", () => {
  const { home, stateDir, config } = makeHomeFixture();
  const accounts = makeDir(stateDir, "accounts");
  for (const target of [stateDir, accounts]) {
    const verdict = evaluateWorkspaceBind(target, { config, homeDir: home });
    assert.equal(verdict.ok, false, `${target} must be refused`);
    assert.equal(verdict.reason, "state_directory");
  }
});

test("credential locations under the home directory are refused", () => {
  const { home, config } = makeHomeFixture();
  const cases = [".ssh", ".aws", ".gnupg", ".kube", ".docker", "AppData", ".config", ".npm"];
  for (const name of cases) {
    const dir = makeDir(home, name);
    const verdict = evaluateWorkspaceBind(dir, { config, homeDir: home });
    assert.equal(verdict.ok, false, `${name} must be refused`);
    assert.equal(verdict.reason, "denied_location", `${name} refused as ${verdict.reason}`);
  }
});

test("a nested credential path is refused too", () => {
  const { home, config } = makeHomeFixture();
  const nested = makeDir(home, ".ssh", "keys");
  const verdict = evaluateWorkspaceBind(nested, { config, homeDir: home });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "denied_location");
});

test("an ordinary project folder under the home directory is allowed", () => {
  const { home, config } = makeHomeFixture();
  const project = makeDir(home, "projects", "aidy");
  const verdict = evaluateWorkspaceBind(project, { config, homeDir: home });
  assert.equal(verdict.ok, true, verdict.detail);
  assert.equal(verdict.resolvedPath, realOf(project));
});

test("the home directory itself, and its ancestors, are refused", () => {
  const { home, config } = makeHomeFixture();
  const homeVerdict = evaluateWorkspaceBind(home, { config, homeDir: home });
  assert.equal(homeVerdict.ok, false);
  assert.equal(homeVerdict.reason, "home_itself");

  const parentVerdict = evaluateWorkspaceBind(path.dirname(home), { config, homeDir: home });
  assert.equal(parentVerdict.ok, false);
  assert.ok(["ancestor_of_home", "outside_allowed_root"].includes(parentVerdict.reason));
});

test("drive roots and system directories are refused", () => {
  const { home, config } = makeHomeFixture();
  const root = path.parse(home).root;
  const rootVerdict = evaluateWorkspaceBind(root, { config, homeDir: home });
  assert.equal(rootVerdict.ok, false);
  assert.ok(["filesystem_root", "outside_allowed_root", "denied_location"].includes(rootVerdict.reason));

  if (process.platform === "win32") {
    const windows = `${path.parse(home).root}Windows`;
    const verdict = evaluateWorkspaceBind(windows, { config, homeDir: home });
    assert.equal(verdict.ok, false);
    assert.ok(["denied_location", "outside_allowed_root"].includes(verdict.reason));
  }
  void config;
});

test("relative paths, missing paths and files are refused with distinct reasons", () => {
  const { home, config } = makeHomeFixture();
  assert.equal(evaluateWorkspaceBind("work/project", { config, homeDir: home }).reason, "not_absolute");
  assert.equal(evaluateWorkspaceBind(path.join(home, "does-not-exist"), { config, homeDir: home }).reason, "not_found");

  const file = path.join(home, "notes.txt");
  fs.writeFileSync(file, "x");
  assert.equal(evaluateWorkspaceBind(file, { config, homeDir: home }).reason, "not_a_directory");
});

test("a symlink cannot launder a denied target", (t) => {
  const { home, config } = makeHomeFixture();
  // The target has to exist: a dangling link is refused earlier as not_found,
  // which would make this test pass without ever exercising the deny check.
  makeDir(home, ".ssh", "keys");
  const link = path.join(home, "innocent");
  try {
    fs.symlinkSync(path.join(home, ".ssh", "keys"), link, "dir");
  } catch {
    t.skip("symlinks are not permitted in this environment");
    return;
  }

  const verdict = evaluateWorkspaceBind(link, { config, homeDir: home });
  assert.equal(verdict.ok, false, "the real target must be judged, not the link path");
  assert.equal(verdict.reason, "denied_location", `judged as ${verdict.reason}`);
});

test("a symlink to an ordinary directory still works", (t) => {
  const { home, config } = makeHomeFixture();
  const project = makeDir(home, "projects", "aidy");
  const link = path.join(home, "shortcut");
  try {
    fs.symlinkSync(project, link, "dir");
  } catch {
    t.skip("symlinks are not permitted in this environment");
    return;
  }

  const verdict = evaluateWorkspaceBind(link, { config, homeDir: home });
  assert.equal(verdict.ok, true, verdict.detail);
  assert.equal(verdict.resolvedPath, realOf(project), "the resolved path must be the real one");
});

test("a leading tilde is expanded before the absolute-path check", () => {
  const { home } = makeHomeFixture();
  assert.equal(expandHomePath("~", { homeDir: home }), home);
  assert.equal(expandHomePath("~/work", { homeDir: home }), path.join(home, "work"));
  assert.equal(expandHomePath("~\\work", { homeDir: home }), path.join(home, "work"));
  assert.equal(expandHomePath("D:/work", { homeDir: home }), "D:/work");
  assert.equal(expandHomePath("", { homeDir: home }), "");
});

test("containment helpers do not confuse a prefix with a parent", () => {
  assert.equal(isWithin("D:/work", "D:/work/sub"), true);
  assert.equal(isWithin("D:/work", "D:/work"), true);
  assert.equal(isWithin("D:/work", "D:/work-secret"), false);
  assert.equal(isAncestorOf("D:/work", "D:/work/sub"), true);
  assert.equal(isAncestorOf("D:/work", "D:/work"), false);
});

// ---------------------------------------------------------------------------
// End to end through the command handler
// ---------------------------------------------------------------------------

function makeAppLike({ config }) {
  const sent = [];
  const bindings = [];
  const app = {
    config,
    activeIdentityKey: "",
    channelAdapter: {
      sendText: async (payload) => { sent.push(payload.text); },
    },
    runtimeAdapter: {
      getSessionStore: () => ({
        buildBindingKey: ({ workspaceId, senderId }) => `${workspaceId}:acct:${senderId}`,
        setActiveWorkspaceRoot: (bindingKey, workspaceRoot) => { bindings.push({ bindingKey, workspaceRoot }); },
      }),
    },
  };
  return { app, sent, bindings };
}

const NORMALIZED = { senderId: "owner-1", contextToken: "ctx", workspaceId: "default", accountId: "acct" };

test("the command refuses the state directory and never binds it", async () => {
  const fixture = makeHomeFixture();
  const accounts = makeDir(fixture.stateDir, "accounts");
  const { app, sent, bindings } = makeAppLike({ config: { ...fixture.config, homeDir: fixture.home } });

  await CyberbossApp.prototype.handleBindCommand.call(app, NORMALIZED, { args: accounts });

  assert.equal(bindings.length, 0, "no binding may be written for a refused path");
  assert.match(sent.join("\n"), /数据目录/);
});

test("the command binds an allowed directory and reports the resolved path", async () => {
  const fixture = makeHomeFixture();
  const project = makeDir(fixture.home, "projects", "aidy");
  const { app, sent, bindings } = makeAppLike({ config: { ...fixture.config, homeDir: fixture.home } });

  await CyberbossApp.prototype.handleBindCommand.call(app, NORMALIZED, { args: project });

  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].workspaceRoot, realOf(project));
  assert.match(sent.join("\n"), /已绑定目录/);
});

test("the command refuses a deny-listed path even when it exists", async () => {
  const fixture = makeHomeFixture();
  const ssh = makeDir(fixture.home, ".ssh");
  const { app, sent, bindings } = makeAppLike({ config: { ...fixture.config, homeDir: fixture.home } });

  await CyberbossApp.prototype.handleBindCommand.call(app, NORMALIZED, { args: ssh });

  assert.equal(bindings.length, 0);
  assert.match(sent.join("\n"), /凭据/);
});

test("the command accepts a tilde path that resolves to an allowed directory", async () => {
  const fixture = makeHomeFixture();
  makeDir(fixture.home, "work");
  const { app, sent, bindings } = makeAppLike({ config: { ...fixture.config, homeDir: fixture.home } });

  await CyberbossApp.prototype.handleBindCommand.call(app, NORMALIZED, { args: "~/work" });

  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].workspaceRoot, realOf(path.join(fixture.home, "work")));
  assert.match(sent.join("\n"), /已绑定目录/);
});

test("the command refuses `~/` itself", async () => {
  const fixture = makeHomeFixture();
  const { app, sent, bindings } = makeAppLike({ config: { ...fixture.config, homeDir: fixture.home } });

  await CyberbossApp.prototype.handleBindCommand.call(app, NORMALIZED, { args: "~" });

  assert.equal(bindings.length, 0);
  assert.match(sent.join("\n"), /主目录/);
});
