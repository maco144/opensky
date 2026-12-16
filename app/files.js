// Find a file by name in the person's own folders, for the AIOS open_file recipe.
// Only the matches leave this computer (name, folder, modified), never a listing. A file
// is opened only if this computer's own last search returned it, and only documents,
// pictures and media: never a program, script, shortcut or macro-enabled Office file.
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const OPENABLE = new Set(
  (
    "txt md rtf pdf doc docx odt xls xlsx csv ods ppt pptx odp json xml log " +
    "jpg jpeg png gif bmp webp heic tif tiff svg mp3 wav m4a flac ogg mp4 mov mkv avi webm"
  ).split(" "),
);
const SKIP = new Set([
  "node_modules",
  "appdata",
  "$recycle.bin",
  "__pycache__",
  "venv",
]);
const FOLDERS = [
  "Desktop",
  "Documents",
  "Downloads",
  "Pictures",
  "Music",
  "Videos",
];

// "2026-12-15 19:04" in this computer's own time, as the person reads dates.
const local = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const extOf = (name) => path.extname(name).slice(1).toLowerCase();
const openable = (name) => OPENABLE.has(extOf(name));

async function roots(home) {
  const out = FOLDERS.map((f) => path.join(home, f));
  try {
    for (const e of await fs.readdir(home, { withFileTypes: true }))
      if (e.isDirectory() && /^OneDrive/i.test(e.name))
        out.push(path.join(home, e.name));
  } catch {}
  return out;
}

class Files {
  constructor({
    home = os.homedir(),
    maxEntries = 40000,
    ms = 2500,
    keepMs = 300000,
  } = {}) {
    Object.assign(this, { home, maxEntries, ms, keepMs });
    this.found = new Map(); // id → {file, at}: what the last search returned
  }

  // Breadth first, no symlinks, no hidden or tool folders; stops at maxEntries or ms.
  async search({ name, folder } = {}) {
    const want = String(name || "")
      .trim()
      .toLowerCase()
      .slice(0, 120);
    const where = String(folder || "")
      .trim()
      .toLowerCase()
      .slice(0, 120);
    if (!want) return [];
    const stop = Date.now() + this.ms;
    const queue = await roots(this.home);
    const seen = new Set();
    const hits = [];
    let entries = 0;
    while (queue.length && entries < this.maxEntries && Date.now() < stop) {
      const dir = queue.shift();
      if (seen.has(dir)) continue;
      seen.add(dir);
      let list;
      try {
        list = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of list) {
        entries++;
        const lower = e.name.toLowerCase();
        if (lower.startsWith(".")) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP.has(lower)) queue.push(full);
        } else if (e.isFile() && lower.includes(want) && openable(e.name)) {
          if (where && !this.shown(dir).toLowerCase().includes(where)) continue;
          const stem = lower.slice(
            0,
            lower.length - path.extname(lower).length,
          );
          hits.push({
            full,
            name: e.name,
            exact: lower === want || stem === want,
          });
        }
      }
    }
    for (const h of hits)
      try {
        h.mtime = (await fs.stat(h.full)).mtimeMs;
      } catch {
        h.mtime = 0;
      }
    hits.sort((a, b) => b.exact - a.exact || b.mtime - a.mtime);
    this.found.clear();
    const now = Date.now();
    return hits.slice(0, 20).map((h) => {
      const id = crypto.randomBytes(8).toString("hex");
      this.found.set(id, { file: h.full, at: now });
      return {
        id,
        name: h.name,
        folder: this.shown(path.dirname(h.full)),
        modified: h.mtime ? local(h.mtime) : "",
        exact: h.exact,
      };
    });
  }

  // The folder as the person knows it: "~/Documents/taxes", never the full path.
  shown(dir) {
    const rel = path.relative(this.home, dir);
    return rel && !rel.startsWith("..")
      ? "~/" + rel.split(path.sep).join("/")
      : "~";
  }

  // The file behind an id from the last search, if it may be opened; else an Error.
  resolve(id) {
    const hit = typeof id === "string" ? this.found.get(id) : undefined;
    if (!hit || Date.now() - hit.at > this.keepMs)
      throw Error("Opensky only opens a file its own last search found.");
    if (!openable(hit.file))
      throw Error("Opensky only opens documents, pictures and media.");
    return hit.file;
  }
}
module.exports = { Files, openable, OPENABLE };
