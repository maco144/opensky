// Windows UI Automation, read only: the window in front, the focused control and,
// when asked, named controls with their positions (0-1000 on the primary screen).
// One PowerShell helper stays running (about 0.5 s to start, 10-160 ms a reading).
// Text never leaves it: asked whether the focused control holds some text, it
// answers yes or no, with the length. Password fields report nothing.
const fs = require("node:fs");
const path = require("node:path");
const { spawn: spawnProcess } = require("node:child_process");

const script = () => fs.readFileSync(path.join(__dirname, "uia.ps1"), "utf8");

class Uia {
  constructor(spawn = spawnProcess, timeout = 3000) {
    this.spawn = spawn;
    this.timeout = timeout;
    this.child = null;
    this.waiting = [];
    this.buffer = "";
    this.ready = null;
    this.id = 0;
  }
  start() {
    if (this.ready) return this.ready;
    // An encoded command, not -File: inside a packaged app the script sits in app.asar.
    const encoded = Buffer.from(script(), "utf16le").toString("base64");
    const child = this.spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encoded,
      ],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
    this.child = child;
    this.ready = new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject, ready: true });
    });
    // A streaming UTF-8 decoder: a character split across two chunks stays whole.
    child.stdout.setEncoding?.("utf8");
    child.stdout.on("data", (data) => this.receive(String(data)));
    const gone = () => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = null;
      for (const w of this.waiting.splice(0))
        w.reject(Error("UI Automation stopped."));
    };
    child.on("exit", gone);
    child.on("error", gone);
    return this.ready;
  }
  receive(data) {
    this.buffer += data;
    let i;
    while ((i = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, i).trim();
      this.buffer = this.buffer.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const w = this.waiting.shift();
      if (w) w.resolve(msg);
    }
  }
  async snapshot({ controls = 0, expect = "", find = "" } = {}) {
    const answer = await this.ask({
      controls: Math.max(0, Math.min(60, controls | 0)),
      expect: typeof expect === "string" ? expect.slice(0, 5000) : "",
      find: typeof find === "string" ? find.slice(0, 120) : "",
    });
    if (answer.error) throw Error(answer.error);
    return clean(answer);
  }
  // The web page in front as text (AIOS read_page): {title, url, process, text, truncated}.
  async page({ maxChars = 12000 } = {}) {
    const max = Math.max(500, Math.min(12000, maxChars | 0));
    const answer = await this.ask({ op: "page", max });
    if (answer.error) throw Error(String(answer.error).slice(0, 200));
    return cleanPage(answer.page, max);
  }
  async ask(fields) {
    await this.start();
    const request = { id: ++this.id, ...fields };
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      this.waiting.push(entry);
      this.child.stdin.write(JSON.stringify(request) + "\n");
      setTimeout(() => {
        if (!this.waiting.includes(entry)) return;
        // A reading that hangs (a busy app) would leave every later answer one behind.
        this.waiting.splice(this.waiting.indexOf(entry), 1);
        reject(Error("UI Automation did not answer."));
        this.close();
      }, this.timeout);
    });
  }
  close() {
    const child = this.child;
    this.child = null;
    this.ready = null;
    for (const w of this.waiting.splice(0))
      w.reject(Error("UI Automation stopped."));
    try {
      child?.kill();
    } catch {}
  }
}

const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
const int = (v) => (Number.isFinite(v) ? Math.round(v) : null);
function cleanPage(p, max) {
  if (!p || typeof p !== "object") throw Error("The page could not be read.");
  const text = str(p.text, max)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    title: str(p.title, 300),
    url: str(p.url, 2000),
    process: str(p.process, 40),
    text,
    truncated: p.truncated === true,
  };
}
// Only the fields the kernel uses, typed and capped.
function clean(a) {
  const f = a.focused;
  return {
    foreground: {
      title: str(a.foreground?.title, 200),
      process: str(a.foreground?.process, 80),
    },
    focused:
      f && typeof f === "object"
        ? {
            type: str(f.type, 40),
            name: f.password ? "" : str(f.name, 120),
            password: f.password === true,
            ...(Number.isInteger(f.length) ? { length: f.length } : {}),
            ...(typeof f.contains === "boolean"
              ? { contains: f.contains }
              : {}),
          }
        : null,
    ...(Array.isArray(a.matches)
      ? {
          matches: a.matches
            .slice(0, 10)
            .map((c) => ({
              type: str(c.type, 40),
              name: str(c.name, 80),
              enabled: c.enabled !== false,
              exact: c.exact === true,
              x: int(c.x),
              y: int(c.y),
              w: int(c.w),
              h: int(c.h),
            }))
            .filter(
              (c) =>
                c.name &&
                [c.x, c.y, c.w, c.h].every(
                  (v) => v !== null && v >= 0 && v <= 1000,
                ),
            ),
        }
      : {}),
    controls: (Array.isArray(a.controls) ? a.controls : [])
      .slice(0, 60)
      .map((c) => ({
        type: str(c.type, 40),
        name: str(c.name, 80),
        x: int(c.x),
        y: int(c.y),
        w: int(c.w),
        h: int(c.h),
      }))
      .filter(
        (c) =>
          c.name &&
          [c.x, c.y, c.w, c.h].every((v) => v !== null && v >= 0 && v <= 1000),
      ),
  };
}

module.exports = { Uia, clean };
