// Restart, shut down, sign out or lock, for the AIOS power recipe (the person said so and
// approved it). A fixed table: nothing from the network reaches the command line. /t 0 is not
// a forced restart: apps with unsaved work can still ask to save (Windows implies /f only for
// /t > 0). It starts after a delay, so the answer reaches AIOS before the computer goes down.
const path = require("node:path");

const POWER = {
  restart: ["shutdown.exe", ["/r", "/t", "0"]],
  shutdown: ["shutdown.exe", ["/s", "/t", "0"]],
  signout: ["shutdown.exe", ["/l"]],
  lock: ["rundll32.exe", ["user32.dll,LockWorkStation"]],
};

function power(
  action,
  {
    delayMs = 1500,
    spawn = require("node:child_process").spawn,
    root = process.env.SystemRoot || "C:\\Windows",
  } = {},
) {
  const run = Object.hasOwn(POWER, action) ? POWER[action] : null;
  if (!run)
    throw Error("Opensky only restarts, shuts down, signs out or locks.");
  const exe = path.win32.join(root, "System32", run[0]);
  setTimeout(() => {
    try {
      spawn(exe, run[1], { detached: true, stdio: "ignore" }).unref();
    } catch {}
  }, delayMs);
  return { exe, args: run[1] };
}
module.exports = { power, POWER };
