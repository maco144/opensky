// Clicking, typing and looking on the AIOS desktop, when it started Opensky for that
// (aios-compositor --hands). It gives Opensky a key on its standard input, good for one use;
// every other program there is refused. What linux.js does through wtype and grim on Hyprland.
//
// The desktop itself keeps the person first: nothing happens while they hold a key or a button,
// and typing stops before a key of theirs reaches an app.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const { chord, linux } = require("./linux");

const ANSWER_MS = 15000; // an old laptop at its busiest; a desktop that closes ends it at once
const TYPE_MS = 60000;
const TAP_MS = 60;
const UP_MS = 1500;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// The key, once: whatever Opensky starts must not find it.
function givenKey(env = process.env, read = () => fs.readFileSync(0, "utf8")) {
  const given = env.AIOS_HANDS === "stdin" && env.AIOS_DESKTOP;
  delete env.AIOS_HANDS;
  if (!given) return null;
  try {
    return read().trim() || null;
  } catch {
    return null;
  }
}

// Chromium browsers hand an address to the copy already running on the same profile.
const CHROMIUM =
  /^(chrome|chromium|chromium-browse|brave|brave-browser|msedge|vivaldi|vivaldi-bin|opera)$/;
// How to open an address in the browser that is process `pid`, or null when it is none of these.
function inBrowser(pid, url, proc = "/proc") {
  try {
    const exe = fs.readlinkSync(`${proc}/${pid}/exe`);
    if (!CHROMIUM.test(exe.split("/").pop())) return null;
    // Chrome writes its own command line over with spaces for the zeros.
    const line = fs
      .readFileSync(`${proc}/${pid}/cmdline`, "utf8")
      .replace(/\0/g, " ");
    const profile = line.match(
      /--user-data-dir=.+?(?=\s+--|\s+[a-z]+:|\s*$)/,
    )?.[0];
    return { file: exe, args: [...(profile ? [profile] : []), url] };
  } catch {
    return null;
  }
}

// One to start when none is open. Its own profile: a copy already running on the usual one may be
// on another desktop, and would open the address there.
const BROWSERS = [
  "google-chrome",
  "google-chrome-stable",
  "brave-browser",
  "brave",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
];
function newBrowser(url, profile, dirs = process.env.PATH) {
  for (const name of BROWSERS)
    for (const dir of (dirs || "").split(":")) {
      // WSL puts the Windows folders on the path too.
      if (!dir.startsWith("/") || dir.startsWith("/mnt/")) continue;
      const file = dir + "/" + name;
      if (!fs.existsSync(file)) continue;
      const args = [
        "--ozone-platform=wayland",
        "--force-renderer-accessibility",
        "--no-first-run",
        "--user-data-dir=" + profile,
        url,
      ];
      return { file, args };
    }
  return null;
}

// "Control+Space", as Electron writes it.
const combo = (name) => chord(name.replace(/control/i, "ctrl"));

class Hands {
  constructor(key, file = process.env.AIOS_DESKTOP, pid = process.pid) {
    this.direct = this.hands = true;
    this.launch = linux({}).launch;
    this.waiting = new Map();
    this.next = 0;
    this.parts = [];
    this.have = this.need = 0;
    this.table = null;
    this.tapped = 0;
    this.wanted = new Map(); // accelerator -> what to do
    this.lists = new Map(); // asked for, not yet answered
    this.down = new Map(); // keys of ours that are down, and who wants to know when they are up
    this.told = []; // the ones the desktop has, in the order it has them
    this.socket = net.connect(file);
    this.socket.on("data", (d) => this.receive(d));
    this.socket.on("error", () => {}); // close follows
    this.socket.on("close", () => {
      this.gone = true;
      for (const up of this.down.values()) up();
      this.down.clear();
      for (const w of this.waiting.values()) w(null);
    });
    // No limit: the key works once, so giving up here would be for good, and on an old laptop
    // Opensky's own start keeps it from reading the answer for longer than any other takes.
    const me = { op: "hands", key, pid };
    const names = { top: ["Opensky"], over: ["Opensky Overlay"] };
    this.ready = this.ask({ ...me, ...names }, null).then(
      () => void this.socket.write('{"op":"watch"}\n'),
    );
    this.ready.catch(() => {});
    // In place of Electron's, which Wayland gives no keys.
    this.keys = {
      // `up`, on a desktop that says so, when the key is up again. `fn` is told whether it will be.
      register: (name, fn, up) => {
        this.wanted.set(name, { fn, up });
        this.tellKeys();
        return true;
      },
      unregister: (name) => this.wanted.delete(name) && this.tellKeys(),
      unregisterAll: () => {
        this.wanted.clear();
        this.tellKeys();
      },
      isRegistered: (name) => this.wanted.has(name),
    };
  }

  // Lines of JSON, and after one that has `bytes`, that many of a picture.
  receive(data) {
    this.parts.push(data);
    this.have = this.have + data.length;
    if (this.have < this.need) return; // a picture is joined once, not at every piece
    const heard = Buffer.concat(this.parts);
    let at = 0;
    for (;;) {
      this.need = 0;
      const end = heard.indexOf(10, at);
      if (end < 0) break;
      let msg;
      try {
        msg = JSON.parse(heard.toString("utf8", at, end));
      } catch {
        at = end + 1;
        continue;
      }
      const after = end + 1 + (msg.bytes || 0);
      if (after > heard.length) {
        this.need = after - at;
        break;
      }
      if (msg.bytes) msg.data = heard.subarray(end + 1, after);
      at = after;
      this.take(msg);
    }
    this.parts = [heard.subarray(at)];
    this.have = heard.length - at;
  }
  take(msg) {
    if (msg.n !== undefined) {
      const list = this.lists.get(msg.n);
      this.lists.delete(msg.n);
      // Now, not when a promise gets round to it: a press may be the next line.
      if (list && msg.ok) this.told = list;
      return this.waiting.get(msg.n)?.(msg);
    }
    if (msg.key !== undefined) {
      const one = this.wanted.get(this.told[msg.key]);
      if (one?.up && msg.down !== undefined) this.down.set(msg.down, one.up);
      return void one?.fn(msg.down !== undefined);
    }
    if (msg.up !== undefined) {
      const up = this.down.get(msg.up);
      this.down.delete(msg.up);
      return void up?.();
    }
    if (!msg.displays) return;
    if (msg.held || this.table?.held) this.tapped = Date.now();
    this.table = msg;
  }
  ask(what, ms = ANSWER_MS) {
    return new Promise((resolve, reject) => {
      if (this.gone) return reject(Error("The AIOS desktop has closed."));
      const n = ++this.next;
      const done = (answer) => {
        clearTimeout(timer);
        this.waiting.delete(n);
        if (answer?.ok) return resolve(answer);
        const why = answer?.error || "The AIOS desktop did not answer.";
        reject(
          Error(
            answer?.taken ? "Paused · You took control (" + why + ")" : why,
          ),
        );
      };
      const timer = ms && setTimeout(done, ms);
      this.waiting.set(n, done);
      this.socket.write(JSON.stringify({ ...what, n }) + "\n");
    });
  }
  // Keys pressed until the answer comes are still of the list before.
  tellKeys() {
    const names = [...this.wanted.keys()];
    this.ask({ op: "keys", keys: names.map(combo) }).catch(() => {});
    this.lists.set(this.next, names);
  }

  // A quick tap may be over before anyone asks.
  typing() {
    return !!this.table?.held || Date.now() - this.tapped < TAP_MS;
  }
  async monitor() {
    await this.ready;
    for (let i = 0; !this.table && !this.gone && i < ANSWER_MS / 50; i++)
      await pause(50);
    if (!this.table) throw Error("The AIOS desktop did not answer.");
    const { x, y, width, height } = this.table.displays[0];
    return { name: "AIOS", x, y, width, height };
  }
  async screenshot() {
    const { width, height, data } = await this.ask({ op: "look" });
    return { width, height, data };
  }
  async view() {
    const { front, windows } = await this.ask({ op: "view" });
    return { front, windows };
  }
  async cursor() {
    const { x, y } = await this.ask({ op: "pointer" });
    return { x, y };
  }
  // Where the person's own pointer is, wherever AIOS clicked last.
  async theirs() {
    const { x, y } = await this.ask({ op: "pointer", theirs: true });
    return { x, y };
  }
  // The keyboard: for the bar, and back to the window that had it.
  grab() {
    return this.ask({ op: "keyboard", to: "mine" });
  }
  // The bar is the lowest `height` of its window. Says no on a desktop from before this.
  bar(height) {
    return this.ask({ op: "bar", height: Math.round(height) }).then(
      () => true,
      () => false,
    );
  }
  // The Enter that sent a command is still down when it gets here: nothing runs until it is up.
  async release() {
    await this.ask({ op: "keyboard", to: "back" });
    const until = Date.now() + UP_MS;
    while (this.typing() && Date.now() < until) await pause(10);
  }
  // On Wayland only the app with the keyboard may fill the clipboard.
  async holdingKeyboard(work, held) {
    await this.ask({ op: "keyboard", to: "mine" });
    try {
      const until = Date.now() + UP_MS;
      while (!held() && Date.now() < until) await pause(10);
      if (!held()) throw Error("Show the Opensky bar to copy a screenshot.");
      await work();
      await pause(50); // the desktop has to hear of it before the keyboard goes back
    } finally {
      await this.release();
    }
  }
  // A new tab in the browser open on this desktop, in front. The default browser may be on another
  // one: on WSL it is often the Windows one. With none open here, one is started, on `profile`.
  async openUrl(
    url,
    profile,
    { run = spawn, how = inBrowser, fresh = newBrowser } = {},
  ) {
    const start = (open) => {
      const child = run(open.file, open.args, {
        detached: true,
        stdio: "ignore",
      });
      child.on("error", () => {}); // the kernel looks whether the page came up
      child.unref();
    };
    for (const w of this.table?.windows ?? []) {
      const open = how(w.pid, url);
      if (!open) continue;
      // As any program may ask; only what the hands do is numbered.
      const mode = w.mode === "hidden" ? "floating" : w.mode;
      const front = { op: "arrange", id: w.id, mode, front: true };
      this.socket.write(JSON.stringify(front) + "\n");
      return start(open);
    }
    const open = fresh(url, profile);
    if (!open)
      throw Error(
        "No browser to open it in: install Chrome, Brave or Chromium.",
      );
    start(open);
  }
  // Open windows named like `name` (AIOS switch_to and close_window), from the desktop's own table.
  // Not Opensky's: it is never what the person means. `process` as Windows names it: Brave, not
  // brave-browser.
  windowsNamed(name) {
    const want = String(name).trim().toLowerCase();
    if (!want) return [];
    return (this.table?.windows ?? [])
      .filter((w) => w.pid !== process.pid && !w.dialog)
      .map((w) => {
        const app = String(w.app || "")
          .split(".")
          .pop()
          .toLowerCase();
        const proc = app.replace(/-browser(?:-stable|-beta|-nightly)?$/, "");
        const title = String(w.title || "");
        const front = title.replace(/ - [^-]+$/, "").toLowerCase();
        return {
          id: String(w.id),
          title,
          process: proc,
          tab: null,
          exact: want === front || want === proc,
        };
      })
      .filter(
        (w) => w.title.toLowerCase().includes(want) || w.process.includes(want),
      );
  }
  // Before the others and with the keyboard, as a click on it would; an older desktop only raises it.
  async focusWindow(id) {
    const w = (this.table?.windows ?? []).find(
      (w) => String(w.id) === String(id),
    );
    if (!w) throw Error("That window is gone.");
    const fronted = await this.ask({ op: "front", id: w.id }).then(
      () => true,
      (e) => {
        if (!/unknown variant/.test(e.message)) throw e;
        return false;
      },
    );
    if (fronted) return;
    const mode = w.mode === "hidden" ? "floating" : w.mode;
    this.socket.write(
      JSON.stringify({ op: "arrange", id: w.id, mode, front: true }) + "\n",
    );
  }
  move({ x, y }) {
    return this.ask({ op: "move", x, y });
  }
  click({ x, y }, button, count) {
    return this.ask({ op: "click", x, y, button, count });
  }
  async scroll(dy, at) {
    if (dy)
      await this.ask({
        op: "scroll",
        dy: Math.round(dy),
        ...(at ? { x: at.x, y: at.y } : {}),
      });
  }
  async press(value) {
    await this.ask({ op: "press", ...chord(value) });
  }
  async type(text) {
    await this.ask({ op: "type", text }, TYPE_MS);
  }
}
module.exports = { Hands, givenKey, inBrowser, newBrowser };
