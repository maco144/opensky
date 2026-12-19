// The open windows of this Windows desktop, and moving them (surfaces.js sends them to AIOS).
// Direct user32 calls, as native.js: no helper process.
//
// Nothing here gives a window the keyboard. A window is raised without activating it, and the
// window that had the focus keeps it, so keys being typed never land somewhere new.
//
// A floating window's place is what you see (the frame DWM draws), not GetWindowRect, which
// counts an invisible border of ~7 px. A maximized or minimized window's place is where it
// returns to (Windows' own "normal position"); only this file reads those numbers.
const ffi = require("koffi");

const GONE = "That window is gone.";
const SHELL = new Set([
  "Progman",
  "WorkerW",
  "Shell_TrayWnd",
  "Shell_SecondaryTrayWnd",
]);
// What people call the app, where that is not its file's name.
const APPS = {
  msedge: "Edge",
  chrome: "Chrome",
  winword: "Word",
  excel: "Excel",
  powerpnt: "PowerPoint",
  onenote: "OneNote",
  olk: "Outlook",
  outlook: "Outlook",
  "ms-teams": "Teams",
  code: "VS Code",
  explorer: "File Explorer",
  windowsterminal: "Terminal",
};
const PRIVATE = /\b(?:incognito|inprivate|private (?:browsing|window|tab))\b/i;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function load() {
  const user = ffi.load("user32.dll");
  const dwm = ffi.load("dwmapi.dll");
  const kernel = ffi.load("kernel32.dll");
  const H = "uintptr_t";
  return {
    top: user.func(`${H} GetTopWindow(${H})`),
    next: user.func(`${H} GetWindow(${H}, uint32_t)`),
    front: user.func(`${H} GetForegroundWindow()`),
    focus: user.func(`int SetForegroundWindow(${H})`),
    exists: user.func(`int IsWindow(${H})`),
    visible: user.func(`int IsWindowVisible(${H})`),
    iconic: user.func(`int IsIconic(${H})`),
    zoomed: user.func(`int IsZoomed(${H})`),
    long: user.func(`int32_t GetWindowLongW(${H}, int)`),
    rect: user.func(`int GetWindowRect(${H}, void *)`),
    text: user.func(`int GetWindowTextW(${H}, void *, int)`),
    cls: user.func(`int GetClassNameW(${H}, void *, int)`),
    owner: user.func(`uint32_t GetWindowThreadProcessId(${H}, void *)`),
    getPlace: user.func(`int GetWindowPlacement(${H}, void *)`),
    setPlace: user.func(`int SetWindowPlacement(${H}, const void *)`),
    show: user.func(`int ShowWindowAsync(${H}, int)`),
    move: user.func(
      `int SetWindowPos(${H}, intptr_t, int, int, int, int, uint32_t)`,
    ),
    attr: dwm.func(
      `int32_t DwmGetWindowAttribute(${H}, uint32_t, void *, uint32_t)`,
    ),
    open: kernel.func(`${H} OpenProcess(uint32_t, int, uint32_t)`),
    close: kernel.func(`int CloseHandle(${H})`),
    image: kernel.func(
      `int QueryFullProcessImageNameW(${H}, uint32_t, void *, void *)`,
    ),
  };
}

function box(b, o = 0) {
  const [l, t, r, m] = [0, 4, 8, 12].map((k) => b.readInt32LE(o + k));
  return { x: l, y: t, width: r - l, height: m - t };
}

class Arrange {
  constructor(api = load(), pid = process.pid) {
    this.api = api;
    this.pid = pid;
    this.names = new Map(); // pid -> app name
  }
  pidOf(h) {
    const b = Buffer.alloc(4);
    this.api.owner(h, b);
    return b.readUInt32LE(0);
  }
  read(fn, h, chars) {
    const b = Buffer.alloc(chars * 2);
    const n = fn(h, b, chars);
    return b.toString("utf16le", 0, Math.max(0, n) * 2);
  }
  exe(pid) {
    if (this.names.has(pid)) return this.names.get(pid);
    let name = "";
    const p = this.api.open(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (p) {
      const b = Buffer.alloc(1040);
      const n = Buffer.alloc(4);
      n.writeUInt32LE(520);
      if (this.api.image(p, 0, b, n))
        name = b
          .toString("utf16le", 0, n.readUInt32LE(0) * 2)
          .split("\\")
          .pop()
          .replace(/\.exe$/i, "");
      this.api.close(p);
    }
    if (this.names.size > 500) this.names.clear();
    this.names.set(pid, name);
    return name;
  }
  // A window a person would call open: shown, titled, its own (no dialog of another), not a
  // tool window, not on another virtual desktop, not the desktop itself, not Opensky's.
  open(h) {
    const a = this.api;
    if (!a.visible(h) || a.next(h, 4) || a.long(h, -20) & 0x80) return false;
    const b = Buffer.alloc(4);
    if (a.attr(h, 14, b, 4) === 0 && b.readUInt32LE(0)) return false;
    return !SHELL.has(this.read(a.cls, h, 64)) && this.pidOf(h) !== this.pid;
  }
  frame(h) {
    const b = Buffer.alloc(16);
    if (this.api.attr(h, 9, b, 16) !== 0 && !this.api.rect(h, b)) return null;
    return box(b);
  }
  mode(h) {
    return this.api.iconic(h)
      ? "minimized"
      : this.api.zoomed(h)
        ? "maximized"
        : "floating";
  }
  normal(h) {
    const b = Buffer.alloc(44);
    b.writeUInt32LE(44);
    return this.api.getPlace(h, b) ? box(b, 28) : null;
  }
  place(h) {
    const mode = this.mode(h);
    const r = mode === "floating" ? this.frame(h) : this.normal(h);
    return r && { mode, ...r };
  }
  // Front to back: {hwnd, app, title, mode, x, y, width, height, front, seen?}. seen: where a
  // maximized one is now, which says what display it is on.
  list() {
    const a = this.api;
    const out = [];
    const been = new Set();
    const front = a.front();
    // The order can change under the walk; `been` keeps it from going round.
    for (let h = a.top(0); h && !been.has(h); h = a.next(h, 2)) {
      been.add(h);
      if (!this.open(h)) continue;
      const title = this.read(a.text, h, 256);
      const at = title && this.place(h);
      if (!at) continue;
      const exe = this.exe(this.pidOf(h));
      const app =
        exe.toLowerCase() === "applicationframehost" // Store apps: the title is the app
          ? title
          : APPS[exe.toLowerCase()] ||
            exe.charAt(0).toUpperCase() + exe.slice(1);
      out.push({
        hwnd: h,
        app: (app || "App").slice(0, 60),
        title: PRIVATE.test(title) ? "" : title.slice(0, 200),
        ...at,
        front: h === front,
        ...(at.mode === "maximized" ? { seen: this.frame(h) } : {}),
      });
      if (out.length >= 60) break;
    }
    return out;
  }
  async until(ok, ms = 700) {
    const end = Date.now() + ms;
    while (!ok()) {
      if (Date.now() > end) return false;
      await pause(20);
    }
    return true;
  }
  // to: {mode, x?, y?, width?, height?, front?}. Resolves to the place it ended in; an Error
  // when Windows left it where it was.
  async apply(h, to) {
    const a = this.api;
    if (!a.exists(h) || !this.open(h)) throw Error(GONE);
    const focused = a.front();
    const rect = [to.x, to.y, to.width, to.height].every(Number.isInteger);
    try {
      if (to.mode === "floating") {
        if (this.mode(h) !== "floating") {
          // SW_SHOWNOACTIVATE: back to its normal place, without the keyboard. Through its
          // placement: shown directly, one minimized from maximized comes back maximized.
          this.setPlace(h, 4);
          if (!(await this.until(() => this.mode(h) === "floating")))
            throw Error("Windows did not restore it.");
        }
        if (rect) await this.moveTo(h, to);
      } else {
        const show = to.mode === "minimized" ? 7 : 3; // SW_SHOWMINNOACTIVE, SW_MAXIMIZE
        if (rect) this.setPlace(h, show, to);
        else if (this.mode(h) !== to.mode) a.show(h, show);
        if (!(await this.until(() => this.mode(h) === to.mode)))
          throw Error("Windows did not allow that for this window.");
      }
      if (to.front && to.mode !== "minimized") this.raise(h);
    } finally {
      // Maximizing activates. Give the keyboard back to the window that had it.
      if (a.front() !== focused && a.exists(focused) && !a.iconic(focused))
        a.focus(focused);
    }
    return this.place(h);
  }
  setPlace(h, show, to) {
    const b = Buffer.alloc(44);
    b.writeUInt32LE(44);
    if (!this.api.getPlace(h, b)) throw Error(GONE);
    b.writeUInt32LE(0, 4); // not "restore to maximized"
    b.writeUInt32LE(show, 8);
    if (to)
      [to.x, to.y, to.x + to.width, to.y + to.height].forEach((v, i) =>
        b.writeInt32LE(v, 28 + i * 4),
      );
    this.api.setPlace(h, b);
  }
  // The invisible border on each side, or null while Windows is still animating the window:
  // the frame drawn lags the rectangle then, and their difference is no border.
  border(h) {
    const b = Buffer.alloc(16);
    const f = this.frame(h);
    if (!f || !this.api.rect(h, b)) return null;
    const w = box(b);
    const d = {
      x: f.x - w.x,
      y: f.y - w.y,
      width: w.width - f.width,
      height: w.height - f.height,
    };
    return Object.values(d).every((v) => v >= -2 && v <= 48) ? d : null;
  }
  async moveTo(h, to) {
    const a = this.api;
    const sized = a.long(h, -16) & 0x40000; // WS_THICKFRAME: one a person could resize
    const settled = () => this.until(() => this.border(h), 1000);
    await settled();
    const before = JSON.stringify(this.frame(h));
    const there = () => {
      const f = this.frame(h);
      return (
        f &&
        ["x", "y", ...(sized ? ["width", "height"] : [])].every(
          (k) => Math.abs(f[k] - to[k]) <= 1,
        )
      );
    };
    // Twice: crossing to a display of another scale, Windows resizes it after the first.
    for (let i = 0; i < 2 && !there(); i++) {
      const d = this.border(h) || { x: 0, y: 0, width: 0, height: 0 };
      // NOZORDER | NOACTIVATE | NOOWNERZORDER | ASYNC (a hung app must not hang Opensky)
      const flags = 0x4 | 0x10 | 0x200 | 0x4000 | (sized ? 0 : 0x1);
      a.move(
        h,
        0,
        to.x - d.x,
        to.y - d.y,
        to.width + d.width,
        to.height + d.height,
        flags,
      );
      await this.until(there, 350);
      await settled();
    }
    // An app can hold its own smallest size; one that did not move at all was not ours to move.
    if (!there() && JSON.stringify(this.frame(h)) === before)
      throw Error("Windows did not allow moving this window.");
  }
  raise(h) {
    if (this.api.long(h, -20) & 0x8) return; // always on top already
    const flags = 0x1 | 0x2 | 0x10 | 0x200; // NOSIZE | NOMOVE | NOACTIVATE | NOOWNERZORDER
    this.api.move(h, -1, 0, 0, 0, 0, flags);
    this.api.move(h, -2, 0, 0, 0, 0, flags);
  }
}

module.exports = { Arrange, GONE };
