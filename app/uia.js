// Windows UI Automation: the window in front, the focused control and,
// when asked, named controls with their positions (0-1000 on the primary screen).
// One PowerShell helper stays running (about 0.5 s to start, 10-160 ms a reading).
// Text never leaves it: asked whether the focused control holds some text, it
// answers yes or no, with the length. Password fields report nothing. It also presses a
// control its last search found, with no pointer (press).
const fs = require("node:fs");
const path = require("node:path");
const { spawn: spawnProcess } = require("node:child_process");

const zlib = require("node:zlib");
const os = require("node:os");
const KNOWN_FOLDERS = [
  "desktop",
  "documents",
  "downloads",
  "pictures",
  "music",
  "videos",
];
const MARK_TYPES = [
  "Button",
  "MenuItem",
  "Hyperlink",
  "TabItem",
  "CheckBox",
  "RadioButton",
  "ListItem",
  "SplitButton",
  "ComboBox",
  "TreeItem",
  "Edit",
  "DataItem",
];
// Without its comment lines: they are a fifth of it, and the command line has a limit (below).
const script = (file) =>
  fs
    .readFileSync(path.join(__dirname, file), "utf8")
    .replace(/^[ \t]*(#|\/\/).*\r?\n/gm, "");
// An encoded command, not -File: inside a packaged app the script sits in app.asar. The
// script is gzipped inside a small loader: encoded whole it passed Windows' 32,767-character
// command line (12-16, "spawn ENAMETOOLONG"), and this keeps it off the disk.
function loader(file = "uia.ps1") {
  const gz = zlib
    .gzipSync(Buffer.from(script(file), "utf8"))
    .toString("base64");
  return (
    "$z = New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(,[Convert]::FromBase64String('" +
    gz +
    "'))), [IO.Compression.CompressionMode]::Decompress); " +
    "$s = (New-Object IO.StreamReader($z, [Text.Encoding]::UTF8)).ReadToEnd(); " +
    "Invoke-Expression $s"
  );
}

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
  command() {
    const encoded = Buffer.from(loader(), "utf16le").toString("base64");
    return {
      file: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encoded,
      ],
    };
  }
  start() {
    if (this.ready) return this.ready;
    const { file, args, env } = this.command();
    const child = this.spawn(file, args, {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      ...(env ? { env } : {}),
    });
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
    child.stdin.on?.("error", () => {}); // gone while being asked: "exit" says so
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
  async snapshot({
    controls = 0,
    expect = "",
    find = "",
    dialogs = false,
    screen,
  } = {}) {
    const answer = await this.ask({
      ...area(screen),
      controls: Math.max(0, Math.min(60, controls | 0)),
      expect: typeof expect === "string" ? expect.slice(0, 5000) : "",
      find: typeof find === "string" ? find.slice(0, 120) : "",
      ...(dialogs === true ? { dialogs: true } : {}),
    });
    if (answer.error) throw Error(answer.error);
    const state = clean(answer);
    if (find) {
      // The helper's own numbers stay here: the kernel gets ids that only the last search of
      // this helper can turn back.
      this.refs = new Map();
      for (const m of state.matches ?? []) {
        for (const key of ["ref", "field", "edit"]) {
          if (!m[key]) continue;
          const id = require("node:crypto").randomBytes(8).toString("hex");
          this.refs.set(id, { ref: m[key], child: this.child });
          m[key] = id;
        }
      }
    }
    return state;
  }
  // Press a control the last search found, through UI Automation: no pointer moves, and nothing
  // on top can take the click. `on` (true / false) leaves a box that is already that way alone.
  // Returns whether it pressed. A failure whose `code` is "not_pressed" did nothing; any other
  // may have pressed (a press that opens a dialog can answer late), so nobody repeats it.
  async press(id, on) {
    const refused = (why) =>
      Object.assign(Error("Not pressed · " + why), { code: "not_pressed" });
    const hit = typeof id === "string" ? this.refs?.get(id) : undefined;
    this.refs = new Map();
    if (!hit || !this.child || hit.child !== this.child)
      throw refused("That control is from an older search.");
    const answer = await this.ask({
      op: "press",
      ref: hit.ref,
      on: typeof on === "boolean" ? on : null,
    });
    if (answer.ok === true) return answer.ran === true;
    const why = String(answer.error || "The control did not answer.").slice(
      0,
      200,
    );
    if (answer.ran === false) throw refused(why);
    throw Error("It may have been pressed · " + why);
  }
  // The web page in front as text (AIOS read_page): {title, url, process, text, truncated}.
  async page({ maxChars = 12000 } = {}) {
    const max = Math.max(500, Math.min(12000, maxChars | 0));
    const answer = await this.ask({ op: "page", max });
    if (answer.error) throw Error(String(answer.error).slice(0, 200));
    return cleanPage(answer.page, max);
  }
  // Open windows and browser tabs named like `name` (AIOS switch_to). Window handles stay
  // here: the kernel gets an id that only this computer's last search can turn back.
  async windows({ name = "" } = {}) {
    const want = typeof name === "string" ? name.trim().slice(0, 120) : "";
    if (!want) return [];
    const answer = await this.ask({ op: "windows", name: want });
    if (answer.error) throw Error(String(answer.error).slice(0, 200));
    this.found = new Map();
    const now = Date.now();
    return (Array.isArray(answer.windows) ? answer.windows : [])
      .slice(0, 20)
      .map((w) => {
        const id = require("node:crypto").randomBytes(8).toString("hex");
        this.found.set(id, { hwnd: Number(w.hwnd), at: now });
        return {
          id,
          title: str(w.title, 200),
          process: str(w.process, 60),
          ...(typeof w.tab === "string" ? { tab: str(w.tab, 200) } : {}),
          exact: w.exact === true,
        };
      });
  }
  // Set-of-Mark: the interactive controls visible in the window in front, as boxes for AIOS to
  // number on the screenshot. Names only (a password field says so, never its value).
  // `types` reads only those kinds of control, and then more of them: AIOS looking for a name.
  async marks({ max = 80, screen, types } = {}) {
    const only = (Array.isArray(types) ? types : []).filter((t) =>
      MARK_TYPES.includes(t),
    );
    const most = only.length ? 300 : 120;
    const answer = await this.ask({
      ...area(screen),
      op: "marks",
      max: Math.max(1, Math.min(most, Number(max) || 80)),
      ...(only.length ? { types: only } : {}),
    });
    if (answer.error) throw Error(String(answer.error).slice(0, 200));
    return (Array.isArray(answer.marks) ? answer.marks : [])
      .slice(0, most)
      .map((m) => ({
        type: str(m.type, 40),
        name: m.password === true ? "" : str(m.name, 60),
        ...(m.password === true ? { password: true } : {}),
        x: int(m.x),
        y: int(m.y),
        w: int(m.w),
        h: int(m.h),
      }))
      .filter((m) =>
        [m.x, m.y, m.w, m.h].every((v) => v !== null && v >= 0 && v <= 1000),
      );
  }
  // Where one of the person's six own folders is, for AIOS save_as: {path, shown: "~/Documents"}.
  async folder(name) {
    const want = typeof name === "string" ? name.trim().toLowerCase() : "";
    if (!KNOWN_FOLDERS.includes(want))
      throw Error(
        "Opensky saves only into Desktop, Documents, Downloads, Pictures, Music or Videos.",
      );
    const answer = await this.ask({ op: "folder", name: want });
    if (typeof answer.path !== "string")
      throw Error(String(answer.error || "No such folder.").slice(0, 200));
    const rel = path.relative(os.homedir(), answer.path);
    const shown =
      rel && !rel.startsWith("..")
        ? "~/" + rel.split(path.sep).join("/")
        : answer.path;
    return { path: answer.path, shown };
  }
  async focus(id) {
    const hit = typeof id === "string" ? this.found?.get(id) : undefined;
    if (!hit || Date.now() - hit.at > 300000)
      throw Error(
        "Opensky only switches to a window its own last search found.",
      );
    const answer = await this.ask({ op: "focus", hwnd: hit.hwnd });
    if (answer.ok !== true)
      throw Error(
        String(answer.error || "The window did not come to the front.").slice(
          0,
          200,
        ),
      );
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
    // Sections that are shut, by name (Linux): their words are not in the text.
    folded: (Array.isArray(p.folded) ? p.folded : [])
      .filter((n) => typeof n === "string" && n.trim())
      .slice(0, 40)
      .map((n) => str(n, 120)),
  };
}
// Only the fields the kernel uses, typed and capped.
// The display the boxes are measured against, in physical pixels; absent means the primary.
function area(s) {
  const ok =
    s &&
    [s.x, s.y, s.width, s.height].every(Number.isInteger) &&
    s.width > 0 &&
    s.height > 0;
  return ok
    ? { screen: { x: s.x, y: s.y, width: s.width, height: s.height } }
    : {};
}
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
            ...(typeof f.id === "string" && f.id ? { id: str(f.id, 64) } : {}),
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
              ...(typeof c.checked === "boolean" ? { checked: c.checked } : {}),
              ...(Number.isInteger(c.ref) && c.ref > 0 ? { ref: c.ref } : {}),
              ...(Number.isInteger(c.field) && c.field > 0
                ? { field: c.field }
                : {}),
              ...(Number.isInteger(c.edit) && c.edit > 0
                ? { edit: c.edit }
                : {}),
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
    ...(Array.isArray(a.dialogs)
      ? {
          dialogs: a.dialogs.slice(0, 5).map((d) => ({
            name: str(d?.name, 80),
            covers: d?.covers === true,
          })),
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

module.exports = { Uia, clean, loader };
