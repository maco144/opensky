const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Files } = require("../app/files");

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "osky-files-"));
  const put = (rel, when = Date.now()) => {
    const f = path.join(h, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, "x");
    fs.utimesSync(f, when / 1000, when / 1000);
  };
  put("Documents/taxes/budget-2026.xlsx", Date.parse("2026-12-01"));
  put("Downloads/budget-2026.xlsx", Date.parse("2026-11-02"));
  put("Desktop/trip notes.txt");
  put("Desktop/trip notes (old).txt", Date.parse("2025-01-01"));
  put("Downloads/trip-setup.exe");
  put("Documents/notes-macro.docm");
  put("Documents/node_modules/trip notes.txt");
  put("Documents/.hidden/trip notes.txt");
  put("AppData/Roaming/trip notes.txt");
  put("OneDrive - Work/Documents/trip notes.md");
  put("secret-elsewhere/trip notes.txt"); // not one of the person's usual folders
  return h;
}

test("finds by name in the usual folders, exact first, and only things it may open", async () => {
  const f = new Files({ home: home() });
  const got = await f.search({ name: "trip notes" });
  const names = got.map((g) => g.name + " " + g.folder);
  assert.ok(names.includes("trip notes.txt ~/Desktop"));
  assert.ok(names.includes("trip notes.md ~/OneDrive - Work/Documents"));
  assert.equal(got.at(-1).name, "trip notes (old).txt", "exact names first");
  assert.ok(!names.some((n) => /node_modules|hidden|AppData|secret/.test(n)));
  assert.ok(
    !JSON.stringify(got).includes(os.tmpdir()),
    "no full paths leave the computer",
  );
  assert.deepEqual(
    await f.search({ name: "trip-setup" }),
    [],
    "programs are not offered",
  );
  assert.deepEqual(
    await f.search({ name: "notes-macro" }),
    [],
    "macro Office files are not offered",
  );
});

test("a folder narrows it; newest first among equals", async () => {
  const f = new Files({ home: home() });
  const both = await f.search({ name: "budget-2026.xlsx" });
  assert.deepEqual(
    both.map((g) => g.folder),
    ["~/Documents/taxes", "~/Downloads"],
  );
  const one = await f.search({ name: "budget-2026", folder: "downloads" });
  assert.deepEqual(
    one.map((g) => g.folder),
    ["~/Downloads"],
  );
});

test("only a file the last search returned can be opened, and not for long", async () => {
  const h = home();
  const f = new Files({ home: h, keepMs: 50 });
  const [hit] = await f.search({ name: "trip notes.txt" });
  assert.equal(f.resolve(hit.id), path.join(h, "Desktop", "trip notes.txt"));
  assert.throws(() => f.resolve("deadbeef"), /own last search/);
  assert.throws(
    () => f.resolve(path.join(h, "Desktop", "trip notes.txt")),
    /own last search/,
  );
  await f.search({ name: "budget" });
  assert.throws(
    () => f.resolve(hit.id),
    /own last search/,
    "a new search forgets the old ids",
  );
  const [again] = await f.search({ name: "trip notes.txt" });
  await new Promise((r) => setTimeout(r, 70));
  assert.throws(() => f.resolve(again.id), /own last search/, "ids expire");
});

test("the modified date is local time, as the person reads it", async () => {
  const f = new Files({ home: home() });
  const [hit] = await f.search({ name: "budget-2026.xlsx", folder: "taxes" });
  const d = new Date(Date.parse("2026-12-01"));
  const p = (n) => String(n).padStart(2, "0");
  assert.equal(
    hit.modified.slice(0, 10),
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
  );
  assert.match(hit.modified, /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
});

test("scripts and shortcuts only when asked for, and only from the top of a Desktop", async () => {
  const h = home();
  const put = (rel) => {
    fs.mkdirSync(path.dirname(path.join(h, rel)), { recursive: true });
    fs.writeFileSync(path.join(h, rel), "x");
  };
  put("Desktop/claudash.cmd");
  put("Desktop/tools/claudash-old.cmd"); // inside a folder on the Desktop
  put("Documents/claudash.bat"); // not the Desktop
  put("OneDrive/Desktop/claudash.lnk");
  put("Desktop/claudash.exe"); // a program: never
  put("Desktop/claudash.ps1"); // PowerShell: never
  const f = new Files({ home: h });
  assert.deepEqual(
    await f.search({ name: "claudash" }),
    [],
    "not unless asked",
  );
  const got = await f.search({ name: "claudash", launchers: true });
  assert.deepEqual(got.map((g) => g.name + " " + g.folder).sort(), [
    "claudash.cmd ~/Desktop",
    "claudash.lnk ~/OneDrive/Desktop",
  ]);
  assert.ok(got.every((g) => g.launcher === true));
  const cmd = got.find((g) => g.name === "claudash.cmd");
  assert.equal(f.resolve(cmd.id), path.join(h, "Desktop", "claudash.cmd"));
  // A search without launchers forgets the ids that could run one.
  await f.search({ name: "trip notes" });
  assert.throws(() => f.resolve(cmd.id), /last search/);
});
