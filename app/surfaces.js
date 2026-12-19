// "Let AIOS see and arrange my windows" (Windows, and the AIOS desktop on Linux; off until you
// tick it in Settings).
//
// A second, standing connection to your AIOS kernel. The one in aios.js exists only around a
// request and acts only during one; this one can do nothing but list this computer's open
// windows and move, hide, or raise them. It cannot click, type, read a window or see the screen.
//
// Wire (the local-node socket, as a device of its own):
//   → register {capabilities: {desktop_surfaces: true, runtime: "opensky", name}}
//   → desktop_surfaces {displays: [{id, primary, x, y, width, height}], surfaces: [{id, app, title,
//        mode, x, y, width, height, display, front}]}          when something changed
//   ← desktop_arrange {request_id, moves: [{id, mode, x?, y?, width?, height?, front?}]}
//   → desktop_arrange_result {request_id, ok, results: [{id, ok, error?}], displays, surfaces}
//        (no moves: a fresh look)
// Places are physical pixels of the whole desktop. Window handles stay here: an id means
// something only to this run of Opensky.
const os = require("node:os");
const crypto = require("node:crypto");
const WebSocket = require("ws");
const { socketUrl } = require("./aios");

const LOOK_MS = 1000;
const TITLE_MS = 5000; // a title that counts seconds must not become a message a second
const QUIET_MS = 400; // no key or button down for this long before anything moves
const BUSY_MS = 4000;
const MAX_MOVES = 60;
const MODES = ["floating", "maximized", "minimized"];
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const server = () =>
  (process.env.AIOS_URL || "https://eudaimonia.win").replace(/\/+$/, "");

class Surfaces {
  // arrange: app/arrange.js, or app/compositor.js on Linux. displays(): work areas in physical pixels. held(): a key or a
  // mouse button is down. state(text): what the tray says.
  constructor({ token, arrange, displays, held, state }, Socket = WebSocket) {
    Object.assign(this, { token, arrange, displays, held, Socket });
    this.state = state || (() => {});
    this.ids = new Map(); // hwnd -> id
    this.nodeId = "opensky-windows-" + crypto.randomBytes(6).toString("hex");
    this.retry = 0;
    this.queue = Promise.resolve();
  }
  start() {
    this.on = true;
    this.connect();
  }
  stop() {
    this.on = false;
    clearTimeout(this.again);
    clearInterval(this.timer);
    this.ws?.close();
    this.ws = null;
    this.state("");
  }
  connect() {
    if (!this.on) return;
    const ws = new this.Socket(socketUrl(server()), {
      handshakeTimeout: 10000,
      perMessageDeflate: false,
    });
    this.ws = ws;
    ws.on("open", () => {
      this.send({ type: "auth", token: this.token });
      this.send({
        type: "register",
        node_id: this.nodeId,
        capabilities: {
          desktop_surfaces: true,
          runtime: "opensky",
          name: os.hostname().slice(0, 64),
        },
      });
    });
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (this.ws === ws) this.receive(msg);
    });
    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.timer);
      if (!this.on) return;
      // A refused token stays refused: no point knocking until Settings are saved again.
      if (code === 4001) {
        this.on = false;
        return this.state("AIOS refused the device token");
      }
      this.state("");
      this.again = setTimeout(
        () => this.connect(),
        Math.min(60000, 2000 * 2 ** this.retry++),
      );
    });
    ws.on("error", () => {}); // close follows
  }
  send(msg) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
  }
  receive(msg) {
    if (msg.type === "ping") return this.send({ type: "pong" });
    if (msg.type === "registered") {
      this.retry = 0;
      this.sent = this.places = "";
      clearInterval(this.timer);
      this.timer = setInterval(() => this.report(), LOOK_MS);
      this.state("AIOS can see and arrange your windows");
      return this.report();
    }
    if (msg.type === "desktop_arrange")
      // One at a time, in order.
      this.queue = this.queue.then(() => this.arranged(msg)).catch(() => {});
  }
  look() {
    const displays = this.displays();
    const windows = this.arrange.list();
    const open = new Set(windows.map((w) => w.hwnd));
    for (const h of this.ids.keys()) if (!open.has(h)) this.ids.delete(h);
    const surfaces = windows.map(({ hwnd, seen, ...w }) => {
      if (!this.ids.has(hwnd))
        this.ids.set(hwnd, "w-" + crypto.randomBytes(6).toString("hex"));
      return {
        id: this.ids.get(hwnd),
        ...w,
        display: displayOf(seen || w, displays),
      };
    });
    return { displays, surfaces };
  }
  report() {
    let now;
    try {
      now = this.look();
    } catch {
      return; // the next look, a second from now, may do better
    }
    const all = JSON.stringify(now);
    if (all === this.sent) return;
    const places = JSON.stringify([
      now.displays,
      now.surfaces.map(({ title, ...w }) => w),
    ]);
    if (places === this.places && Date.now() - this.at < TITLE_MS) return;
    this.sent = all;
    this.places = places;
    this.at = Date.now();
    this.send({ type: "desktop_surfaces", ...now });
  }
  // Wait for a moment with no key or button down; false if you keep working.
  async quiet() {
    const end = Date.now() + BUSY_MS;
    let since = Date.now();
    while (Date.now() - since < QUIET_MS) {
      if (this.held()) since = Date.now();
      if (Date.now() > end) return false;
      await pause(15);
    }
    return true;
  }
  async arranged(msg) {
    const results = [];
    let error;
    try {
      const moves = check(msg.moves);
      if (moves.length && !(await this.quiet()))
        throw Error("You are using the computer. Nothing was moved.");
      const hwnds = new Map([...this.ids].map(([h, id]) => [id, h]));
      for (const { id, ...to } of moves) {
        try {
          if (!this.on) throw Error("Turned off.");
          if (!hwnds.has(id)) throw Error("That window is gone.");
          await this.arrange.apply(hwnds.get(id), to);
          results.push({ id, ok: true });
        } catch (e) {
          results.push({ id, ok: false, error: String(e.message) });
          break; // AIOS puts the ones before it back
        }
      }
    } catch (e) {
      error = String(e.message);
    }
    let now = {};
    try {
      now = this.look();
    } catch (e) {
      error ??= String(e.message);
    }
    this.send({
      type: "desktop_arrange_result",
      request_id: msg.request_id,
      ok: !error && results.every((r) => r.ok),
      ...(error ? { error: error.slice(0, 200) } : {}),
      results,
      ...now,
    });
  }
}

// The kernel checked these already; this computer checks them again.
function check(moves) {
  if (!Array.isArray(moves) || moves.length > MAX_MOVES)
    throw Error("Not a list of moves.");
  return moves.map((m) => {
    const rect = ["x", "y", "width", "height"].map((k) => m?.[k]);
    const none = rect.every((v) => v === undefined);
    if (
      typeof m?.id !== "string" ||
      !MODES.includes(m.mode) ||
      !(
        none ||
        (rect.every((v) => Number.isInteger(v) && Math.abs(v) <= 100000) &&
          m.width > 0 &&
          m.height > 0)
      )
    )
      throw Error("Not a move this computer knows.");
    const [x, y, width, height] = rect;
    return {
      id: m.id,
      mode: m.mode,
      ...(none ? {} : { x, y, width, height }),
      front: m.front === true,
    };
  });
}

// The display most of the window is on, or the primary.
function displayOf(w, displays) {
  let best = displays.find((d) => d.primary) || displays[0];
  let most = 0;
  for (const d of displays) {
    const across = Math.min(w.x + w.width, d.x + d.width) - Math.max(w.x, d.x);
    const down = Math.min(w.y + w.height, d.y + d.height) - Math.max(w.y, d.y);
    if (across > 0 && down > 0 && across * down > most) {
      most = across * down;
      best = d;
    }
  }
  return best?.id;
}

module.exports = { Surfaces, displayOf };
