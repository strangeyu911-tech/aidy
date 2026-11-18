"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { shouldShowWindow, nextHiddenByUser } = require("../src/desktop/window-visibility.js");

test("OS activate must not resurrect a window the user minimized to tray", () => {
  assert.equal(shouldShowWindow({ hiddenByUser: true, source: "activate" }), false);
  assert.equal(shouldShowWindow({ hiddenByUser: true, source: "second-instance" }), false);
});

test("explicit open actions always reveal the window, even when hidden by user", () => {
  for (const source of ["tray-double-click", "tray-menu", "launch", "api"]) {
    assert.equal(shouldShowWindow({ hiddenByUser: true, source }), true, `${source} should open`);
  }
});

test("before the user hides it, all show requests are honoured", () => {
  for (const source of ["activate", "second-instance", "tray-menu", "launch"]) {
    assert.equal(shouldShowWindow({ hiddenByUser: false, source }), true, `${source} should open initially`);
  }
});

test("hidden flag is set on user hide and cleared on show", () => {
  assert.equal(nextHiddenByUser({ current: false, event: "hide-by-user" }), true);
  assert.equal(nextHiddenByUser({ current: true, event: "show" }), false);
  assert.equal(nextHiddenByUser({ current: true, event: "other" }), true);
  assert.equal(nextHiddenByUser({ current: false, event: "other" }), false);
});
