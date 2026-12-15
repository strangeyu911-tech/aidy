// Compare the installed application payload against the clean checkout used for the build.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const asar = require("@electron/asar");
const [archive, version] = process.argv.slice(2);
const metadata = JSON.parse(asar.extractFile(archive, "package.json"));
assert.equal(metadata.version, version);
assert.equal(metadata.main, "src/desktop/main.js");
const roots = ["src", "bin", "native", "templates"];
const files = execFileSync("git", ["ls-files", "-z", "--", ...roots], { encoding: "utf8" })
  .split("\0").filter(Boolean);
const actual = asar.listPackage(archive).map(f => f.replaceAll("\\", "/").replace(/^\//, ""))
  .filter(f => roots.includes(f.split("/")[0]) && !asar.statFile(archive, path.normalize(f)).files);
assert.deepEqual(actual.sort(), files.sort(), "Packaged files differ from tracked sources");
for (const file of files) {
  const data = asar.extractFile(archive, path.normalize(file));
  assert.ok(data.equals(fs.readFileSync(file)), "Stale packaged file: " + file);
}
console.log("Verified application version", version, "and", files.length, "packaged source files");
