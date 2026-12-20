const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Recorder, clean } = require("../app/teach");
const { loader } = require("../app/uia");

// The helper process: ready at once, and its last field after "stop".
function helper(last = []) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.killed = false;
  child.kill = () => (child.killed = true);
  child.say = (o) => child.stdout.emit("data", JSON.stringify(o) + "\n");
  child.stdin = {
    write: () => {
      for (const e of last) child.say(e);
      child.say({ end: true });
    },
  };
  queueMicrotask(() => child.say({ ready: true }));
  return child;
}

test("a demonstration is recorded between start and stop, with the sign on", async () => {
  const child = helper([{ kind: "fill", name: "Month", text: "March" }]);
  const sign = [];
  const r = new Recorder({
    spawn: () => child,
    changed: (on) => sign.push(on),
  });
  await r.start();
  assert.equal(r.recording, true);
  child.say({ kind: "click", type: "Button", name: "Export", junk: 1, t: 5 });
  child.say({ kind: "keys", text: "not a kind it knows" });
  assert.deepEqual(r.status(), { recording: true, count: 1 });
  const { events } = await r.stop();
  assert.deepEqual(events, [
    { kind: "click", t: 5, type: "Button", name: "Export" },
    { kind: "fill", t: 0, name: "Month", text: "March" },
  ]);
  assert.deepEqual(sign, [true, false]);
  assert.equal(child.killed, true);
  assert.deepEqual(r.status(), { recording: false, count: 0 });
});

test("what goes into a private box never leaves the computer", () => {
  for (const name of ["Password", "PIN", "Card number", "One-time code", "CVV"])
    assert.deepEqual(clean({ kind: "fill", name, text: "1234", t: 1 }), {
      kind: "password",
      t: 1,
    });
  assert.deepEqual(
    clean({ kind: "click", type: "Edit", name: "x", password: true }),
    { kind: "password", t: 0 },
  );
  assert.equal(clean({ kind: "fill", name: "Shipping", text: "a" }).text, "a");
});

test("a press it missed, or read late, is passed on as such", () => {
  assert.deepEqual(clean({ kind: "missed", t: 7 }), { kind: "missed", t: 7 });
  assert.equal(
    clean({ kind: "click", type: "Button", name: "More", late: true }).late,
    true,
  );
});

test("a choice from a browser's own list says so", () => {
  const e = { kind: "click", type: "ListItem", name: "18901", popup: true };
  assert.equal(clean(e).popup, true);
});

test("cancel forgets everything; a forgotten recording stops by itself but waits for done", async () => {
  let child = helper();
  const r = new Recorder({ spawn: () => child, limit: 10 });
  await r.start();
  child.say({ kind: "click", name: "A" });
  r.cancel();
  assert.deepEqual(r.status(), { recording: false, count: 0 });
  child = helper();
  await r.start();
  child.say({ kind: "click", name: "B" });
  await new Promise((ok) => setTimeout(ok, 40));
  assert.deepEqual(r.status(), { recording: false, count: 1 });
  assert.equal((await r.stop()).events[0].name, "B");
});

test("a recorder that refuses or dies says so and leaves nothing on", async () => {
  const child = helper();
  child.say = () => {};
  const r = new Recorder({ spawn: () => child });
  const starting = r.start();
  child.stdout.emit("data", '{"error":"no password information"}\n');
  await assert.rejects(starting, /no password information/);
  assert.equal(r.recording, false);
});

test("both helpers fit on a Windows command line", () => {
  for (const file of ["uia.ps1", "teach.ps1"])
    assert.ok(
      Buffer.from(loader(file), "utf16le").toString("base64").length < 32000,
      file,
    );
});
