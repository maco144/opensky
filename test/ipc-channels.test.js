// Every channel the settings page invokes must pass the preload allowlist and
// have a handler in main; a missing one returns undefined and the page hangs.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const read = (f) =>
  fs.readFileSync(path.join(__dirname, "..", "app", f), "utf8");
const used = new Set(
  [
    ...(read("setup.js") + read("bar.js")).matchAll(/sky\.invoke\("(\w+)"/g),
  ].map((m) => m[1]),
);
const preload = read("preload.js");
const main = read("main.js");

test("every invoked channel is allowed by preload and handled by main", () => {
  assert.ok(used.has("aiosStatus"));
  for (const name of used) {
    assert.ok(preload.includes('"' + name + '"'), name + " is not in preload");
    assert.ok(
      main.includes('ipcMain.handle("' + name + '"'),
      name + " has no handler in main",
    );
  }
});
