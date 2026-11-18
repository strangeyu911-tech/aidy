"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  BROKEN_LOGIC,
  FIXED_LOGIC,
  patchPortableUnpackLogic,
  classifyPortableImplementation,
} = require("../scripts/build-portable.js");

test("portable patch state is classified before touching node_modules", () => {
  assert.equal(classifyPortableImplementation(BROKEN_LOGIC), "broken");
  assert.equal(classifyPortableImplementation(FIXED_LOGIC), "patched");
  assert.equal(classifyPortableImplementation("const unrelated = 1;"), "unknown");
});

test("broken portable logic is patched into the fixed form", () => {
  const patched = patchPortableUnpackLogic(`// header\n${BROKEN_LOGIC}\n// footer`);
  assert.match(patched, /typeof unpackDirName === "string"/);
  assert.match(patched, /unpackDirName !== false/);
  assert.doesNotMatch(patched, /typeof unpackDirName === "string" \|\| !unpackDirName/);
  assert.equal(classifyPortableImplementation(patched), "patched");
});

test("an already-patched node_modules is not re-patched", () => {
  assert.throws(
    () => patchPortableUnpackLogic(FIXED_LOGIC),
    /Unsupported electron-builder portable implementation/,
  );
});

test("an unknown node_modules implementation is rejected", () => {
  assert.throws(
    () => patchPortableUnpackLogic("something else"),
    /Unsupported electron-builder portable implementation/,
  );
});
