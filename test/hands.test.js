const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { Hands, givenKey, inBrowser, newBrowser } = require("../app/hands");
const { Views } = require("../app/view");

const table = (held = false) => ({
  ok: true,
  displays: [{ id: 1, primary: true, x: 0, y: 0, width: 800, height: 600 }],
  windows: [],
  held,
});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok) => {
  for (let i = 0; i < 300 && !ok(); i++) await pause(10);
  assert.ok(ok(), "timed out");
};

// A desktop that answers as aios-compositor does; `answer` says what beyond {"ok":true}.
async function desktop(t, answer = () => ({})) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aios-"));
  const asked = [];
  const d = { asked, say: (m) => d.socket.write(JSON.stringify(m) + "\n") };
  const server = net.createServer((s) => {
    d.socket = s;
    s.on("error", () => {});
    let heard = "";
    s.on("data", (data) => {
      heard += data;
      const lines = heard.split("\n");
      heard = lines.pop();
      for (const l of lines) {
        const m = JSON.parse(l);
        asked.push(m);
        if (m.op === "watch") d.say(table());
        else {
          const a = answer(m, d);
          if (a) d.say({ ok: true, n: m.n, ...a });
        }
      }
    });
  });
  const file = path.join(dir, "wayland-9.sock");
  await new Promise((r) => server.listen(file, r));
  d.hands = new Hands("k", file, 42);
  t.after(() => {
    d.hands.socket.destroy();
    d.socket?.destroy();
    server.close();
    fs.rmSync(dir, { recursive: true });
  });
  await d.hands.ready;
  await until(() => d.hands.table);
  return d;
}

test("the key is read once, and what Opensky starts finds no trace of it", () => {
  const env = { AIOS_HANDS: "stdin", AIOS_DESKTOP: "/x.sock" };
  let reads = 0;
  const read = () => (reads++, "abc\n");
  assert.equal(givenKey(env, read), "abc");
  assert.equal("AIOS_HANDS" in env, false);
  assert.equal(givenKey(env, read), null);
  assert.equal(reads, 1);
  // Never wait on the standard input of an ordinary start.
  assert.equal(givenKey({ AIOS_DESKTOP: "/x.sock" }, read), null);
  assert.equal(givenKey({ AIOS_HANDS: "stdin" }, read), null);
  assert.equal(reads, 1);
});

test("it says who it is, then clicks, scrolls, presses and types", async (t) => {
  const d = await desktop(t);
  const h = d.hands;
  await h.move({ x: 1, y: 2 });
  await h.click({ x: 3, y: 4 }, "right", 2);
  await h.scroll(250.4, { x: 5, y: 6 });
  await h.scroll(-100, null);
  await h.scroll(0);
  await h.press("primary+shift+v");
  await h.type("--help $(id) é");
  const plain = d.asked.map(({ n, ...m }) => m);
  assert.deepEqual(plain, [
    {
      op: "hands",
      key: "k",
      pid: 42,
      top: ["Opensky"],
      over: ["Opensky Overlay"],
    },
    { op: "watch" },
    { op: "move", x: 1, y: 2 },
    { op: "click", x: 3, y: 4, button: "right", count: 2 },
    { op: "scroll", dy: 250, x: 5, y: 6 },
    { op: "scroll", dy: -100 },
    { op: "press", mods: ["ctrl", "shift"], key: "v" },
    { op: "type", text: "--help $(id) é" },
  ]);
  await assert.rejects(h.press("ctrl+--help"));
  assert.equal((await h.monitor()).width, 800);
});

test("a start slower than any answer may take still gets the hands", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aios-"));
  const file = path.join(dir, "wayland-9.sock");
  const server = net.createServer();
  await new Promise((r) => server.listen(file, r));
  const hands = new Hands("k", file, 42);
  const [socket] = await once(server, "connection");
  t.after(() => {
    hands.socket.destroy();
    socket.destroy();
    server.close();
    fs.rmSync(dir, { recursive: true });
  });
  const [first] = await once(socket, "data");
  t.mock.timers.tick(60_000);
  socket.write(JSON.stringify({ ok: true, n: JSON.parse(first).n }) + "\n");
  await hands.ready;
  await once(socket, "data"); // it watches, and the windows come late too
  const monitor = hands.monitor();
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(50);
  socket.write(JSON.stringify(table()) + "\n");
  await once(hands.socket, "data");
  t.mock.timers.tick(50);
  assert.equal((await monitor).width, 800);
});

test("a picture in pieces, with lines before and after it", async (t) => {
  const bytes = Buffer.from(Array.from({ length: 3000 }, (_, i) => i % 256)); // newlines in it
  const d = await desktop(t, (m, d) => {
    if (m.op !== "look") return { x: 7, y: 8 };
    const head = { ok: true, n: m.n, width: 25, height: 30, bytes: 3000 };
    const all = Buffer.concat([
      Buffer.from(JSON.stringify(table(true)) + "\n" + JSON.stringify(head)),
      Buffer.from("\n"),
      bytes,
      Buffer.from(JSON.stringify(table(false)) + "\n"),
    ]);
    (async () => {
      for (let i = 0; i < all.length; i += 701) {
        d.socket.write(all.subarray(i, i + 701));
        await pause(1);
      }
    })();
  });
  for (let i = 0; i < 2; i++) {
    const { data, ...size } = await d.hands.screenshot();
    assert.deepEqual(size, { width: 25, height: 30 });
    assert.ok(data.equals(bytes));
  }
  await until(() => !d.hands.table.held);
  assert.deepEqual(await d.hands.cursor(), { x: 7, y: 8 });
});

test("answers find their question while typing goes on, and a takeover reads as one", async (t) => {
  let typing;
  const d = await desktop(t, (m) => {
    if (m.op !== "type") return { x: 1, y: 1 };
    typing = m.n;
  });
  const typed = d.hands.type("long");
  await d.hands.cursor();
  d.say({
    ok: false,
    error: "a key is down",
    taken: true,
    typed: 2,
    n: typing,
  });
  await assert.rejects(
    typed,
    /^Error: Paused · You took control \(a key is down\)$/,
  );
  const again = d.hands.type("long");
  await d.hands.cursor();
  d.say({ ok: false, error: "The app stopped.", n: typing });
  await assert.rejects(again, /^Error: The app stopped\.$/);
  const last = d.hands.type("x");
  await d.hands.cursor();
  d.socket.destroy();
  await assert.rejects(last);
  await assert.rejects(d.hands.cursor(), /has closed/);
});

test("a quick tap still counts as your hand, for a moment", async (t) => {
  const d = await desktop(t);
  assert.equal(d.hands.typing(), false);
  d.say(table(true));
  d.say(table(false));
  await until(() => d.hands.typing());
  assert.equal(d.hands.table.held, false);
  await until(() => !d.hands.typing());
});

test("the bar's size is told, and an older desktop says no to it", async (t) => {
  const d = await desktop(t, (m) =>
    m.op === "bar" && m.height > 200
      ? { ok: false, error: "unknown variant `bar`" }
      : {},
  );
  assert.equal(await d.hands.bar(94.4), true);
  assert.equal(d.asked.at(-1).height, 94);
  assert.equal(await d.hands.bar(300), false);
});

test("the keyboard goes back, and nothing runs before your Enter is up", async (t) => {
  const d = await desktop(t);
  d.say(table(true));
  await until(() => d.hands.typing());
  let done = false;
  const back = d.hands.release().then(() => (done = true));
  await pause(120);
  assert.equal(done, false);
  d.say(table(false));
  await back;
  assert.deepEqual(d.asked.at(-1).to, "back");
});

test("shortcut keys: each press goes to the list the desktop had then", async (t) => {
  const hold = [];
  const d = await desktop(t, (m) => {
    if (m.op !== "keys") return {};
    hold.push(m);
  });
  const did = [];
  const { keys } = d.hands;
  assert.equal(
    keys.register("Control+Space", () => did.push("show")),
    true,
  );
  await until(() => hold.length === 1);
  assert.deepEqual(hold[0].keys, [{ mods: ["ctrl"], key: "space" }]);
  d.say({ ok: true, n: hold[0].n });
  d.say({ key: 0 });
  await until(() => did.length === 1);
  keys.register("Escape", () => did.push("stop"));
  keys.unregister("Control+Space");
  await until(() => hold.length === 3);
  d.say({ key: 0 }); // before it has heard: still Control+Space, which is gone
  d.say({ ok: true, n: hold[1].n });
  d.say({ ok: true, n: hold[2].n });
  d.say({ key: 0 });
  await until(() => did.length === 2);
  assert.deepEqual(did, ["show", "stop"]);
  assert.deepEqual(
    [keys.isRegistered("Escape"), keys.isRegistered("Control+Space")],
    [true, false],
  );
});

test("shortcut keys: up is told once, to who was pressed, whatever the list is by then", async (t) => {
  const asked = [];
  const d = await desktop(t, (m) => {
    if (m.op === "keys") asked.push(m);
    return {};
  });
  const did = [];
  const { keys } = d.hands;
  keys.register(
    "Control+Space",
    (tellsUp) => did.push(tellsUp),
    () => did.push("up"),
  );
  await until(() => asked.length === 1);
  await pause(20);
  d.say({ key: 0 }); // a desktop from before this
  d.say({ key: 0, down: 65 });
  await until(() => did.length === 2);
  keys.register("Escape", () => did.push("stop"));
  d.say({ up: 65 });
  d.say({ up: 65 });
  d.say({ key: 0, down: 65 });
  await until(() => did.length === 4);
  d.socket.destroy();
  await until(() => did.length === 5);
  assert.deepEqual(
    did,
    [false, true, "up", true, "up"],
    "also when the desktop goes",
  );
});

test("a click planned on an older screen is refused", async (t) => {
  const at = { x: 0, y: 0, width: 400, height: 300 };
  let windows = [{ id: "1", ...at }];
  const d = await desktop(t, (m) =>
    m.op === "view" ? { front: "1", windows } : {},
  );
  const views = new Views(() => d.hands.view());
  views.take({ width: 800 }, await d.hands.view());
  const view = views.named(views.id);
  const check = (p) => views.check(view, p, true, { tries: 2, pause: 1 });
  await check([{ x: 10, y: 10 }]);
  windows = [{ id: "1:9", ...at, width: 50 }, ...windows]; // a menu opened
  await assert.rejects(check([{ x: 10, y: 10 }]), /another window is there/);
  await check([{ x: 300, y: 10 }]);
});

test("an address opens in the browser on this desktop, on its own profile", async (t) => {
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), "proc-"));
  t.after(() => fs.rmSync(proc, { recursive: true }));
  const program = (pid, exe, line) => {
    fs.mkdirSync(path.join(proc, String(pid)));
    fs.symlinkSync(exe, path.join(proc, String(pid), "exe"));
    fs.writeFileSync(path.join(proc, String(pid), "cmdline"), line);
  };
  const url = "https://a.example/?q=1";
  const how = (pid, u) => inBrowser(pid, u, proc);
  program(
    1,
    "/opt/google/chrome/chrome",
    "chrome --x --user-data-dir=/a b --y",
  );
  program(
    2,
    "/opt/b/brave",
    "brave\0--user-data-dir=/p\0https://old.example\0",
  );
  program(3, "/opt/b/brave", "brave\0--x\0");
  program(4, "/usr/bin/python3", "python3\0--user-data-dir=/p\0");
  assert.deepEqual(how(1, url).args, ["--user-data-dir=/a b", url]);
  assert.deepEqual(how(2, url).args, ["--user-data-dir=/p", url]);
  assert.deepEqual(how(3, url), { file: "/opt/b/brave", args: [url] });
  assert.equal(how(4, url), null);
  assert.equal(how(99, url), null);

  const d = await desktop(t);
  const ran = [];
  const run = (...a) => (ran.push(a), { on() {}, unref() {} });
  // None open here: one is started, never the default browser, which may be outside.
  const fresh = (u, profile) => newBrowser(u, profile, `/mnt/c/x:${proc}`);
  const to = { run, how, fresh };
  await assert.rejects(d.hands.openUrl(url, "/prof", to), /No browser/);
  fs.writeFileSync(path.join(proc, "chromium"), "");
  await d.hands.openUrl(url, "/prof", to);
  const [file, args] = ran.pop();
  assert.equal(file, path.join(proc, "chromium"));
  assert.ok(args.includes("--user-data-dir=/prof") && args.at(-1) === url);
  d.hands.table.windows = [
    { id: 7, pid: 4, mode: "floating" },
    { id: 8, pid: 2, mode: "hidden" },
  ];
  await d.hands.openUrl(url, "/prof", to);
  await until(() => d.asked.at(-1).op === "arrange");
  assert.deepEqual(d.asked.at(-1), {
    op: "arrange",
    id: 8,
    mode: "floating",
    front: true,
  });
  assert.deepEqual(ran[0].slice(0, 2), [
    "/opt/b/brave",
    ["--user-data-dir=/p", url],
  ]);
});

test("open windows by name, as switch_to and close_window ask for them; never Opensky's own", async (t) => {
  const d = await desktop(t, () => ({}));
  const win = (id, app, title, more = {}) => ({
    id,
    pid: 100 + id,
    app,
    title,
    mode: "floating",
    front: false,
    dialog: false,
    ...more,
  });
  d.say({
    ...table(),
    windows: [
      win(1, "brave-browser", "eudaimonia.win - Brave"),
      win(2, "win.eudaimonia.Home", "AIOS"),
      win(3, "opensky", "Opensky", { pid: process.pid }),
      win(4, "foot", "Terminal"),
    ],
  });
  await until(() => d.hands.table.windows.length === 4);
  assert.deepEqual(d.hands.windowsNamed("brave"), [
    {
      id: "1",
      title: "eudaimonia.win - Brave",
      process: "brave",
      tab: null,
      exact: true,
    },
  ]);
  assert.equal(
    d.hands.windowsNamed("eudaimonia.win")[0].exact,
    true,
    "the page in front names the window",
  );
  assert.deepEqual(d.hands.windowsNamed("opensky"), []);
  assert.deepEqual(d.hands.windowsNamed(""), []);
  await d.hands.focusWindow("4");
  assert.deepEqual(d.asked.at(-1), { op: "front", id: 4, n: d.asked.at(-1).n });
  await assert.rejects(d.hands.focusWindow("9"), /gone/);
});
