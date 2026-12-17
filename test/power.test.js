const test = require("node:test");
const assert = require("node:assert/strict");
const { power } = require("../app/power");

test("power runs only its own four commands, after the reply has gone", async () => {
  const ran = [];
  const spawn = (exe, args) => (ran.push([exe, ...args]), { unref() {} });
  const r = power("restart", { delayMs: 5, spawn, root: "C:\\Windows" });
  assert.deepEqual(
    r.args,
    ["/r", "/t", "0"],
    "/t 0: not forced, apps may ask to save",
  );
  assert.deepEqual(ran, [], "nothing runs before the delay");
  await new Promise((ok) => setTimeout(ok, 20));
  assert.deepEqual(ran, [
    ["C:\\Windows\\System32\\shutdown.exe", "/r", "/t", "0"],
  ]);
  for (const bad of ["format", "toString", "__proto__", "restart /f", ""])
    assert.throws(() => power(bad, { spawn }), /only restarts/);
  assert.equal(
    power("lock", { delayMs: 1, spawn }).exe.endsWith("rundll32.exe"),
    true,
  );
});
