/**
 * Tests for the bridge entry point's fatal-error format.
 *
 * This looks like a formatting test and is really a contract test: the desktop
 * supervisor classifies a crashed bridge by scanning stderr for a code. Printing
 * only `error.message` dropped every code on the floor, so
 * `CREDENTIAL_UNAVAILABLE` (unreadable credential, must not retry) arrived as an
 * anonymous crash and burned the three-restart budget.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

// Explicit extension: `bin/cyberboss` (no extension) is the POSIX wrapper script.
const { formatFatalError } = require("../bin/cyberboss.js");

test("a classified failure reaches stderr with its code", () => {
  const error = Object.assign(new Error("The CodeBuddy gateway could not read the signed-in account."), {
    code: "CREDENTIAL_UNAVAILABLE",
  });
  const line = formatFatalError(error);
  assert.match(line, /^\[cyberboss\] /);
  assert.match(line, /\[CREDENTIAL_UNAVAILABLE\]$/, "the supervisor matches on this");
});

test("a message that already names its code is not decorated twice", () => {
  // src/core/app.js builds this one by hand; two brackets would still match, but
  // they read like a bug in the logs.
  const error = Object.assign(
    new Error("No active model profile is configured. [NO_ACTIVE_ENGINE]"),
    { code: "NO_ACTIVE_ENGINE" },
  );
  const line = formatFatalError(error);
  assert.equal((line.match(/\[NO_ACTIVE_ENGINE\]/g) || []).length, 1);
});

test("an uncoded failure and a non-Error value stay readable", () => {
  assert.equal(formatFatalError(new Error("boom")), "[cyberboss] boom");
  assert.equal(formatFatalError("boom"), "[cyberboss] boom");
  assert.equal(formatFatalError(Object.assign(new Error("x"), { code: "   " })), "[cyberboss] x");
});
