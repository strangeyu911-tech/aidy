/**
 * Tests for the IPC trust boundary (P0-10).
 *
 * Before this existed, 28 `ipcMain.handle` channels accepted calls from any
 * renderer in the process: `desktop:restore-backup` could overwrite the state
 * directory, `desktop:open-record` could read an arbitrary path, and every
 * settings/profile channel could rewrite configuration. A navigation or an
 * injected frame inherited all of it.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  IPC_TRUST_ERRORS,
  assertTrustedIpcEvent,
  createTrustedHandle,
  hardenWindow,
} = require("../src/desktop/ipc-trust");

const RENDERER_URL = "file:///D:/app/resources/app.asar/src/desktop/renderer/index.html";

function makeWindow() {
  const webContents = { id: 1 };
  return { window: { webContents } };
}

function makeEvent({ sender, top = null, url = RENDERER_URL } = {}) {
  const frame = { url };
  frame.top = top || frame;
  return { sender, senderFrame: frame };
}

test("a well-formed call from the main window is allowed", () => {
  const { window } = makeWindow();
  const event = makeEvent({ sender: window.webContents });
  assert.doesNotThrow(() => assertTrustedIpcEvent(event, { mainWindow: window, rendererUrl: RENDERER_URL }));
});

test("a call from a different webContents is rejected", () => {
  const { window } = makeWindow();
  const event = makeEvent({ sender: { id: 999 } });
  assert.throws(
    () => assertTrustedIpcEvent(event, { mainWindow: window, rendererUrl: RENDERER_URL }),
    (error) => error.code === IPC_TRUST_ERRORS.sender,
  );
});

test("a call from a sub-frame is rejected", () => {
  const { window } = makeWindow();
  const parentFrame = { url: RENDERER_URL };
  parentFrame.top = parentFrame;
  const event = makeEvent({ sender: window.webContents, top: parentFrame });
  assert.throws(
    () => assertTrustedIpcEvent(event, { mainWindow: window, rendererUrl: RENDERER_URL }),
    (error) => error.code === IPC_TRUST_ERRORS.frame,
  );
});

test("a call from a navigated-away frame is rejected", () => {
  const { window } = makeWindow();
  const event = makeEvent({ sender: window.webContents, url: "https://evil.example/" });
  assert.throws(
    () => assertTrustedIpcEvent(event, { mainWindow: window, rendererUrl: RENDERER_URL }),
    (error) => error.code === IPC_TRUST_ERRORS.origin,
  );
});

test("a missing rendererUrl rejects everything instead of defaulting open", () => {
  const { window } = makeWindow();
  const event = makeEvent({ sender: window.webContents });
  assert.throws(
    () => assertTrustedIpcEvent(event, { mainWindow: window, rendererUrl: "" }),
    (error) => error.code === IPC_TRUST_ERRORS.origin,
  );
  assert.throws(
    () => assertTrustedIpcEvent(event, { mainWindow: null, rendererUrl: RENDERER_URL }),
    (error) => error.code === IPC_TRUST_ERRORS.sender,
  );
});

test("the wrapper refuses before the handler body runs", async () => {
  const { window } = makeWindow();
  const registered = new Map();
  const handle = createTrustedHandle({
    ipcMain: { handle: (channel, listener) => registered.set(channel, listener) },
    getMainWindow: () => window,
    rendererUrl: RENDERER_URL,
  });

  let calls = 0;
  handle("desktop:restore-backup", () => { calls += 1; return "done"; });

  const listener = registered.get("desktop:restore-backup");
  assert.ok(listener, "the channel must be registered");

  await assert.rejects(
    async () => listener(makeEvent({ sender: { id: 999 } })),
    (error) => error.code === IPC_TRUST_ERRORS.sender,
  );
  assert.equal(calls, 0, "the handler must not run for an untrusted sender");

  const result = await listener(makeEvent({ sender: window.webContents }));
  assert.equal(result, "done");
  assert.equal(calls, 1);
});

test("a trusted call forwards its arguments unchanged", async () => {
  const { window } = makeWindow();
  const registered = new Map();
  const handle = createTrustedHandle({
    ipcMain: { handle: (channel, listener) => registered.set(channel, listener) },
    getMainWindow: () => window,
    rendererUrl: RENDERER_URL,
  });
  handle("desktop:update-checkpoint", (event, id, patch) => ({ id, patch }));

  const event = makeEvent({ sender: window.webContents });
  const result = await registered.get("desktop:update-checkpoint")(event, "cp-1", { state: "skipped" });
  assert.deepEqual(result, { id: "cp-1", patch: { state: "skipped" } });
});

// ---------------------------------------------------------------------------
// Window hardening
// ---------------------------------------------------------------------------

function makeHardenableWindow() {
  const listeners = new Map();
  let windowOpenHandler = null;
  let permissionRequestHandler = null;
  let permissionCheckHandler = null;
  const denied = [];

  const webContents = {
    on: (name, fn) => listeners.set(name, fn),
    setWindowOpenHandler: (fn) => { windowOpenHandler = fn; },
  };
  const session = {
    setPermissionRequestHandler: (fn) => { permissionRequestHandler = fn; },
    setPermissionCheckHandler: (fn) => { permissionCheckHandler = fn; },
  };

  hardenWindow({
    window: { webContents },
    session,
    onDenied: (kind, detail) => denied.push({ kind, detail }),
  });

  return {
    denied,
    listeners,
    get windowOpenHandler() { return windowOpenHandler; },
    get permissionRequestHandler() { return permissionRequestHandler; },
    get permissionCheckHandler() { return permissionCheckHandler; },
  };
}

test("navigation and webview attachment are prevented", () => {
  const fake = makeHardenableWindow();
  const navigate = fake.listeners.get("will-navigate");
  const attach = fake.listeners.get("will-attach-webview");
  assert.equal(typeof navigate, "function");
  assert.equal(typeof attach, "function");

  let navigated = false;
  navigate({ preventDefault: () => { navigated = true; } }, "https://evil.example/");
  assert.equal(navigated, true);

  let attached = false;
  attach({ preventDefault: () => { attached = true; } });
  assert.equal(attached, true);
  assert.deepEqual(fake.denied.map((item) => item.kind), ["navigation", "webview"]);
});

test("popups are denied and every permission request is refused", () => {
  const fake = makeHardenableWindow();

  assert.deepEqual(fake.windowOpenHandler({ url: "https://evil.example/" }), { action: "deny" });

  let granted = null;
  fake.permissionRequestHandler({}, "media", (allowed) => { granted = allowed; });
  assert.equal(granted, false);

  assert.equal(fake.permissionCheckHandler({}, "media", {}), false);
  assert.equal(fake.permissionCheckHandler({}, "clipboard-read", {}), false);
});

// ---------------------------------------------------------------------------
// The structural guarantee: no channel may bypass the wrapper.
// ---------------------------------------------------------------------------

test("main.js registers every channel through the guarded wrapper", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src/desktop/main.js"), "utf8");
  const rawHandles = [...source.matchAll(/^\s*ipcMain\.handle\(/gm)];
  assert.deepEqual(
    rawHandles.map((match) => match[0].trim()),
    [],
    "a channel registered with ipcMain.handle() directly would skip assertTrustedIpcEvent",
  );

  const guardedHandles = [...source.matchAll(/^\s*(?:const\s+)?handle\(\s*"desktop:/gm)];
  assert.ok(guardedHandles.length >= 25, `expected the desktop channels to be wrapped, found ${guardedHandles.length}`);
});
