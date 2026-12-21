const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Aios, answerOf, pauseAnswerOf, socketUrl } = require("../app/aios");
const { saveConfig, readKey, defaults } = require("../app/providers");

const FRAME = "data:image/jpeg;base64,AA==";

// The kernel end of the local-node socket.
class Kernel extends EventEmitter {
  static last;
  constructor(url) {
    super();
    Kernel.last = this;
    this.url = url;
    this.readyState = 1;
    this.sent = [];
    queueMicrotask(() => this.emit("open"));
  }
  send(raw) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    if (msg.type === "register")
      queueMicrotask(() =>
        this.emit(
          "message",
          JSON.stringify({ type: "registered", node_id: msg.node_id }),
        ),
      );
  }
  say(msg) {
    this.emit("message", JSON.stringify(msg));
  }
  close() {
    this.readyState = 3;
    this.emit("close", 1000, Buffer.alloc(0));
  }
  of(type) {
    return this.sent.filter((m) => m.type === type);
  }
}
const tick = () => new Promise((r) => setTimeout(r, 5));

function client(overrides = {}) {
  const log = { acts: [], done: [], status: [], errors: [], cancels: 0 };
  const c = new Aios(
    "device-token",
    {
      preferences: "",
      language: "auto",
      arm() {},
      disarm() {},
      preview() {},
      cancel() {
        log.cancels++;
      },
      status: (t) => log.status.push(t),
      frame: async () => FRAME,
      act: async (steps) => {
        log.acts.push(steps);
        return "Done";
      },
      error: (m) => log.errors.push(m),
      done: (m) => log.done.push(m),
      ...overrides,
    },
    Kernel,
  );
  return { c, log };
}

test("registers as a desktop device with its token in the first message, never the URL", async () => {
  const { c } = client();
  await c.connected();
  const k = Kernel.last;
  assert.equal(k.url, "wss://eudaimonia.win/api/v1/local-node/ws");
  assert.doesNotMatch(k.url, /token/);
  assert.deepEqual(k.sent[0], { type: "auth", token: "device-token" });
  assert.equal(k.sent[1].type, "register");
  assert.equal(k.sent[1].capabilities.desktop, true);
  assert.equal(
    socketUrl("http://localhost:8000"),
    "ws://localhost:8000/api/v1/local-node/ws",
  );
});

test("a request becomes a desktop turn with the screen, and the answer ends it", async () => {
  const { c, log } = client();
  await c.ask("what is on my screen");
  const k = Kernel.last;
  const [turn] = k.of("desktop_turn");
  assert.equal(turn.text, "what is on my screen");
  assert.equal(turn.frame, FRAME);
  k.say({
    type: "desktop_turn_done",
    request_id: turn.request_id,
    ok: true,
    text: "A terminal.",
  });
  await tick();
  assert.deepEqual(log.done, ["A terminal."]);
});

test("the kernel's batch is validated here again before it runs", async () => {
  const { c, log } = client();
  await c.connected();
  const k = Kernel.last;
  k.say({
    type: "desktop_act",
    request_id: "a1",
    steps: [{ action: "scroll", dy: 300 }],
  });
  k.say({
    type: "desktop_act",
    request_id: "a2",
    steps: [{ action: "click", x: 5000, y: 1 }],
  });
  await tick();
  assert.deepEqual(log.acts, [[{ action: "scroll", dy: 300 }]]);
  const byId = (id) =>
    k.of("desktop_act_result").find((m) => m.request_id === id);
  const [ok, bad] = [byId("a1"), byId("a2")];
  assert.deepEqual([ok.request_id, ok.ok], ["a1", true]);
  assert.deepEqual(
    [bad.request_id, bad.ok, bad.error],
    ["a2", false, "Invalid position"],
  );
});

test("each screenshot names its view, and a batch is run against the one it names", async () => {
  let n = 0;
  const asked = [];
  const { c } = client({
    frame: async () => (n++, FRAME),
    view: () => "v-" + n,
    act: async (steps, localOnly, view) => {
      asked.push([localOnly, view]);
      if (view === "v-1")
        throw Object.assign(Error("Not run · The screen changed"), {
          code: "stale",
        });
      return "Done";
    },
  });
  await c.ask("click send");
  const k = Kernel.last;
  assert.equal(k.of("desktop_turn")[0].view, "v-1");
  k.say({ type: "desktop_frame_request", request_id: "f1" });
  await tick();
  assert.equal(k.of("desktop_frame")[0].view, "v-2");
  const steps = [{ action: "click", x: 5, y: 5 }];
  k.say({ type: "desktop_act", request_id: "a1", steps, view: "v-1" });
  k.say({ type: "desktop_act", request_id: "a2", steps, view: "v-2" });
  k.say({ type: "desktop_act", request_id: "a3", steps }); // a recipe, or an older kernel
  await tick();
  assert.deepEqual(asked, [
    [false, "v-1"],
    [false, "v-2"],
    [false, undefined],
  ]);
  const [stale, ok] = k.of("desktop_act_result");
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "stale");
  assert.equal(ok.ok, true);
});

test("a computer that keeps no views sends none", async () => {
  const { c } = client();
  await c.ask("click send");
  assert.equal("view" in Kernel.last.of("desktop_turn")[0], false);
});

test("taking over during a batch is reported to the kernel", async () => {
  const { c } = client({
    act: async () => {
      throw Error("Paused · You took control");
    },
  });
  await c.connected();
  Kernel.last.say({
    type: "desktop_act",
    request_id: "a1",
    steps: [{ action: "click" }],
  });
  await tick();
  assert.equal(
    Kernel.last.of("desktop_act_result")[0].error,
    "Paused · You took control",
  );
});

test("an approval is answered yes or no, and reaching for the bar does not cancel it", async () => {
  const { c, log } = client();
  await c.ask("mute the call");
  const k = Kernel.last;
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({
    type: "desktop_approval",
    request_id: rid,
    approval_id: "ap1",
    summary: "click at 500,250",
  });
  await tick();
  assert.match(log.status.at(-1), /^Approve\? click at 500,250/);
  c.interrupt(); // the bar took focus
  assert.equal(k.of("desktop_cancel").length, 0);
  await c.ask("what?");
  assert.equal(k.of("desktop_approval_response").length, 0, "not an answer");
  await c.ask("Yes.");
  assert.deepEqual(k.of("desktop_approval_response")[0], {
    type: "desktop_approval_response",
    approval_id: "ap1",
    approved: true,
  });
  assert.equal(
    k.of("desktop_turn").length,
    1,
    "an answer is not a new request",
  );
});

test("after a typed yes, the approved batch waits for the keys to come up", async () => {
  // A real yes: the batch arrived 10 ms later with Enter still held, and the
  // takeover check ended the turn as "Paused · You took control".
  const order = [];
  let release;
  const { c } = client({
    settle: () => {
      order.push("settle");
      return new Promise((r) => (release = r));
    },
    act: async () => {
      order.push("act");
      return "Done";
    },
  });
  await c.ask("open notepad");
  const k = Kernel.last;
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({
    type: "desktop_approval",
    request_id: rid,
    approval_id: "ap2",
    summary: "open notepad",
  });
  await tick();
  await c.ask("yes");
  k.say({
    type: "desktop_act",
    request_id: "a9",
    steps: [{ action: "open", text: "notepad" }],
  });
  await tick();
  assert.deepEqual(order, ["settle"], "nothing runs while a key is still down");
  release();
  await tick();
  assert.deepEqual(order, ["settle", "act"]);
  k.say({
    type: "desktop_act",
    request_id: "a10",
    steps: [{ action: "wait" }],
  });
  await tick();
  assert.deepEqual(
    order,
    ["settle", "act", "act"],
    "only the batch right after the yes waits",
  );
});

test("while the kernel thinks, moving the pointer is not taking over", async () => {
  // 12-15: after clicking Yes to all, moving the mouse off the button paused the
  // request while the model looked at the opened Notepad.
  const armed = [];
  const { c } = client({ arm: (o) => armed.push(o) });
  await c.ask("open notepad");
  const k = Kernel.last;
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({ type: "desktop_status", request_id: rid, text: "Thinking…" });
  await tick();
  // A just-clicked Yes button leaves the bar focused: that is not taking over either.
  assert.deepEqual(armed.at(-1), { pointer: false, bar: false });
});

test("a device with UI Automation says so, and answers state requests", async () => {
  const asked = [];
  const { c } = client({
    state: async (q) => {
      asked.push(q);
      return {
        foreground: { title: "Untitled - Notepad", process: "Notepad" },
      };
    },
  });
  await c.connected();
  const k = Kernel.last;
  assert.equal(k.sent[1].capabilities.desktop_state, true);
  k.say({
    type: "desktop_state_request",
    request_id: "s1",
    controls: 0,
    expect: "hi",
  });
  await tick();
  assert.deepEqual(asked, [
    { controls: 0, expect: "hi", find: undefined, dialogs: undefined },
  ]);
  assert.deepEqual(k.of("desktop_state")[0], {
    type: "desktop_state",
    request_id: "s1",
    state: { foreground: { title: "Untitled - Notepad", process: "Notepad" } },
  });
  const { c: plain } = client();
  await plain.connected();
  assert.equal(Kernel.last.sent[1].capabilities.desktop_state, false);
});

test("after a yes, the first state reading waits for focus to leave the bar", async () => {
  const order = [];
  const { c } = client({
    settle: async () => order.push("settle"),
    state: async (q) => {
      order.push("state:" + q.find);
      return {
        foreground: { title: "Calculator", process: "ApplicationFrameHost" },
      };
    },
  });
  await c.ask("click seven");
  const k = Kernel.last;
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({
    type: "desktop_approval",
    request_id: rid,
    approval_id: "ap5",
    summary: 'click "Seven"',
  });
  await tick();
  await c.ask("yes");
  k.say({ type: "desktop_state_request", request_id: "s2", find: "Seven" });
  await tick();
  k.say({ type: "desktop_state_request", request_id: "s3", find: "Plus" });
  await tick();
  assert.deepEqual(order, ["settle", "state:Seven", "state:Plus"]);
});

test("stopping a turn tells the kernel", async () => {
  const { c, log } = client();
  await c.ask("open the calculator");
  const k = Kernel.last;
  c.interrupt();
  assert.equal(
    k.of("desktop_cancel")[0].request_id,
    k.of("desktop_turn")[0].request_id,
  );
  assert.equal(log.cancels, 1);
});

test("a turn's messages are ignored once it has ended", async () => {
  const { c, log } = client();
  await c.ask("first");
  const k = Kernel.last;
  const rid = k.of("desktop_turn")[0].request_id;
  c.interrupt();
  k.say({ type: "desktop_approval", request_id: rid, approval_id: "late" });
  k.say({
    type: "desktop_turn_done",
    request_id: rid,
    ok: false,
    text: "Stopped.",
    cancelled: true,
  });
  await tick();
  assert.deepEqual(log.done, []);
  assert.equal(c.approval, null);
});

test("yes and no, said the way people say them", () => {
  for (const s of [
    "yes",
    "Yes.",
    "yeah",
    "go ahead",
    "Do it!",
    "ok please",
    "Hey Opensky, yes",
  ])
    assert.equal(answerOf(s), true, s);
  for (const s of ["no", "Nope", "don't", "stop", "cancel"])
    assert.equal(answerOf(s), false, s);
  for (const s of ["yes and also delete it", "maybe", ""])
    assert.equal(answerOf(s), null, s);
  for (const s of [
    "Yes to all.",
    "yes all",
    "all",
    "Hey Opensky, yes to everything",
  ])
    assert.equal(answerOf(s), "all", s);
});

test("yes to all is sent as all, and the buttons show only while an approval waits", async () => {
  const shown = [];
  const { c } = client({ asking: (on) => shown.push(on) });
  await c.ask("write hello in notepad");
  const k = Kernel.last;
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({
    type: "desktop_approval",
    request_id: rid,
    approval_id: "ap3",
    summary: "open notepad",
  });
  await tick();
  assert.deepEqual(shown, [true]);
  await c.ask("yes to all");
  assert.deepEqual(k.of("desktop_approval_response").at(-1), {
    type: "desktop_approval_response",
    approval_id: "ap3",
    approved: true,
    all: true,
  });
  assert.deepEqual(shown, [true, false]);
  k.say({
    type: "desktop_approval",
    request_id: rid,
    approval_id: "ap4",
    summary: "type",
  });
  await tick();
  await c.ask("yes");
  assert.equal(
    k.of("desktop_approval_response").at(-1).all,
    undefined,
    "a plain yes is one batch",
  );
  k.say({ type: "desktop_turn_done", request_id: rid, ok: true, text: "Done" });
  await tick();
  assert.equal(shown.at(-1), false);
});

test("taking over pauses the turn; continue carries it on, and nothing is lost", async () => {
  // 12-15, Alex: the pause "misfires … and then loses track of what was happening".
  const shown = [];
  const { c, log } = client({ pausing: (on) => shown.push(on) });
  await c.ask("write hello in notepad");
  const k = Kernel.last;
  const rid = k.of("desktop_turn")[0].request_id;
  assert.equal(c.pause("a key is down"), true);
  assert.deepEqual(k.of("desktop_pause").at(-1), {
    type: "desktop_pause",
    request_id: rid,
    reason: "a key is down",
  });
  k.say({ type: "desktop_paused", request_id: rid, reason: "a key is down" });
  await tick();
  assert.deepEqual(shown, [true]);
  c.interrupt(); // typing in the bar is not a second takeover
  assert.equal(k.of("desktop_cancel").length, 0);
  await c.ask("continue");
  assert.deepEqual(k.of("desktop_resume").at(-1), {
    type: "desktop_resume",
    request_id: rid,
  });
  assert.equal(k.of("desktop_turn").length, 1, "the same turn, not a new one");
  assert.equal(c.settling, true, "the next look waits for the bar to let go");
  assert.deepEqual(shown, [true, false]);
  k.say({
    type: "desktop_turn_done",
    request_id: rid,
    ok: true,
    text: "Wrote hello.",
  });
  await tick();
  assert.deepEqual(log.done, ["Wrote hello."]);
});

test("a paused turn stops on stop, and anything else is a new request", async () => {
  const { c, log } = client();
  await c.ask("scroll down");
  const k = Kernel.last;
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({
    type: "desktop_paused",
    request_id: rid,
    reason: "you moved the pointer",
  });
  await tick();
  await c.ask("stop");
  assert.deepEqual(k.of("desktop_cancel").at(-1), {
    type: "desktop_cancel",
    request_id: rid,
  });
  assert.match(log.done.at(-1), /^Stopped/);

  await c.ask("open notepad");
  const rid2 = k.of("desktop_turn").at(-1).request_id;
  k.say({ type: "desktop_paused", request_id: rid2, reason: "a key is down" });
  await tick();
  const cancels = k.of("desktop_cancel").length;
  await c.ask("open calculator instead");
  assert.equal(k.of("desktop_turn").length, 3);
  assert.equal(
    k.of("desktop_cancel").length,
    cancels,
    "AIOS replaces the paused turn itself",
  );
});

test("continue and stop, said the way people say them", () => {
  for (const w of ["continue", "Go on.", "resume", "keep going", "yes"])
    assert.equal(pauseAnswerOf(w), "continue", w);
  for (const w of ["stop", "Cancel", "never mind", "no"])
    assert.equal(pauseAnswerOf(w), "stop", w);
  assert.equal(pauseAnswerOf("open calculator"), null);
});

test("the AIOS token saves to the key store, and the environment wins", () => {
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from("enc:" + s),
    decryptString: (b) => b.toString().slice(4),
  };
  const prefs = {
    provider: "aios",
    model: defaults.aios,
    key: "eyJhbGciOi.example",
    preferences: "",
  };
  const config = saveConfig({}, prefs, storage, {});
  assert.equal(config.provider, "aios");
  assert.equal(readKey("aios", config, storage, {}), "eyJhbGciOi.example");
  assert.equal(
    readKey("aios", config, storage, { AIOS_TOKEN: "from-env" }),
    "from-env",
  );
});

test("file search and open: only during a turn, only what the search found", async () => {
  const opened = [];
  const files = {
    search: async (q) => [
      {
        id: "a1",
        name: "trip notes.txt",
        folder: "~/Desktop",
        modified: "",
        exact: true,
        q,
      },
    ],
    resolve: (id) => {
      if (id !== "a1")
        throw Error("Opensky only opens a file its own last search found.");
      return "/home/x/Desktop/trip notes.txt";
    },
  };
  const { c } = client({ files, openPath: async (f) => (opened.push(f), "") });
  await c.ask("find trip notes and open it");
  const k = Kernel.last;
  assert.equal(k.of("register")[0].capabilities.desktop_files, true);
  await k.say({
    type: "desktop_files_request",
    request_id: "q1",
    name: "trip notes",
    folder: "",
  });
  await tick();
  assert.deepEqual(
    k
      .of("desktop_files")
      .at(-1)
      .files.map((f) => f.name),
    ["trip notes.txt"],
  );
  await k.say({ type: "desktop_open_file", request_id: "q2", id: "zz" });
  await tick();
  assert.deepEqual(k.of("desktop_open_result").at(-1), {
    type: "desktop_open_result",
    request_id: "q2",
    ok: false,
    error: "Opensky only opens a file its own last search found.",
  });
  await k.say({ type: "desktop_open_file", request_id: "q3", id: "a1" });
  await tick();
  assert.equal(k.of("desktop_open_result").at(-1).ok, true);
  assert.deepEqual(opened, ["/home/x/Desktop/trip notes.txt"]);
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({
    type: "desktop_turn_done",
    request_id: rid,
    ok: true,
    text: "Opened.",
  });
  await tick();
  await k.say({ type: "desktop_open_file", request_id: "q4", id: "a1" });
  await tick();
  assert.equal(
    k.of("desktop_open_result").at(-1).error,
    "No request is running.",
  );
  assert.equal(opened.length, 1);
});

test("the request's words travel alone; settings go apart", async () => {
  // 12-15: the language line went in front of every request and no AIOS recipe ever matched.
  const { c } = client({
    preferences: "Reply in the language of the latest request.",
  });
  await c.ask("find payroll.png in documents and open it");
  const turn = Kernel.last.of("desktop_turn")[0];
  assert.equal(turn.text, "find payroll.png in documents and open it");
  assert.equal(
    turn.preferences,
    "Reply in the language of the latest request.",
  );
});

test("web addresses: opened only during a request, only http(s), never with a login", async () => {
  const { webAddress } = require("../app/aios");
  assert.equal(
    webAddress("https://github.com/x?y=1"),
    "https://github.com/x?y=1",
  );
  for (const bad of [
    "javascript:alert(1)",
    "file:///C:/Windows",
    "https://a:b@bank.example",
    "ms-settings:",
    "nope",
  ])
    assert.throws(() => webAddress(bad), undefined, bad);
  const opened = [];
  const { c } = client({ openUrl: async (u) => opened.push(u) });
  await c.ask("go to github.com");
  const k = Kernel.last;
  assert.equal(k.of("register")[0].capabilities.desktop_urls, true);
  await k.say({
    type: "desktop_open_url",
    request_id: "u1",
    url: "file:///C:/Windows/system32/calc.exe",
  });
  await tick();
  assert.equal(k.of("desktop_open_result").at(-1).ok, false);
  await k.say({
    type: "desktop_open_url",
    request_id: "u2",
    url: "https://github.com",
  });
  await tick();
  assert.equal(k.of("desktop_open_result").at(-1).ok, true);
  assert.deepEqual(opened, ["https://github.com/"]);
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({
    type: "desktop_turn_done",
    request_id: rid,
    ok: true,
    text: "Opened.",
  });
  await tick();
  await k.say({
    type: "desktop_open_url",
    request_id: "u3",
    url: "https://github.com",
  });
  await tick();
  assert.equal(
    k.of("desktop_open_result").at(-1).error,
    "No request is running.",
  );
  assert.equal(opened.length, 1);
});

test("the page is read only while a request runs", async () => {
  const reads = [];
  const { c } = client({
    page: async (n) => (
      reads.push(n),
      {
        title: "T",
        url: "https://a.example",
        process: "brave",
        text: "hi",
        truncated: false,
      }
    ),
  });
  await c.ask("summarize this page");
  const k = Kernel.last;
  assert.equal(k.of("register")[0].capabilities.desktop_page, true);
  await k.say({
    type: "desktop_page_request",
    request_id: "g1",
    max_chars: 12000,
  });
  await tick();
  assert.equal(k.of("desktop_page").at(-1).page.text, "hi");
  assert.deepEqual(reads, [12000]);
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({ type: "desktop_turn_done", request_id: rid, ok: true, text: "Done" });
  await tick();
  await k.say({
    type: "desktop_page_request",
    request_id: "g2",
    max_chars: 12000,
  });
  await tick();
  assert.equal(k.of("desktop_page").at(-1).error, "No request is running.");
  assert.equal(reads.length, 1);
});

test("window search and switching only while a request runs", async () => {
  const calls = [];
  const windows = {
    search: async (n) => (
      calls.push(["search", n]),
      [{ id: "w1", title: "Outlook", process: "OUTLOOK", exact: true }]
    ),
    focus: async (id) => calls.push(["focus", id]),
  };
  const { c } = client({ windows });
  await c.ask("switch to outlook");
  const k = Kernel.last;
  assert.equal(k.of("register")[0].capabilities.desktop_windows, true);
  await k.say({
    type: "desktop_windows_request",
    request_id: "s1",
    name: "outlook",
  });
  await tick();
  assert.equal(k.of("desktop_windows").at(-1).windows[0].title, "Outlook");
  await k.say({ type: "desktop_focus_window", request_id: "s2", id: "w1" });
  await tick();
  assert.equal(k.of("desktop_open_result").at(-1).ok, true);
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({ type: "desktop_turn_done", request_id: rid, ok: true, text: "Done" });
  await tick();
  await k.say({ type: "desktop_focus_window", request_id: "s3", id: "w1" });
  await tick();
  assert.equal(
    k.of("desktop_open_result").at(-1).error,
    "No request is running.",
  );
  assert.deepEqual(calls, [
    ["search", "outlook"],
    ["focus", "w1"],
  ]);
});

test("pressing a control: only while a request runs, and a failure says if it may have pressed", async () => {
  const calls = [];
  const { c } = client({
    press: async (ref, on) => {
      calls.push([ref, on]);
      if (ref === "gone")
        throw Object.assign(Error("Not pressed"), { code: "not_pressed" });
      if (ref === "late") throw Error("UI Automation did not answer.");
      return true;
    },
  });
  await c.connected();
  const k = Kernel.last;
  const press = async (ref, on) => {
    k.say({ type: "desktop_press", request_id: "p", ref, on });
    await tick();
    const { type, request_id, ...rest } = k.of("desktop_press_result").at(-1);
    return rest;
  };
  assert.equal((await press("a")).code, "not_pressed");
  assert.deepEqual(calls, []);
  await c.ask("click send");
  assert.deepEqual(await press("a", true), { ok: true, pressed: true });
  assert.equal((await press("gone")).code, "not_pressed");
  assert.deepEqual(await press("late"), {
    ok: false,
    error: "UI Automation did not answer.",
  });
  assert.deepEqual(calls[0], ["a", true]);
});

test("marks only while a request runs", async () => {
  const { c } = client({
    marks: async (max, types) => [
      { type: "Button", name: "Save", x: 1, y: 2, w: 30, h: 20, max, types },
    ],
  });
  await c.ask("click save");
  const k = Kernel.last;
  assert.equal(k.of("register")[0].capabilities.desktop_marks, true);
  await k.say({
    type: "desktop_marks_request",
    request_id: "m1",
    max: 80,
    types: ["Button"],
  });
  await tick();
  assert.equal(k.of("desktop_marks").at(-1).marks[0].max, 80);
  assert.deepEqual(k.of("desktop_marks").at(-1).marks[0].types, ["Button"]);
  assert.equal(k.of("desktop_marks").at(-1).request_id, "m1");
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({ type: "desktop_turn_done", request_id: rid, ok: true, text: "Done" });
  await tick();
  await k.say({ type: "desktop_marks_request", request_id: "m2", max: 80 });
  await tick();
  assert.equal(k.of("desktop_marks").at(-1).error, "No request is running.");
});

test("power only while a request runs, and only if this computer offers it", async () => {
  const asked = [];
  const { c } = client({ power: (a) => asked.push(a) });
  await c.ask("restart the computer");
  const k = Kernel.last;
  assert.equal(k.of("register")[0].capabilities.desktop_power, true);
  await k.say({ type: "desktop_power", request_id: "p1", action: "restart" });
  await tick();
  assert.equal(k.of("desktop_power_result").at(-1).ok, true);
  assert.deepEqual(asked, ["restart"]);
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({ type: "desktop_turn_done", request_id: rid, ok: true, text: "Done" });
  await tick();
  await k.say({ type: "desktop_power", request_id: "p2", action: "restart" });
  await tick();
  assert.equal(
    k.of("desktop_power_result").at(-1).error,
    "No request is running.",
  );
  assert.deepEqual(asked, ["restart"]);
});

test("folder lookup only while a request runs", async () => {
  const { c } = client({
    folder: async (f) => ({
      path: "C:\\Users\\p\\Documents",
      shown: "~/Documents",
      f,
    }),
  });
  await c.ask("save it as notes");
  const k = Kernel.last;
  assert.equal(k.of("register")[0].capabilities.desktop_folders, true);
  await k.say({
    type: "desktop_folder_request",
    request_id: "f1",
    folder: "documents",
  });
  await tick();
  assert.equal(k.of("desktop_folder").at(-1).shown, "~/Documents");
  const rid = k.of("desktop_turn")[0].request_id;
  k.say({ type: "desktop_turn_done", request_id: rid, ok: true, text: "Done" });
  await tick();
  await k.say({
    type: "desktop_folder_request",
    request_id: "f2",
    folder: "documents",
  });
  await tick();
  assert.equal(k.of("desktop_folder").at(-1).error, "No request is running.");
});

test("watching starts only on the person's own words, while a request runs", async () => {
  const did = [];
  const teach = {
    start: async () => did.push("start"),
    stop: async () => ({ events: [{ kind: "click" }], full: false }),
    cancel: () => did.push("cancel"),
    status: () => ({ recording: false, count: 1 }),
  };
  const { c } = client({ teach });
  await c.ask("what is on my screen");
  const k = Kernel.last;
  assert.equal(k.of("register")[0].capabilities.desktop_teach, true);
  const teaching = async (action) => {
    k.say({ type: "desktop_teach", request_id: action, action });
    await tick();
    return k.of("desktop_teach_result").at(-1);
  };
  assert.match((await teaching("start")).error, /did not ask to be watched/);
  assert.deepEqual(did, []);
  const end = () =>
    k.say({
      type: "desktop_turn_done",
      request_id: k.of("desktop_turn").at(-1).request_id,
      ok: true,
      text: "Done",
    });
  end();
  await tick();
  assert.equal((await teaching("stop")).error, "No request is running.");
  await c.ask("watch me do the invoices");
  assert.equal((await teaching("start")).ok, true);
  assert.deepEqual(did, ["start"]);
  assert.deepEqual((await teaching("stop")).events, [{ kind: "click" }]);
  end();
});

const WAV = "data:audio/wav;base64,UklGRg==";
async function voiced(overrides) {
  const { c, log } = client(overrides);
  c.localWhisper = () => Promise.reject(Error("not here"));
  await c.voiceReady();
  return { c, log };
}

test("without Whisper here, a recording goes to AIOS and its words are asked as if typed", async () => {
  const { c } = await voiced();
  const asked = c.ask(null, WAV);
  await tick();
  const [sent] = Kernel.last.of("desktop_speech");
  assert.equal(sent.audio, WAV);
  assert.equal(Kernel.last.of("desktop_turn").length, 0);
  Kernel.last.say({
    type: "desktop_transcript",
    request_id: sent.request_id,
    text: "Close the browser.",
  });
  await asked;
  assert.equal(Kernel.last.of("desktop_turn")[0].text, "Close the browser");
  c.close();
});

test("a spoken yes answers the question that waits, and what was not heard answers nothing", async () => {
  const { c, log } = await voiced();
  await c.ask("send the email");
  Kernel.last.say({
    type: "desktop_approval",
    request_id: Kernel.last.of("desktop_turn")[0].request_id,
    approval_id: "a1",
    summary: "click Send",
  });
  await tick();
  const say = async (reply) => {
    const asked = c.ask(null, WAV);
    await tick();
    const { request_id } = Kernel.last.of("desktop_speech").at(-1);
    Kernel.last.say({ type: "desktop_transcript", request_id, ...reply });
    await asked;
  };
  await say({ error: "Voice is busy. Say it again." });
  await say({ text: "" });
  await say({ text: "Yesterday it rained." });
  await say({ text: "Yeah." }); // what a spoken "no" was heard as
  assert.equal(Kernel.last.of("desktop_approval_response").length, 0);
  assert.equal(log.errors.length, 0, "the request goes on");
  assert.ok(
    log.status.includes(
      "Voice is busy. Say it again. · Approve? click Send · yes, yes to all or no",
    ),
    "with the question, which still waits",
  );
  await say({ text: "Yes." });
  assert.equal(Kernel.last.of("desktop_approval_response")[0].approved, true);
  c.close();
});

test("a spoken yes is for the question there was when it was said, and for no other", async () => {
  const { c, log } = await voiced();
  await c.ask("send the emails");
  const { request_id } = Kernel.last.of("desktop_turn")[0];
  const question = async (approval_id, summary) => {
    Kernel.last.say({
      type: "desktop_approval",
      request_id,
      approval_id,
      summary,
    });
    await tick();
  };
  const loud = Buffer.alloc(640, 20);
  const yes = async (between) => {
    c.hold();
    for (let i = 0; i < 10; i++) c.audio(loud);
    assert.equal(c.speech.letGo(), true);
    await tick();
    await between?.();
    Kernel.last.say({
      type: "desktop_transcript",
      request_id: Kernel.last.of("desktop_speech").at(-1).request_id,
      text: "Yes.",
    });
    await tick();
  };
  const answered = () =>
    Kernel.last.of("desktop_approval_response").map((m) => m.approval_id);
  const closed = (approval_id) => {
    Kernel.last.say({
      type: "desktop_approval_closed",
      request_id,
      approval_id,
    });
    return tick();
  };

  await question("a1", "send it to Ada");
  await yes(async () => {
    await closed("a1");
    await question("a2", "delete them all");
  });
  assert.deepEqual(
    answered(),
    [],
    "a yes to the first is not one to the second",
  );
  assert.match(log.status.at(-1), /new one · Approve\? delete them all/);
  await yes(() => closed("a2"));
  assert.deepEqual(answered(), []);
  assert.equal(Kernel.last.of("desktop_turn").length, 1, "nor a new request");
  await question("a3", "send it to Bob");
  await yes();
  assert.deepEqual(answered(), ["a3"]);
  c.close();
});

test("with no request running, words that did not come end it with the reason", async () => {
  const { c, log } = await voiced();
  for (const [reply, said] of [
    [{ text: "" }, "I did not catch that. Say it again."],
    [{ error: "Voice is busy. Say it again." }, "Voice is busy. Say it again."],
  ]) {
    const asked = c.ask(null, WAV);
    await tick();
    const { request_id } = Kernel.last.of("desktop_speech").at(-1);
    Kernel.last.say({ type: "desktop_transcript", request_id, ...reply });
    await asked;
    assert.equal(log.done.at(-1), said);
  }
  assert.equal(Kernel.last.of("desktop_turn").length, 0);
  c.close();
});

test("with Whisper here, no recording leaves this computer", async () => {
  const { c } = client();
  c.localWhisper = () => Promise.resolve();
  await c.voiceReady();
  assert.equal(c.localVoice, true);
  await c.connected();
  await c.ask(null, WAV); // nothing answers on the local port in a test: no words
  assert.equal(Kernel.last.of("desktop_speech").length, 0);
  c.close();
});

const { pointed: pointedAt, under } = require("../app/point");
test("what is under the pointer: the smallest control there, never a password box", async () => {
  const box = (name, x, y, w, h, more) => ({
    type: "Button",
    name,
    x,
    y,
    w,
    h,
    ...more,
  });
  const marks = [
    box("Row", 0, 100, 1000, 100),
    box("Reply", 400, 120, 50, 30),
    box("", 600, 120, 50, 30, { type: "Edit", password: true }),
  ];
  assert.equal(under(marks, [410, 130]).name, "Reply");
  assert.equal(under(marks, [610, 130]).name, "Row");
  assert.equal(under(marks, [10, 10]), null);
  const second = { x: 1920, y: 0, width: 1000, height: 500 };
  const at = (x, y) => pointedAt({ x, y }, second, async () => marks);
  assert.deepEqual(await at(2330, 65), {
    at: [410, 130],
    type: "Button",
    name: "Reply",
  });
  assert.deepEqual(await at(1930, 5), { at: [10, 10] });
  assert.equal(await at(100, 65), null, "on the other display");
  const failing = async () => {
    throw Error("no reader");
  };
  assert.deepEqual(await pointedAt({ x: 2330, y: 65 }, second, failing), {
    at: [410, 130],
  });
});

test("words that point take along what the pointer was on when they were begun, and others do not", async () => {
  const spots = [{ at: [1, 1], type: "Button", name: "Reply" }, { at: [9, 9] }];
  let looks = 0;
  const { c } = await voiced({ point: async () => spots[looks++] });
  const say = async (text) => {
    c.hold();
    for (let i = 0; i < 10; i++) c.audio(Buffer.alloc(640, 20));
    c.speech.letGo();
    await tick();
    Kernel.last.say({
      type: "desktop_transcript",
      request_id: Kernel.last.of("desktop_speech").at(-1).request_id,
      text,
    });
    await tick();
    return Kernel.last.of("desktop_turn").at(-1);
  };
  assert.deepEqual((await say("Click this.")).pointed, spots[0]);
  assert.equal(looks, 1, "looked once, as the key went down");
  assert.equal("pointed" in (await say("Scroll down a page and stop")), false);
  await c.ask("what is on my screen");
  assert.equal(looks, 2, "typed words that do not point: nothing is read");
  c.close();
});
