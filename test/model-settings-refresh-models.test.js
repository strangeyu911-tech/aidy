"use strict";

/**
 * Regressions for the "refresh models" flow found in live testing (2026-11-18):
 *
 *  1. Clicking "刷新模型" wiped the API Key the user had just typed. persistEditor
 *     had already stored it in the vault, so the key was not truly lost — but the
 *     UI gave no such hint, and on a failed refresh (bad key / network) the user
 *     was left staring at an empty password field with no way to check or fix it.
 *     "Refresh" is not "save credentials": it must not clear the key.
 *  2. API-provider catalog errors (INVALID_CREDENTIALS, MODEL_SERVICE_*) fell
 *     through as raw English messages or nothing at all, so a rejected DeepSeek
 *     key looked identical to "the button did nothing".
 *
 * renderer.js has no DOM-free seam for these helpers, so these are source-level
 * contract checks. They fail loudly if someone reintroduces either behaviour.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const RENDERER = fs.readFileSync(path.join(__dirname, "..", "src", "desktop", "renderer", "renderer.js"), "utf8");

/** Extracts a top-level `function NAME() { ... }` by brace matching. */
function functionBody(name) {
  const start = RENDERER.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist in renderer.js`);
  const brace = RENDERER.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < RENDERER.length; i += 1) {
    if (RENDERER[i] === "{") depth += 1;
    else if (RENDERER[i] === "}") {
      depth -= 1;
      if (depth === 0) return RENDERER.slice(brace, i + 1);
    }
  }
  assert.fail(`${name} has unbalanced braces`);
}

test("refreshing the model catalog never clears the API Key input", () => {
  const body = functionBody("refreshProfileModels");
  assert.equal(
    body.includes("clearSecretInputs"),
    false,
    "刷新模型 clears the secret inputs; the key the user just typed disappears with no explanation",
  );
  // It still persists the key so the catalog request is authenticated.
  assert.match(body, /persistEditor\(\{[^}]*includeSecrets:\s*true/);
});

test("saving a draft and closing the editor still clear the key", () => {
  // Guard against over-correcting: the legitimate "save / close" paths must
  // keep the 'stored, not shown again' behaviour. saveModelDraft assigns the
  // empty value inline; closeProfileEditor calls the helper.
  assert.match(functionBody("saveModelDraft"), /\$\("#profile-api-key"\)\.value\s*=\s*"";/);
  assert.match(functionBody("closeProfileEditor"), /clearSecretInputs\(\)/);
});

test("API-provider catalog errors get an actionable Chinese message", () => {
  const body = functionBody("friendlyUiError");
  for (const code of [
    "INVALID_CREDENTIALS",
    "QUOTA_EXHAUSTED",
    "RATE_LIMITED",
    "MODEL_SERVICE_TIMEOUT",
    "MODEL_SERVICE_UNAVAILABLE",
  ]) {
    assert.match(body, new RegExp(`code === "${code}"`), `${code} has no friendly message`);
  }
  assert.match(body, /MODEL_UNAVAILABLE/, "MODEL_UNAVAILABLE must be covered too");
});

test("refresh result label is not hard-coded to WorkBuddy for API providers", () => {
  const body = functionBody("refreshProfileModels");
  assert.match(body, /providerLabel\(/, "success message must use the selected provider's name");
  assert.equal(
    /已从\s*WorkBuddy\s*获取/.test(body),
    false,
    "hard-coded 'WorkBuddy' label is wrong for DeepSeek and other API providers",
  );
});
