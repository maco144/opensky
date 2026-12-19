// Clicking, typing and looking on the AIOS desktop, when it started Opensky for that
// (aios-compositor --hands). It gives Opensky a key on its standard input, good for one use;
// every other program there is refused. What linux.js does through wtype and grim on Hyprland.
//
// The desktop itself keeps the person first: nothing happens while they hold a key or a button,
// and typing stops before a key of theirs reaches an app.
const fs = require("node:fs");
const net = require("node:net");
const { chord, linux } = require("./linux");

const ANSWER_MS = 5000;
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
    this.told = []; // the ones the desktop has, in the order it has them
    this.socket = net.connect(file);
    this.socket.on("data", (d) => this.receive(d));
    this.socket.on("error", () => {}); // close follows
    this.socket.on("close", () => {
      this.gone = true;
      for (const w of this.waiting.values()) w(null);
    });
    this.ready = this.ask({
      op: "hands",
      key,
      pid,
      top: ["Opensky"],
      over: ["Opensky Overlay"],
    }).then(() => void this.socket.write('{"op":"watch"}\n'));
    this.ready.catch(() => {});
    // In place of Electron's, which Wayland gives no keys.
    this.keys = {
      register: (name, fn) => {
        this.wanted.set(name, fn);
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
    if (msg.key !== undefined)
      return void this.wanted.get(this.told[msg.key])?.();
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
      const timer = setTimeout(done, ms);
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
    if (!this.table) await pause(50);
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
module.exports = { Hands, givenKey };
