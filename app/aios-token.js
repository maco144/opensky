// The device token the AIOS node daemon already uses on this computer, if any
// (eudaimonia-local --token-file). Opensky reads it instead of asking again.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const candidates = () => [
  path.join(os.homedir(), ".config", "eudaimonia", "daemon.token"),
  path.join(os.homedir(), ".config", "eudaimonia", "node-token"),
];
function tokenFile() {
  for (const file of candidates()) {
    try {
      if (fs.statSync(file).isFile())
        return {
          label: "~/.config/eudaimonia/" + path.basename(file),
          read: () => fs.readFileSync(file, "utf8").trim(),
        };
    } catch {}
  }
  return null;
}
module.exports = { tokenFile };
