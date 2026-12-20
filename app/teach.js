// "Watch me": record one demonstration, for AIOS to turn into a routine (Windows).
// Its own helper process (teach.ps1), alive only between "watch me" and "done". It records
// which controls you press and what a field holds when you leave it. It does not log keys.
// Nothing goes to AIOS until "done"; a password never does, nor what you type in a box whose
// name says it is as private as one.
const { spawn: spawnProcess } = require("node:child_process");
const { loader } = require("./uia");

const LIMIT_MS = 15 * 60 * 1000;
const MAX_EVENTS = 300;
const PRIVATE =
  /pass\s*(?:word|code|phrase)|\bpin\b|\bcvv2?\b|\bcvc\b|security code|card number|\bssn\b|social security|one[- ]time|\botp\b|verification code|\b2fa\b|recovery|secret|api key|token|routing number|account number|iban/i;
const KINDS = [
  "window",
  "url",
  "click",
  "right_click",
  "fill",
  "enter",
  "password",
  "document",
  "shell",
  "missed",
];
const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");

// Only the fields AIOS uses, typed and capped.
function clean(e) {
  if (!e || !KINDS.includes(e.kind)) return null;
  const out = { kind: e.kind, t: Number.isFinite(e.t) ? Math.round(e.t) : 0 };
  for (const [key, max] of [
    ["process", 60],
    ["title", 200],
    ["url", 2000],
    ["type", 40],
    ["name", 120],
    ["text", 2001],
  ])
    if (typeof e[key] === "string") out[key] = str(e[key], max);
  for (const key of ["typable", "on", "twice", "late", "popup"])
    if (typeof e[key] === "boolean") out[key] = e[key];
  if (e.kind === "fill" && PRIVATE.test(out.name || ""))
    return { kind: "password", t: out.t };
  if (e.password === true) return { kind: "password", t: out.t };
  return out;
}

class Recorder {
  // changed(on): watching started or ended, for the sign on the screen.
  constructor({
    changed = () => {},
    pids = [process.pid],
    spawn = spawnProcess,
    limit = LIMIT_MS,
    wait = 5000,
  } = {}) {
    Object.assign(this, { changed, pids, spawn, limit, wait });
    this.child = null;
    this.events = [];
    this.full = false;
  }
  get recording() {
    return !!this.child;
  }
  status() {
    return { recording: this.recording, count: this.events.length };
  }
  async start() {
    this.cancel();
    const child = this.spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        Buffer.from(loader("teach.ps1"), "utf16le").toString("base64"),
      ],
      {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        env: { ...process.env, OPENSKY_PIDS: this.pids.join(",") },
      },
    );
    this.child = child;
    let buffer = "";
    this.ended = new Promise((resolve) => (this.end = resolve));
    const ready = new Promise((resolve, reject) => {
      const gone = () => {
        reject(Error("The recorder did not start."));
        if (this.child === child) this.off();
      };
      const timer = setTimeout(() => {
        child.kill();
        gone();
      }, this.wait * 3);
      child.stdin.on?.("error", () => {});
      child.stdout.setEncoding?.("utf8");
      child.stdout.on("data", (data) => {
        if (this.child !== child) return;
        buffer += data;
        let i;
        while ((i = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.ready) {
            clearTimeout(timer);
            resolve();
          } else if (msg.error) {
            clearTimeout(timer);
            reject(Error(str(msg.error, 200)));
          } else if (msg.end) this.end();
          else this.add(clean(msg));
        }
      });
      child.on("exit", () => (clearTimeout(timer), gone()));
      child.on("error", () => (clearTimeout(timer), gone()));
    });
    try {
      await ready;
    } catch (e) {
      if (this.child === child) this.cancel();
      throw e;
    }
    if (this.child !== child) throw Error("Watching was stopped.");
    // Forgotten: it stops by itself, and what it saw waits for "done".
    this.timer = setTimeout(() => this.finish(), this.limit);
    this.changed(true);
  }
  add(event) {
    if (!event) return;
    if (this.events.length < MAX_EVENTS) this.events.push(event);
    else this.full = true;
  }
  // Ask the helper for its last field, then let it go.
  async finish() {
    const child = this.child;
    if (!child) return;
    let timer;
    try {
      child.stdin.write("stop\n");
      await Promise.race([
        this.ended,
        new Promise((resolve) => (timer = setTimeout(resolve, this.wait))),
      ]);
    } catch {}
    clearTimeout(timer);
    if (this.child === child) this.off();
  }
  async stop() {
    await this.finish();
    const answer = { events: this.events, full: this.full };
    this.events = [];
    this.full = false;
    return answer;
  }
  cancel() {
    this.off();
    this.events = [];
    this.full = false;
  }
  off() {
    const child = this.child;
    this.child = null;
    clearTimeout(this.timer);
    this.end?.();
    if (!child) return;
    try {
      child.kill();
    } catch {}
    this.changed(false);
  }
}

module.exports = { Recorder, clean };
