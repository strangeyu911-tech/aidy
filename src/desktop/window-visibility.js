"use strict";

/**
 * Window-popup policy for the Aidy control center.
 *
 * Live bug (2026-11-18): after the user minimized Aidy to the tray, the window
 * kept popping back up by itself. The only code paths that can reveal the
 * window are `activate` (an OS-level event that Windows fires on taskbar /
 * app-switch interactions, copied here from the macOS convention) and
 * `second-instance`. `activate` must not override an explicit user decision to
 * hide the window: once the user has minimized to the tray, only an explicit
 * "open control center" action (tray menu / tray double-click / launching the
 * app again) should bring it back.
 *
 * Kept DOM/Electron-free so the policy is unit-testable.
 */

/** Sources that represent a deliberate user action to open the window. */
const EXPLICIT_OPEN_SOURCES = new Set(["tray-double-click", "tray-menu", "launch", "api"]);

/**
 * Decide whether an external show request should reveal the window.
 *
 * @param {object} args
 * @param {boolean} args.hiddenByUser  - true after the user closed/minimized to tray
 * @param {string} args.source          - one of: activate | second-instance |
 *                                        tray-double-click | tray-menu | launch | api
 * @returns {boolean}
 */
function shouldShowWindow({ hiddenByUser = false, source = "" } = {}) {
  // The user explicitly hid the window. Only an explicit open action wins;
  // OS-level `activate` and `second-instance` noise must not resurrect it.
  if (hiddenByUser && !EXPLICIT_OPEN_SOURCES.has(source)) return false;
  return true;
}

/**
 * Update the "user hid the window" flag for a lifecycle event.
 *
 * @param {object} args
 * @param {boolean} args.current       - current flag value
 * @param {string} args.event          - hide-by-user | show
 * @returns {boolean} next flag value
 */
function nextHiddenByUser({ current = false, event = "" } = {}) {
  if (event === "hide-by-user") return true;
  if (event === "show") return false;
  return current;
}

module.exports = {
  EXPLICIT_OPEN_SOURCES,
  shouldShowWindow,
  nextHiddenByUser,
};
