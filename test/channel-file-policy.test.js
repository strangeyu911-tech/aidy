/**
 * Tests for the "may Aidy send this file" policy (P0-03).
 *
 * The original service checked `existsSync` + `isFile` and nothing else, while
 * the tool was auto-approved. One inbound message was therefore enough to read
 * any file on the machine and push it back through WeChat. Each test below is a
 * concrete member of that exfiltration set.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  evaluateSendableFile,
  checkContainment,
  collectAllowedSendRoots,
} = require("../src/services/sendable-file-policy");
const { ChannelFileService } = require("../src/services/channel-file-service");

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-sendable-"));
  const workspace = path.join(root, "work");
  const stateDir = path.join(root, ".cyberboss");
  const accountsDir = path.join(stateDir, "accounts");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(accountsDir, { recursive: true });
  return { root, workspace, stateDir, accountsDir };
}

function write(filePath, contents = "x") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
  return filePath;
}

test("a document inside the workspace is allowed", () => {
  const { workspace } = makeFixture();
  const file = write(path.join(workspace, "report.md"), "# ok");

  const verdict = evaluateSendableFile({ resolvedPath: file, allowedRoots: [workspace] });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.sizeBytes, 4);
  assert.equal(verdict.realPath, fs.realpathSync.native ? fs.realpathSync.native(file) : fs.realpathSync(file));
});

test("anything outside the allowed roots is refused", () => {
  const { root, workspace, stateDir, accountsDir } = makeFixture();
  const accountFile = write(path.join(accountsDir, "acc.json"), JSON.stringify({ token: "secret-token" }));
  const outside = write(path.join(root, "elsewhere", "notes.txt"));

  for (const [label, file] of [["wechat account", accountFile], ["unrelated dir", outside]]) {
    const verdict = evaluateSendableFile({ resolvedPath: file, allowedRoots: [workspace, path.join(stateDir, "outbox")] });
    assert.equal(verdict.ok, false, `${label} must be refused`);
    assert.equal(verdict.reason, "outside_allowed_roots");
  }
});

test("a sibling directory sharing a prefix with an allowed root is not contained", () => {
  const { root, workspace } = makeFixture();
  const sibling = path.join(root, "work-secret");
  const file = write(path.join(sibling, "leak.txt"));

  // `/tmp/x/work` must not match `/tmp/x/work-secret`.
  assert.equal(checkContainment(file, [workspace]).ok, false);
});

test("credential filenames are refused even inside the workspace", () => {
  const { workspace } = makeFixture();
  const cases = [
    ".env",
    ".env.local",
    "id_rsa",
    "id_ed25519",
    "credentials",
    "server.pem",
    "client.pfx",
    "keystore.jks",
    ".npmrc",
    "deploy.ps1",
    "run.bat",
    "payload.exe",
    "helper.dll",
    "installer.msi",
    "shortcut.lnk",
  ];
  for (const name of cases) {
    const file = write(path.join(workspace, name));
    const verdict = evaluateSendableFile({ resolvedPath: file, allowedRoots: [workspace] });
    assert.equal(verdict.ok, false, `${name} must be refused`);
    assert.ok(
      ["blocked_basename", "blocked_extension", "blocked_no_extension"].includes(verdict.reason),
      `${name} refused for an unexpected reason: ${verdict.reason}`,
    );
  }
});

test("an extensionless file is refused even when its name looks harmless", () => {
  const { workspace } = makeFixture();
  const file = write(path.join(workspace, "LICENSE"), "MIT");
  const verdict = evaluateSendableFile({ resolvedPath: file, allowedRoots: [workspace] });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "blocked_no_extension");
});

test("a double extension is judged by its final extension", () => {
  const { workspace } = makeFixture();
  const file = write(path.join(workspace, "report.pdf.exe"));
  const verdict = evaluateSendableFile({ resolvedPath: file, allowedRoots: [workspace] });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "blocked_extension");
});

test("directories and missing files are refused with distinct reasons", () => {
  const { workspace } = makeFixture();
  const directory = path.join(workspace, "folder.md");
  fs.mkdirSync(directory, { recursive: true });

  assert.equal(evaluateSendableFile({ resolvedPath: directory, allowedRoots: [workspace] }).reason, "not_a_file");
  assert.equal(evaluateSendableFile({ resolvedPath: path.join(workspace, "nope.md"), allowedRoots: [workspace] }).reason, "not_found");
  assert.equal(evaluateSendableFile({ resolvedPath: "", allowedRoots: [workspace] }).reason, "missing_path");
});

test("a symlink inside the workspace cannot reach outside it", (t) => {
  const { root, workspace } = makeFixture();
  const secret = write(path.join(root, "secret", "id_rsa"), "PRIVATE KEY");
  const link = path.join(workspace, "innocent.pdf");

  try {
    fs.symlinkSync(secret, link);
  } catch {
    // Windows without Developer Mode / elevation cannot create symlinks.
    t.skip("symlinks are not permitted in this environment");
    return;
  }

  const verdict = evaluateSendableFile({ resolvedPath: link, allowedRoots: [workspace] });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "outside_allowed_roots", "realpath must be checked, not the link path");
});

test("files above the size cap are refused", () => {
  const { workspace } = makeFixture();
  const file = write(path.join(workspace, "big.zip"), Buffer.alloc(64));
  const verdict = evaluateSendableFile({ resolvedPath: file, allowedRoots: [workspace], maxBytes: 32 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "too_large");
});

test("no allowed roots means nothing may be sent", () => {
  const { workspace } = makeFixture();
  const file = write(path.join(workspace, "report.md"));
  assert.equal(evaluateSendableFile({ resolvedPath: file, allowedRoots: [] }).ok, false);
});

test("allowed roots come from the workspace, the outbox, and the live bindings", () => {
  const roots = collectAllowedSendRoots({
    config: { workspaceRoot: "D:/work", stateDir: "D:/state" },
    sessionStore: {
      state: {
        bindings: {
          a: { activeWorkspaceRoot: "D:/bound-a", threadIdByWorkspaceRootByRuntime: { codex: { "D:/thread-b": "t1" } } },
          b: { codexParamsByWorkspaceRoot: { "D:/params-c": {} } },
          c: {},
        },
      },
    },
  });

  assert.ok(roots.includes("D:/work"));
  assert.ok(roots.includes(path.join("D:/state", "outbox")));
  assert.ok(roots.includes("D:/bound-a"));
  assert.ok(roots.includes("D:/thread-b"));
  assert.ok(roots.includes("D:/params-c"));
  assert.equal(roots.filter((root) => !root).length, 0);
});

// ---------------------------------------------------------------------------
// End to end through the service: the refusal must happen before any bytes are
// handed to the channel.
// ---------------------------------------------------------------------------

function makeServiceFixture() {
  const fixture = makeFixture();
  const config = {
    accountsDir: fixture.accountsDir,
    stateDir: fixture.stateDir,
    workspaceRoot: fixture.workspace,
    weixinBaseUrl: "https://example.invalid",
    accountId: "acc",
  };
  write(path.join(fixture.accountsDir, "acc.json"), JSON.stringify({
    accountId: "acc",
    token: "wechat-token",
    baseUrl: "https://example.invalid",
    userId: "bot",
  }));
  write(path.join(fixture.accountsDir, "acc.context-tokens.json"), JSON.stringify({ "owner-1": "ctx-token" }));

  const sent = [];
  const channelAdapter = {
    sendTyping: async () => {},
    sendFile: async (payload) => { sent.push(payload); },
  };
  const service = new ChannelFileService({ config, channelAdapter, sessionStore: null });
  return { ...fixture, service, sent };
}

test("the service refuses a WeChat credential file before touching the channel", async () => {
  const { accountsDir, service, sent } = makeServiceFixture();
  const accountFile = path.join(accountsDir, "acc.json");

  await assert.rejects(
    () => service.sendToCurrentChat({ filePath: accountFile, userId: "owner-1" }),
    (error) => {
      assert.equal(error.code, "CHANNEL_FILE_REFUSED");
      assert.equal(error.reason, "outside_allowed_roots");
      return true;
    },
  );
  assert.deepEqual(sent, [], "no payload may reach the channel");
});

test("the service sends an allowed document and reports its size", async () => {
  const { workspace, service, sent } = makeServiceFixture();
  const file = write(path.join(workspace, "notes.md"), "hello");

  const result = await service.sendToCurrentChat({ filePath: file, userId: "owner-1" });

  assert.equal(sent.length, 1);
  assert.equal(result.userId, "owner-1");
  assert.equal(result.sizeBytes, 5);
  assert.equal(sent[0].filePath, result.filePath);
});
