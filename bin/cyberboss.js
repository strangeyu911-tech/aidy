#!/usr/bin/env node

const { main } = require("../src/index");

/**
 * Format a fatal error for stderr in the one shape the desktop supervisor reads.
 *
 * `src/desktop/runtime-supervisor.js` decides whether a failure is retryable by
 * scanning these lines for a code (`WECHAT_SESSION_EXPIRED`,
 * `CREDENTIAL_UNAVAILABLE`, …). Printing the message alone therefore silently
 * downgrades every classified failure to "crashed for unknown reasons, restart
 * it" — which is how an unreadable credential used to burn the restart budget
 * and surface as "kept exiting 3 times".
 *
 * The `[CODE]` suffix is idempotent: a few call sites already append it by hand,
 * and printing it twice would be noise.
 */
function formatFatalError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error?.code === "string" ? error.code.trim() : "";
  if (!code || message.includes(`[${code}]`)) {
    return `[cyberboss] ${message}`;
  }
  return `[cyberboss] ${message} [${code}]`;
}

function reportFatalError(error) {
  console.error(formatFatalError(error));
  process.exitCode = 1;
  // A fatal error must still end the process. The desktop supervisor only learns
  // about failures from the child `exit` event, so a bridge that has finished its
  // work but keeps the event loop alive — a leftover listening socket, a handle
  // nobody closed — is indistinguishable from a healthy one: the control center
  // keeps reporting "connected" while nothing polls WeChat. `process.exitCode`
  // alone cannot help while the loop is still held. Give stdout a moment to flush,
  // then leave regardless of what is keeping the process up.
  const exitGuard = setTimeout(() => process.exit(1), 3_000);
  exitGuard.unref();
}

if (require.main === module) {
  main().catch(reportFatalError);
}

module.exports = { formatFatalError, reportFatalError };
