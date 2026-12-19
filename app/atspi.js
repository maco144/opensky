// The Linux control reader: atspi.py answers the same requests as uia.ps1, so the same class
// drives it and the same rules decide what leaves this computer (uia.js, clean).
const fs = require("node:fs");
const path = require("node:path");
const { Uia } = require("./uia");

class Atspi extends Uia {
  // The script as an argument, not a path: inside a packaged app it sits in app.asar. -I keeps
  // the folder Opensky started in, and Python settings meant for something else, out of it.
  command() {
    const env = { ...process.env };
    // An AppImage's own libraries are not for the system's Python.
    if (env.APPIMAGE) delete env.LD_LIBRARY_PATH;
    const system = "/usr/bin/python3"; // has the desktop's gi; one from a virtualenv does not
    return {
      file: fs.existsSync(system) ? system : "python3",
      args: [
        "-I",
        "-c",
        fs.readFileSync(path.join(__dirname, "atspi.py"), "utf8"),
      ],
      env,
    };
  }
  // Whether this computer can do it at all: "" or why not. Asked before Opensky tells AIOS so.
  async unavailable() {
    try {
      const hello = await this.start();
      if (hello?.ready === true) return "";
      this.close();
      return String(hello?.error || "The control reader did not start.").slice(
        0,
        200,
      );
    } catch {
      return "The control reader needs python3 with python3-gi.";
    }
  }
}
module.exports = { Atspi };
