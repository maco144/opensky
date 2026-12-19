const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { Compositor, appName, sockets } = require("../app/compositor");

const row = (id, app, more = {}) => ({
  id,
  pid: 100 + id,
  app,
  title: app + " title",
  mode: "floating",
  x: 10,
  y: 20,
  width: 800,
  height: 600,
  seen: { x: 10, y: 20, width: 800, height: 600 },
  front: false,
  dialog: false,
  settled: true,
  ...more,
});
const displays = [
  { id: 1, primary: true, x: 0, y: 0, width: 1600, height: 1000 },
];
const until = async (ok) => {
  for (let i = 0; i < 300 && !ok(); i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), "timed out");
};

// A desktop that answers as aios-compositor does.
async function desktop(t, windows, answer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aios-"));
  const file = path.join(dir, "wayland-9.sock");
  const asked = [];
  const peers = new Set();
  const say = (s, m) => s.write(JSON.stringify(m) + "\n");
  const table = (held = false) => ({ ok: true, displays, windows, held });
  const server = net.createServer((s) => {
    peers.add(s);
    s.on("error", () => {});
    let heard = "";
    s.on("data", (d) => {
      heard += d;
      const lines = heard.split("\n");
      heard = lines.pop();
      for (const l of lines) {
        const m = JSON.parse(l);
        asked.push(m);
        if (m.op === "watch") say(s, table());
        else answer(m, (a) => say(s, a), table);
      }
    });
  });
  await new Promise((r) => server.listen(file, r));
  const events = [];
  const c = new Compositor(
    { up: () => events.push("up"), down: () => events.push("down") },
    () => [path.join(dir, "dead.sock"), file],
    999,
  );
  t.after(() => {
    c.stop();
    for (const p of peers) p.destroy();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  c.start();
  await until(() => c.table);
  return {
    c,
    asked,
    events,
    peers,
    tell: (m) => peers.forEach((p) => say(p, m)),
    table,
  };
}

test("it lists windows as Windows' arranger does, past a dead desktop's socket", async (t) => {
  const { c, events } = await desktop(t, [
    row(3, "brave-browser", { front: true }),
    row(4, "brave-browser", { title: "Bank - Brave (Private)" }),
    row(5, "gedit", { dialog: true }),
    row(6, "opensky", { pid: 999 }),
    row(7, "org.gnome.Calculator", {
      mode: "maximized",
      seen: { x: 0, y: 0, width: 1600, height: 1000 },
    }),
    row(8, "nameless", { title: "" }),
  ]);
  assert.deepEqual(events, ["up"]);
  const all = c.list();
  assert.deepEqual(
    all.map((w) => [w.app, w.title]),
    [
      ["Brave", "brave-browser title"],
      ["Brave", ""],
      ["Calculator", "org.gnome.Calculator title"],
    ],
  );
  assert.deepEqual(all[0], {
    hwnd: "1:3",
    app: "Brave",
    title: "brave-browser title",
    mode: "floating",
    x: 10,
    y: 20,
    width: 800,
    height: 600,
    front: true,
  });
  assert.equal(all[2].seen.width, 1600);
  assert.deepEqual(c.displays(), displays);
  assert.equal(c.held(), false);
});

test("a move asks for exactly that, and waits for the app to draw itself", async (t) => {
  const windows = [row(3, "gedit")];
  const { c, asked } = await desktop(t, windows, (m, say, table) => {
    Object.assign(windows[0], { x: m.x, settled: false });
    say(table());
    say({ ok: true, window: windows[0] });
    setTimeout(() => {
      windows[0].settled = true;
      say(table());
    }, 60);
  });
  const began = Date.now();
  await c.apply("1:3", {
    mode: "floating",
    x: 0,
    y: 0,
    width: 800,
    height: 1000,
    front: true,
  });
  assert.ok(Date.now() - began >= 50, "did not wait");
  assert.deepEqual(asked[1], {
    op: "arrange",
    id: 3,
    mode: "floating",
    x: 0,
    y: 0,
    width: 800,
    height: 1000,
    front: true,
  });
  assert.equal(c.list()[0].x, 0);
  await c.apply("1:3", { mode: "minimized", front: false });
  assert.deepEqual(asked[2], {
    op: "arrange",
    id: 3,
    mode: "minimized",
    front: false,
  });
});

test("a refusal is its own words, and a window that is gone is said to be", async (t) => {
  const { c, asked } = await desktop(t, [row(3, "gedit")], (_, say) =>
    say({ ok: false, error: "That window is gone." }),
  );
  await assert.rejects(c.apply("1:3", { mode: "floating" }), /gone/);
  await assert.rejects(c.apply("1:8", { mode: "floating" }), /gone/);
  assert.equal(asked.length, 2, "an unknown one was asked about");
});

test("an id from one desktop never fits a window of the next", async (t) => {
  const { c, events, peers } = await desktop(t, [row(1, "gedit")], () => {});
  assert.equal(c.list()[0].hwnd, "1:1");
  for (const p of peers) p.destroy();
  await until(() => events.includes("down"));
  assert.throws(() => c.list(), /not running/);
  await until(() => c.table);
  assert.deepEqual(events, ["up", "down", "up"]);
  assert.equal(c.list()[0].hwnd, "2:1");
  await assert.rejects(c.apply("1:1", { mode: "minimized" }), /gone/);
});

test("a desktop that closes in the middle of a move ends it", async (t) => {
  const { c, peers } = await desktop(t, [row(1, "gedit")], () => {
    for (const p of peers) p.destroy();
  });
  await assert.rejects(c.apply("1:1", { mode: "minimized" }), /closed/);
});

test("names people use", () => {
  for (const [id, name] of [
    ["brave-browser", "Brave"],
    ["google-chrome", "Chrome"],
    ["org.gnome.Nautilus", "Files"],
    ["firefox", "Firefox"],
    ["gtkapp.py", "Gtkapp"],
    ["", "App"],
  ])
    assert.equal(appName(id), name);
});

test("which desktop: the one it runs in, else the newest", () => {
  assert.deepEqual(
    sockets({ AIOS_DESKTOP: "/a.sock", XDG_RUNTIME_DIR: "/x" }),
    ["/a.sock"],
  );
  assert.deepEqual(sockets({}), []);
  assert.deepEqual(sockets({ XDG_RUNTIME_DIR: "/nowhere" }), []);
});
