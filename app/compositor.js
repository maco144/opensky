// The open windows of the AIOS desktop on Linux, and moving them: what arrange.js is for Windows
// (surfaces.js sends both to AIOS). aios-compositor answers on a socket only you can open, a
// line of JSON each way, and says by itself when something changes.
//
// It can move, hide and raise windows. It has no way to type, click, close or look inside one,
// and never moves the keyboard from a window that has it.
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { GONE, PRIVATE } = require("./window-rules");

const AGAIN_MS = 2000;
const ANSWER_MS = 15000; // as in hands.js
const SETTLE_MS = 1000;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// What people call the app, where that is not in its id.
const APPS = {
  "google-chrome": "Chrome",
  "org.gnome.nautilus": "Files",
  "org.gnome.texteditor": "Text Editor",
  "org.gnome.ptyxis": "Terminal",
  "org.gnome.terminal-server": "Terminal",
  code: "VS Code",
  foot: "Terminal",
};
// "brave-browser" is Brave, "org.gnome.Calculator" Calculator.
function appName(id) {
  const known = APPS[id.toLowerCase()];
  if (known) return known;
  const last = /^[\w-]+(\.[\w-]+){2,}$/.test(id) ? id.split(".").pop() : id;
  const name = last
    .replace(/\.(?:py|exe|bin)$/i, "")
    .replace(/[-_]browser$/i, "");
  return (name.charAt(0).toUpperCase() + name.slice(1)).slice(0, 60) || "App";
}

// The desktop Opensky runs in, or one running beside it: newest first.
function sockets(env = process.env) {
  if (env.AIOS_DESKTOP) return [env.AIOS_DESKTOP];
  if (!env.XDG_RUNTIME_DIR) return [];
  const dir = path.join(env.XDG_RUNTIME_DIR, "aios-desktop");
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".sock"))
      .map((f) => path.join(dir, f))
      .map((f) => [f, fs.statSync(f).mtimeMs])
      .sort((a, b) => b[1] - a[1])
      .map(([f]) => f);
  } catch {
    return [];
  }
}

class Compositor {
  // up(), down(): the desktop came, went.
  constructor({ up, down } = {}, find = sockets, pid = process.pid) {
    Object.assign(this, { find, pid });
    this.up = up || (() => {});
    this.down = down || (() => {});
    this.run = 0;
    this.table = null;
    this.waiting = [];
  }
  start() {
    this.on = true;
    this.connect(this.find());
  }
  stop() {
    this.on = false;
    clearTimeout(this.again);
    this.socket?.destroy();
  }
  connect([file, ...rest]) {
    if (!this.on) return;
    const later = () => {
      this.again = setTimeout(() => this.connect(this.find()), AGAIN_MS);
      this.again.unref?.();
    };
    if (!file) return later();
    const socket = (this.socket = net.connect(file));
    let heard = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write('{"op":"watch"}\n'));
    socket.on("data", (text) => {
      heard += text;
      const lines = heard.split("\n");
      heard = lines.pop();
      for (const l of lines) this.receive(l);
    });
    socket.on("error", () => {}); // close follows
    socket.on("close", () => {
      const was = this.table;
      this.table = null;
      for (const w of this.waiting.splice(0)) w(null);
      if (was) this.down();
      // One that a desktop left behind when it was killed: try the next.
      if (!was && rest.length) this.connect(rest);
      else if (this.on) later();
    });
  }
  receive(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!Array.isArray(msg.windows)) return this.waiting.shift()?.(msg);
    const first = !this.table;
    // Ids start again with each desktop, so one of an earlier desktop must not fit this one.
    if (first) this.run++;
    this.table = msg;
    if (first) this.up();
  }
  now() {
    if (!this.table) throw Error("The AIOS desktop is not running.");
    return this.table;
  }
  displays() {
    return this.now().displays;
  }
  held() {
    return this.now().held;
  }
  row(hwnd) {
    const [run, id] = hwnd.split(":").map(Number);
    return run === this.run && this.now().windows.find((w) => w.id === id);
  }
  // Front to back, as arrange.js lists them: not dialogs, not Opensky's own.
  list() {
    return this.now()
      .windows.filter((w) => !w.dialog && w.title && w.pid !== this.pid)
      .slice(0, 60)
      .map((w) => ({
        hwnd: `${this.run}:${w.id}`,
        app: appName(w.app),
        title: PRIVATE.test(w.title) ? "" : w.title,
        mode: w.mode,
        x: w.x,
        y: w.y,
        width: w.width,
        height: w.height,
        front: w.front,
        ...(w.mode === "maximized" && w.seen ? { seen: w.seen } : {}),
      }));
  }
  ask(msg) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Answers come in order: after a lost one, none can be matched any more.
        this.socket.destroy();
        reject(Error("The AIOS desktop did not answer."));
      }, ANSWER_MS);
      this.waiting.push((answer) => {
        clearTimeout(timer);
        if (answer?.ok) resolve(answer);
        else reject(Error(answer?.error || "The AIOS desktop has closed."));
      });
      this.socket.write(JSON.stringify(msg) + "\n");
    });
  }
  // to: {mode, x?, y?, width?, height?, front?}. Done when its app has drawn itself at its new
  // size, or has taken too long to.
  async apply(hwnd, to) {
    const w = this.row(hwnd);
    if (!w) throw Error(GONE);
    const { mode, x, y, width, height, front } = to;
    const rect = [x, y, width, height].every(Number.isInteger)
      ? { x, y, width, height }
      : {};
    await this.ask({
      op: "arrange",
      id: w.id,
      mode,
      ...rect,
      front: front === true,
    });
    const end = Date.now() + SETTLE_MS;
    while (this.table && this.row(hwnd)?.settled === false && Date.now() < end)
      await pause(10);
  }
}

module.exports = { Compositor, appName, sockets };
