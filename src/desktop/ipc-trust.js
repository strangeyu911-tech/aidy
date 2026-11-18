/**
 * Trust boundary for every IPC call that reaches the desktop main process.
 *
 * The control center is a local file:// page with `contextIsolation: true`,
 * `sandbox: true` and `nodeIntegration: false`, which is the right starting
 * point. But the preload bridge exposes 30-odd `ipcMain.handle` channels, and
 * until this module existed none of them checked *who* was calling:
 *
 *   - `desktop:restore-backup` would overwrite the whole state directory,
 *   - `desktop:open-record` / `desktop:record-preview` would read an arbitrary
 *     absolute path,
 *   - `desktop:update-settings`, `desktop:set-persona-pack` and the model
 *     profile channels would rewrite configuration the user never touched.
 *
 * Any renderer that ended up in the window — an injected frame, a future
 * `window.open`, or a navigation to a remote page — inherited all of it. The
 * model-settings service already validated its own events; the rest did not, and
 * "the rest" is where the damage is.
 *
 * Three checks, all requiring an exact match rather than a prefix:
 *
 *   1. `event.sender` is the main window's `webContents` — not another window,
 *      not a devtools surface, not a webview.
 *   2. The sender frame is the top-level frame — an iframe cannot borrow the
 *      main frame's authority.
 *   3. The frame's URL is the renderer's own `file://` URL — a page that
 *      navigated elsewhere is refused even if it is still the same webContents.
 *
 * Failures throw with a stable `code` so the renderer can tell "you are not
 * allowed" apart from "the operation failed".
 */

const IPC_TRUST_ERRORS = Object.freeze({
  sender: "IPC_SENDER_REJECTED",
  frame: "IPC_FRAME_REJECTED",
  origin: "IPC_ORIGIN_REJECTED",
});

function ipcTrustError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Throws unless `event` comes from the trusted renderer of `mainWindow`.
 *
 * `rendererUrl` must be the exact `href` produced by `pathToFileURL` on the
 * renderer entry point — the same string the window was loaded from.
 */
function assertTrustedIpcEvent(event, { mainWindow, rendererUrl } = {}) {
  if (!mainWindow?.webContents || event?.sender !== mainWindow.webContents) {
    throw ipcTrustError(IPC_TRUST_ERRORS.sender, "IPC sender is not the Aidy window.");
  }
  if (!event.senderFrame || event.senderFrame.top !== event.senderFrame) {
    throw ipcTrustError(IPC_TRUST_ERRORS.frame, "IPC calls are allowed only from the top-level frame.");
  }
  if (!rendererUrl || event.senderFrame.url !== rendererUrl) {
    throw ipcTrustError(IPC_TRUST_ERRORS.origin, "IPC origin is not the Aidy renderer.");
  }
}

/**
 * Wraps `ipcMain.handle` so that every channel is gated by the same check.
 *
 * Returned function has the same signature as `ipcMain.handle`. Using one
 * wrapper instead of 28 copies of an `if` is deliberate: a missing copy is
 * invisible, a missing wrapper is not.
 */
function createTrustedHandle({ ipcMain, getMainWindow, rendererUrl }) {
  return function trustedHandle(channel, listener) {
    ipcMain.handle(channel, (event, ...args) => {
      assertTrustedIpcEvent(event, { mainWindow: getMainWindow(), rendererUrl });
      return listener(event, ...args);
    });
  };
}

/**
 * Navigation and permission guards for the control-center window.
 *
 * - `will-navigate` is denied outright: the window only ever shows its own
 *   `file://` page, so any navigation is either a bug or an attack.
 * - `will-attach-webview` is denied: no webviews, ever.
 * - Permission requests (camera, mic, notifications, clipboard, geolocation,
 *   …) are denied: nothing in this UI needs them, and a granted permission
 *   survives into whatever page is loaded next.
 */
function hardenWindow({ window, session, onDenied } = {}) {
  const webContents = window?.webContents;
  if (!webContents) return;

  webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    onDenied?.("navigation", url);
  });

  webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
    onDenied?.("webview", "");
  });

  // Already denied in createMainWindow, restated here so the guard is complete
  // in one place for anyone auditing the window.
  webContents.setWindowOpenHandler((details) => {
    onDenied?.("window-open", details?.url || "");
    return { action: "deny" };
  });

  if (session) {
    session.setPermissionRequestHandler((_contents, permission, callback) => {
      onDenied?.("permission", permission);
      callback(false);
    });
    session.setPermissionCheckHandler(() => false);
  }
}

module.exports = {
  IPC_TRUST_ERRORS,
  assertTrustedIpcEvent,
  createTrustedHandle,
  hardenWindow,
  ipcTrustError,
};
