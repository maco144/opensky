const test = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const { Surfaces, displayOf } = require("../app/surfaces");
const { saveConfig } = require("../app/providers");

const displays = [
  { id: 1, primary: true, x: 0, y: 0, width: 3840, height: 2088 },
  { id: 2, primary: false, x: -2160, y: -791, width: 2160, height: 3780 },
];
const win = (hwnd, app, x = 10, more = {}) => ({
  hwnd,
  app,
  title: app + " title",
  mode: "floating",
  x,
  y: 20,
  width: 800,
  height: 600,
  front: false,
  ...more,
});
const until = async (ok) => {
  for (let i = 0; i < 200 && !ok(); i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), "timed out");
};

function rig(windows, { held = () => false, apply } = {}) {
  const sockets = [];
  class Socket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.sent = [];
      this.readyState = 1;
      sockets.push(this);
    }
    send(m) {
      this.sent.push(JSON.parse(m));
    }
    close() {
      this.closed = true;
    }
    say(m) {
      this.emit("message", JSON.stringify(m));
    }
  }
  const applied = [];
  const link = new Surfaces(
    {
      token: "tok",
      displays: () => displays,
      held,
      arrange: {
        list: () => windows.map((w) => ({ ...w })),
        apply: async (hwnd, to) => {
          applied.push([hwnd, to]);
          if (apply) return apply(hwnd, to);
          Object.assign(
            windows.find((w) => w.hwnd === hwnd),
            to,
          );
        },
      },
    },
    Socket,
  );
  link.start();
  const ws = sockets[0];
  ws.emit("open");
  ws.say({ type: "registered" });
  return { link, ws, sockets, applied };
}
const of = (ws, type) => ws.sent.filter((m) => m.type === type);

test("it registers as a device that can only arrange windows, token not in the address", () => {
  const { link, ws } = rig([win(7, "Notepad")]);
  assert.ok(!ws.url.includes("tok"));
  assert.deepEqual(ws.sent[0], { type: "auth", token: "tok" });
  const caps = ws.sent[1].capabilities;
  assert.equal(caps.desktop_surfaces, true);
  assert.equal(caps.desktop, undefined);
  link.stop();
});

test("windows are reported once, again when one moves, and handles stay here", () => {
  const windows = [win(777123, "Notepad"), win(8, "Brave", -2000)];
  const { link, ws } = rig(windows);
  link.report();
  assert.equal(of(ws, "desktop_surfaces").length, 1);
  const [first] = of(ws, "desktop_surfaces");
  assert.deepEqual(
    first.surfaces.map((s) => [s.app, s.display]),
    [
      ["Notepad", 1],
      ["Brave", 2],
    ],
  );
  assert.ok(!JSON.stringify(first).includes("777123"));
  windows[0].x = 500;
  link.report();
  const second = of(ws, "desktop_surfaces")[1];
  assert.equal(second.surfaces[0].id, first.surfaces[0].id);
  assert.equal(second.surfaces[0].x, 500);
  link.stop();
});

test("a title that keeps changing is not a message every time", () => {
  const windows = [win(7, "Brave")];
  const { link, ws } = rig(windows);
  windows[0].title = "00:01";
  link.report();
  assert.equal(of(ws, "desktop_surfaces").length, 1);
  link.at -= 6000;
  link.report();
  assert.equal(of(ws, "desktop_surfaces")[1].surfaces[0].title, "00:01");
  link.stop();
});

test("a move is applied and answered with where the windows are now", async () => {
  const { link, ws, applied } = rig([win(7, "Notepad")]);
  const id = of(ws, "desktop_surfaces")[0].surfaces[0].id;
  const to = { mode: "floating", x: 0, y: 0, width: 1920, height: 2088 };
  ws.say({
    type: "desktop_arrange",
    request_id: "r1",
    moves: [{ id, ...to, front: true, extra: 1 }],
  });
  await until(() => of(ws, "desktop_arrange_result").length);
  assert.deepEqual(applied, [[7, { ...to, front: true }]]);
  const [r] = of(ws, "desktop_arrange_result");
  assert.equal(r.ok, true);
  assert.equal(r.request_id, "r1");
  assert.equal(r.surfaces[0].width, 1920);
  link.stop();
});

test("nothing moves while a key is held, and unknown windows or moves are refused", async () => {
  let down = true;
  const { link, ws, applied } = rig([win(7, "Notepad")], { held: () => down });
  const id = of(ws, "desktop_surfaces")[0].surfaces[0].id;
  const go = (request_id, moves) =>
    ws.say({ type: "desktop_arrange", request_id, moves });
  const results = () => of(ws, "desktop_arrange_result");
  go("busy", [{ id, mode: "minimized" }]);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(applied.length, 0);
  down = false;
  await until(() => results().length === 1);
  assert.equal(applied.length, 1);
  go("gone", [{ id: "w-nope", mode: "minimized" }]);
  go("bad", [{ id, mode: "floating", x: 1 }]);
  go("odd", [{ id, mode: "closed" }]);
  go("look", []);
  await until(() => results().length === 5);
  assert.deepEqual(
    results().map((r) => r.ok),
    [true, false, false, false, true],
  );
  assert.equal(applied.length, 1);
  link.stop();
});

test("a failed move stops the batch and says which one", async () => {
  const { link, ws, applied } = rig([win(1, "A"), win(2, "B"), win(3, "C")], {
    apply: (h) => {
      if (h === 2) throw Error("Windows did not allow moving this window.");
    },
  });
  const ids = of(ws, "desktop_surfaces")[0].surfaces.map((s) => s.id);
  ws.say({
    type: "desktop_arrange",
    request_id: "r",
    moves: ids.map((id) => ({ id, mode: "minimized" })),
  });
  await until(() => of(ws, "desktop_arrange_result").length);
  const [r] = of(ws, "desktop_arrange_result");
  assert.deepEqual(
    r.results.map((x) => x.ok),
    [true, false],
  );
  assert.deepEqual(
    applied.map(([h]) => h),
    [1, 2],
  );
  link.stop();
});

test("a refused token is not tried again; stopping closes the link", () => {
  const { link, ws, sockets } = rig([win(7, "Notepad")]);
  ws.emit("close", 4001);
  assert.equal(link.on, false);
  assert.equal(sockets.length, 1);
  const other = rig([win(7, "Notepad")]);
  other.link.stop();
  assert.equal(other.ws.closed, true);
});

test("a window across two displays is on the one that shows most of it", () => {
  assert.equal(
    displayOf({ x: -300, y: 0, width: 800, height: 500 }, displays),
    1,
  );
  assert.equal(
    displayOf({ x: -700, y: 0, width: 800, height: 500 }, displays),
    2,
  );
  assert.equal(displayOf({ x: 9000, y: 0, width: 8, height: 5 }, displays), 1);
});

test("the setting is off until ticked, and another connection's save keeps it", () => {
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s),
  };
  const aios = { provider: "aios", model: "kernel", key: "t", preferences: "" };
  const save = (was, prefs) => saveConfig(was, prefs, storage, {});
  assert.equal(save({}, aios).aiosWindows, false);
  const on = save({}, { ...aios, aiosWindows: true });
  assert.equal(on.aiosWindows, true);
  assert.equal(save(on, aios).aiosWindows, true);
  assert.equal(save(on, { ...aios, aiosWindows: false }).aiosWindows, false);
});
