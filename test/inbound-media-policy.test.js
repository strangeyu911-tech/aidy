/**
 * Tests for inbound media policy (audit item 0.10).
 *
 * The download URL in `attachment.directUrls[i]` is parsed out of the inbound
 * message payload, so before this change the sender chose which host Aidy would
 * fetch. `http://127.0.0.1:<port>/` made Aidy a local port scanner whose error
 * text came back as a chat reply; `http://169.254.169.254/...` was written into
 * `stateDir/inbox` and quoted into the runtime turn. `fetch` also followed
 * redirects, so allow-listing the URL was not enough, and the response was read
 * with an unbounded `arrayBuffer()`.
 *
 * Three layers, tested separately so a failure points at one of them:
 *   1. destination policy — pure functions, no I/O (this file, top half)
 *   2. transport — a real local HTTP server (`media-http-client.test.js`)
 *   3. orchestration — the candidate loop, renaming, persistence (this file,
 *      bottom half, with the transport injected)
 *
 * The two acceptance criteria from the audit are covered:
 *   - an intranet URL is refused (test "an intranet URL never reaches the
 *     transport")
 *   - `report.pdf.exe` lands on disk as `.bin`
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  applyAttachmentExtensionPolicy,
  buildMediaOriginPolicy,
  evaluateDownloadUrl,
  isPrivateAddress,
} = require("../src/services/inbound-media-policy");
const { persistIncomingWeixinAttachments } = require("../src/adapters/channel/weixin/media-receive");

const CDN = "https://novac2c.cdn.weixin.qq.com/c2c";

function policy(overrides = {}) {
  return buildMediaOriginPolicy({ cdnBaseUrl: CDN, ...overrides });
}

function stateDirFixture() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-media-policy-"));
}


// ---------------------------------------------------------------------------
// Destination policy
// ---------------------------------------------------------------------------

test("the configured CDN origin and the vendor media hosts are allowed", () => {
  const p = policy();
  const allowed = [
    `${CDN}/download?encrypted_query_param=abc`,
    "https://novac2c.cdn.weixin.qq.com/c2c/download?filekey=1",
    "https://szfilehelper.weixin.qq.com/cgi-bin/mmwebwx-bin/webwxuploadmedia",
    "https://mmsns.qpic.cn/mmsns/abc/0",
  ];
  for (const url of allowed) {
    const verdict = evaluateDownloadUrl(url, p);
    assert.equal(verdict.ok, true, `${url} should be allowed (${verdict.reason})`);
  }
});

test("a lookalike host does not inherit the vendor suffix", () => {
  const p = policy();
  for (const url of [
    "https://weixin.qq.com.evil.example/x",
    "https://evil-weixin.qq.com.attacker.test/x",
    "https://notqpic.cn/x",
  ]) {
    const verdict = evaluateDownloadUrl(url, p);
    assert.equal(verdict.ok, false, `${url} must be refused`);
  }
});

test("a third-party origin is refused", () => {
  const verdict = evaluateDownloadUrl("https://example.com/photo.jpg", policy());
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "origin_not_allowed");
  assert.match(verdict.detail, /example\.com/);
  assert.doesNotMatch(verdict.detail, /https:/, "the detail must not carry a clickable URL");
});

test("loopback, link-local and private literals are refused", () => {
  const p = policy();
  const cases = [
    "http://127.0.0.1:8080/admin",
    "http://127.1/x",
    "http://2130706433/x",
    "http://0x7f000001/x",
    "http://0177.0.0.1/x",
    "http://0.0.0.0:3000/x",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/x",
    "http://192.168.1.1/x",
    "http://172.20.0.1/x",
    "http://100.64.1.1/x",
    "http://[::1]/x",
    "http://[fe80::1]/x",
    "http://[fd00::1]/x",
  ];
  for (const url of cases) {
    const verdict = evaluateDownloadUrl(url, p);
    assert.equal(verdict.ok, false, `${url} must be refused`);
    assert.ok(
      ["private_network", "reserved_host"].includes(verdict.reason),
      `${url} refused as ${verdict.reason}`
    );
  }
});

test("reserved names and intranet short names are refused", () => {
  const p = policy();
  for (const url of ["http://localhost:4318/x", "http://metadata.google.internal/x", "http://nas/share/x", "http://printer.local/x"]) {
    const verdict = evaluateDownloadUrl(url, p);
    assert.equal(verdict.ok, false, `${url} must be refused`);
    assert.equal(verdict.reason, "reserved_host", `${url} refused as ${verdict.reason}`);
  }
});

test("a private destination is refused even when it is explicitly allow-listed", () => {
  // Fail closed on a bad config: allow-listing loopback must not open the door.
  const p = policy({ extraOrigins: ["http://127.0.0.1:9000"] });
  const verdict = evaluateDownloadUrl("http://127.0.0.1:9000/x", p);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "private_network");
});

test("only http(s) is accepted, and credentials in the URL are refused", () => {
  const p = policy();
  for (const url of [
    "file:///C:/Windows/win.ini",
    "data:text/plain;base64,SGk=",
    "ftp://novac2c.cdn.weixin.qq.com/x",
    "gopher://novac2c.cdn.weixin.qq.com/x",
  ]) {
    const verdict = evaluateDownloadUrl(url, p);
    assert.equal(verdict.ok, false, `${url} must be refused`);
    assert.equal(verdict.reason, "blocked_protocol", `${url} refused as ${verdict.reason}`);
  }

  const smuggled = evaluateDownloadUrl("https://user:pass@novac2c.cdn.weixin.qq.com/c2c/x", p);
  assert.equal(smuggled.ok, false);
  assert.equal(smuggled.reason, "url_credentials");
});

test("garbage references are refused instead of throwing", () => {
  const p = policy();
  for (const value of ["", "   ", "not a url", "http://", "://x"]) {
    const verdict = evaluateDownloadUrl(value, p);
    assert.equal(verdict.ok, false, `${JSON.stringify(value)} must be refused`);
    assert.ok(["missing_url", "malformed_url"].includes(verdict.reason));
  }
});

test("the private-address classifier covers the ranges that matter", () => {
  const privateOnes = ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.1.1", "0.0.0.0", "255.255.255.255", "::1", "fe80::1", "fd12::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"];
  const publicOnes = ["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700::1111"];
  for (const address of privateOnes) {
    assert.equal(isPrivateAddress(address), true, `${address} must be private`);
  }
  for (const address of publicOnes) {
    assert.equal(isPrivateAddress(address), false, `${address} must be public`);
  }
});

test("ordinary attachments keep their names", () => {
  const cases = ["photo.jpg", "notes.pdf", "voice.mp3", "archive.zip", "notes.md", "data.json"];
  for (const name of cases) {
    const verdict = applyAttachmentExtensionPolicy(name, { bytes: Buffer.from("hello world") });
    assert.equal(verdict.fileName, name, `${name} must not be renamed`);
    assert.equal(verdict.renamedFrom, "");
    assert.equal(verdict.reason, "");
  }
});

// --- Office macros are judged by content, not by extension ------------------

/** Minimal zip-shaped buffer whose central member name is `memberName`. */
function zipWithMember(memberName) {
  return Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    Buffer.from("stored-name-follows:"),
    Buffer.from(memberName, "latin1"),
    Buffer.alloc(32, 0),
  ]);
}

test("a macro-enabled document that really carries a macro is defused", () => {
  const bytes = zipWithMember("xl/vbaProject.bin");
  const verdict = applyAttachmentExtensionPolicy("sheet.xlsm", { bytes });
  assert.equal(verdict.fileName, "sheet.bin");
  assert.equal(verdict.reason, "macro");
  assert.equal(verdict.renamedFrom, ".xlsm");
});

test("a macro-enabled document without a macro keeps its name", () => {
  // Renaming this would break a perfectly ordinary document for no gain: the
  // whole point of judging content instead of extension.
  const bytes = zipWithMember("word/document.xml");
  const verdict = applyAttachmentExtensionPolicy("report.docm", { bytes });
  assert.equal(verdict.fileName, "report.docm");
  assert.equal(verdict.reason, "");
});

test("a macro project smuggled into an ordinary document extension is still caught", () => {
  const bytes = zipWithMember("word/vbaProject.bin");
  const verdict = applyAttachmentExtensionPolicy("invoice.docx", { bytes });
  assert.equal(verdict.fileName, "invoice.bin");
  assert.equal(verdict.reason, "macro");
});

test("a non-zip payload is never scanned as a macro container", () => {
  // The PK short-circuit keeps a 100 MB video from being byte-scanned.
  const verdict = applyAttachmentExtensionPolicy("clip.mp4", { bytes: Buffer.from("not a zip at all") });
  assert.equal(verdict.fileName, "clip.mp4");
  assert.equal(verdict.reason, "");
});

// ---------------------------------------------------------------------------
// Orchestration: what reaches the transport, and what lands on disk
//
// `request` is injected so these cases exercise the real candidate loop, the real
// policy gate, and the real renaming/persistence path without opening a socket.
// The transport itself is covered against a live local server in
// media-http-client.test.js.
// ---------------------------------------------------------------------------

function fakeTransport({ bytes = Buffer.from("ok"), contentType = "application/octet-stream", error = null } = {}) {
  const calls = [];
  const request = async (options) => {
    calls.push(options);
    if (error) throw error;
    return { bytes, contentType, status: 200 };
  };
  return { request, calls };
}

function listInbox(stateDir) {
  const inbox = path.join(stateDir, "inbox");
  return fs.existsSync(inbox) ? fs.readdirSync(inbox, { recursive: true }) : [];
}

function fileAttachment(overrides = {}) {
  return {
    kind: "file",
    fileName: "readme.txt",
    directUrls: [`${CDN}/download?encrypted_query_param=a`],
    mediaRef: { encryptType: 0 },
    ...overrides,
  };
}

test("an intranet URL never reaches the transport", async () => {
  const stateDir = stateDirFixture();
  const { request, calls } = fakeTransport({ bytes: Buffer.from("secret") });

  const result = await persistIncomingWeixinAttachments({
    stateDir,
    cdnBaseUrl: CDN,
    request,
    attachments: [fileAttachment({
      directUrls: ["http://169.254.169.254/latest/meta-data/iam/security-credentials/"],
    })],
  });

  assert.equal(calls.length, 0, "no request may be issued for an intranet URL");
  assert.equal(result.saved.length, 0);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].reason, /内网/);
  assert.deepEqual(listInbox(stateDir), [], "nothing may be written for a refused download");
});

test("a refused candidate does not poison the rest of the message", async () => {
  const stateDir = stateDirFixture();
  const { request, calls } = fakeTransport({
    contentType: "image/jpeg",
    bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  });

  const result = await persistIncomingWeixinAttachments({
    stateDir,
    cdnBaseUrl: CDN,
    request,
    attachments: [fileAttachment({
      kind: "image",
      fileName: "photo.jpg",
      directUrls: ["http://127.0.0.1:6379/", `${CDN}/download?encrypted_query_param=x`],
    })],
  });

  assert.equal(calls.length, 1, "only the allowed candidate is fetched");
  assert.equal(calls[0].url.origin, new URL(CDN).origin);
  assert.equal(result.saved.length, 1);
  assert.equal(result.failed.length, 0);
});

test("the normal encrypted_query_param path still works", async () => {
  const stateDir = stateDirFixture();
  const { request, calls } = fakeTransport({
    contentType: "application/pdf",
    bytes: Buffer.from("%PDF-1.7 fake"),
  });

  const result = await persistIncomingWeixinAttachments({
    stateDir,
    cdnBaseUrl: CDN,
    request,
    attachments: [fileAttachment({
      fileName: "notes.pdf",
      directUrls: [],
      mediaRef: { encryptQueryParam: "abc123", fileKey: "k1", encryptType: 0 },
    })],
  });

  assert.equal(result.saved.length, 1, result.failed[0]?.reason);
  assert.equal(result.saved[0].fileName, "notes.pdf");
  assert.equal(result.saved[0].renamedForSafety, false);
  assert.ok(calls[0].url.href.includes("encrypted_query_param=abc123"));
});

test("transport failures surface as plain language, never as codes or URLs", async () => {
  const cases = [
    { code: "MEDIA_PRIVATE_ADDRESS", expect: /内网/ },
    { code: "MEDIA_TIMEOUT", expect: /超时/ },
    { code: "MEDIA_TOO_LARGE", message: "附件超过大小上限（0.1 MB）", expect: /大小上限/ },
    { code: "MEDIA_REDIRECT", message: "附件的下载地址发生了重定向，已拒绝", expect: /重定向/ },
    { code: "MEDIA_HTTP_STATUS", message: "附件下载失败（HTTP 503）", expect: /HTTP 503/ },
  ];

  for (const item of cases) {
    const stateDir = stateDirFixture();
    const error = new Error(item.message || item.code);
    error.code = item.code;
    const { request } = fakeTransport({ error });

    const result = await persistIncomingWeixinAttachments({
      stateDir,
      cdnBaseUrl: CDN,
      request,
      attachments: [fileAttachment()],
    });

    assert.equal(result.saved.length, 0, `${item.code} must not save anything`);
    assert.equal(result.failed.length, 1);
    assert.match(result.failed[0].reason, item.expect, `${item.code} copy`);
    assert.doesNotMatch(result.failed[0].reason, /MEDIA_/, "error codes must not leak into the chat reply");
  }
});

test("an executable extension is defused and the original name is kept", async () => {
  const stateDir = stateDirFixture();
  const { request } = fakeTransport({ bytes: Buffer.from("plain text, not a PE") });

  const result = await persistIncomingWeixinAttachments({
    stateDir,
    cdnBaseUrl: CDN,
    request,
    attachments: [fileAttachment({ fileName: "report.pdf.exe" })],
  });

  assert.equal(result.saved.length, 1, result.failed[0]?.reason);
  const saved = result.saved[0];
  assert.equal(saved.fileName, "report.pdf.bin", "a double extension must not survive");
  assert.equal(saved.renamedForSafety, true);
  assert.equal(saved.renamedFrom, ".exe");
  assert.equal(saved.sourceFileName, "report.pdf.exe");
  assert.ok(fs.existsSync(saved.absolutePath), "the bytes are still delivered");
  assert.equal(fs.readFileSync(saved.absolutePath, "utf8"), "plain text, not a PE");
});

test("a native executable wearing a document extension is forced to .bin", async () => {
  const stateDir = stateDirFixture();
  // "MZ" header: this is a PE file no matter what the message calls it.
  const peBytes = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64, 0)]);
  const { request } = fakeTransport({ contentType: "image/png", bytes: peBytes });

  const result = await persistIncomingWeixinAttachments({
    stateDir,
    cdnBaseUrl: CDN,
    request,
    attachments: [fileAttachment({ kind: "image", fileName: "invoice.png" })],
  });

  assert.equal(result.saved.length, 1, result.failed[0]?.reason);
  assert.equal(result.saved[0].fileName, "invoice.bin");
  assert.equal(result.saved[0].renamedForSafety, true);
});

test("Windows device names cannot be used as a target file", async () => {
  const stateDir = stateDirFixture();
  const { request } = fakeTransport({ contentType: "text/plain", bytes: Buffer.from("hi") });

  const result = await persistIncomingWeixinAttachments({
    stateDir,
    cdnBaseUrl: CDN,
    request,
    attachments: [fileAttachment({ fileName: "CON.txt" })],
  });

  assert.equal(result.saved.length, 1, result.failed[0]?.reason);
  assert.equal(result.saved[0].fileName, "_CON.txt");
});
