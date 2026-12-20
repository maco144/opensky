const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const { Uia, clean } = require("../app/uia");

// A PowerShell helper that answers like the real one.
function fakeSpawn(answer, log = []) {
  return (cmd, args) => {
    log.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => child.emit("exit");
    child.stdin = {
      write(line) {
        const req = JSON.parse(line);
        const reply = answer(req);
        if (reply !== undefined)
          setImmediate(() =>
            child.stdout.emit("data", JSON.stringify(reply) + "\n"),
          );
      },
    };
    setImmediate(() => child.stdout.emit("data", '{"ready":true}\n'));
    return child;
  };
}

test("one warm helper, started with an encoded script, answers each reading", async () => {
  const log = [];
  const uia = new Uia(
    fakeSpawn(
      (req) => ({
        foreground: { title: "Untitled - Notepad", process: "Notepad", pid: 7 },
        focused: {
          type: "Document",
          name: "Text editor",
          password: false,
          length: 0,
          contains: req.expect === "" ? undefined : true,
        },
        controls: [],
      }),
      log,
    ),
  );
  const a = await uia.snapshot();
  const b = await uia.snapshot({ expect: "hello world" });
  assert.equal(log.length, 1, "started once");
  assert.equal(log[0].cmd, "powershell.exe");
  assert.ok(log[0].args.includes("-EncodedCommand"));
  assert.deepEqual(a.foreground, {
    title: "Untitled - Notepad",
    process: "Notepad",
  });
  assert.equal(a.focused.length, 0);
  assert.equal(b.focused.contains, true);
  uia.close();
});

test("a hung reading fails and the next one starts a fresh helper", async () => {
  const log = [];
  let hang = true;
  const uia = new Uia(
    fakeSpawn(
      () =>
        hang
          ? undefined
          : { foreground: { title: "x", process: "y" }, controls: [] },
      log,
    ),
    50,
  );
  await assert.rejects(uia.snapshot(), /did not answer/);
  hang = false;
  const ok = await uia.snapshot();
  assert.equal(ok.foreground.process, "y");
  assert.equal(log.length, 2);
  uia.close();
});

test("only typed, capped fields leave, never a password field's name, never off-screen controls", () => {
  const out = clean({
    foreground: {
      title: "t".repeat(500),
      process: "Notepad",
      pid: 3,
      extra: "x",
    },
    focused: {
      type: "Edit",
      name: "Password",
      password: true,
      length: 9,
      tail: "secret",
    },
    controls: [
      { type: "Button", name: "Save", x: 10, y: 20, w: 30, h: 40 },
      {
        type: "TabItem",
        name: "Other monitor",
        x: -900,
        y: -500,
        w: 50,
        h: 40,
      },
      { type: "Button", name: "", x: 1, y: 1, w: 1, h: 1 },
    ],
  });
  assert.equal(out.foreground.title.length, 200);
  assert.equal(out.foreground.pid, undefined);
  assert.equal(out.focused.name, "");
  assert.equal(out.focused.tail, undefined);
  assert.deepEqual(
    out.controls.map((c) => c.name),
    ["Save"],
  );
  assert.equal(
    out.matches,
    undefined,
    "no matches unless a name was asked for",
  );
  const found = clean({
    foreground: { title: "Calculator", process: "ApplicationFrameHost" },
    matches: [
      {
        type: "Button",
        name: "Seven",
        enabled: true,
        exact: true,
        x: 100,
        y: 600,
        w: 80,
        h: 60,
      },
      {
        type: "Button",
        name: "Off screen",
        enabled: true,
        exact: true,
        x: -50,
        y: 0,
        w: 10,
        h: 10,
      },
    ],
  });
  assert.deepEqual(found.matches, [
    {
      type: "Button",
      name: "Seven",
      enabled: true,
      exact: true,
      x: 100,
      y: 600,
      w: 80,
      h: 60,
    },
  ]);
});

test("a check box says whether it is ticked; only a true or false passes", () => {
  const box = (checked) => ({
    type: "CheckBox",
    name: "Remember me",
    enabled: true,
    exact: true,
    x: 10,
    y: 10,
    w: 20,
    h: 20,
    ...(checked === undefined ? {} : { checked }),
  });
  const out = clean({
    foreground: { title: "Sign in", process: "brave" },
    matches: [box(true), box(false), box(undefined), box("yes")],
  });
  assert.deepEqual(
    out.matches.map((m) => m.checked),
    [true, false, undefined, undefined],
  );
  assert.equal("checked" in out.matches[2], false);
});

test("the page in front comes back as tidy, capped text", async () => {
  const asked = [];
  const uia = new Uia(
    fakeSpawn((req) => {
      asked.push(req);
      return req.op === "page"
        ? {
            id: req.id,
            page: {
              title: "Cable - Brave",
              url: "https://shop.example.com/cable",
              process: "brave",
              text:
                "USB-C cable  \r\n\r\n\r\n\r\nPrice: $12.99" +
                "x".repeat(20000),
              truncated: true,
              secret: "not passed on",
              folded: ["Hours of Operation", 7, " ", "y".repeat(200)],
            },
          }
        : { id: req.id, foreground: { title: "", process: "" } };
    }),
  );
  const page = await uia.page({ maxChars: 600 });
  assert.deepStrictEqual(asked.at(-1), { id: 1, op: "page", max: 600 });
  assert.strictEqual(page.title, "Cable - Brave");
  assert.strictEqual(page.url, "https://shop.example.com/cable");
  assert.ok(page.text.startsWith("USB-C cable\n\nPrice: $12.99"));
  assert.ok(page.text.length <= 600);
  assert.strictEqual(page.truncated, true);
  assert.strictEqual(page.secret, undefined);
  assert.deepStrictEqual(page.folded, ["Hours of Operation", "y".repeat(120)]);
  uia.close();
});

test("a page that cannot be read says why", async () => {
  const uia = new Uia(
    fakeSpawn((req) => ({
      id: req.id,
      error: "The window in front is not a browser.",
    })),
  );
  await assert.rejects(uia.page(), /not a browser/);
  uia.close();
});

test("windows come back with ids, never handles, and only the last search's ids focus", async () => {
  const asked = [];
  const uia = new Uia(
    fakeSpawn((req) => {
      asked.push(req);
      if (req.op === "windows")
        return {
          id: req.id,
          windows: [
            {
              hwnd: 4242,
              title: "Inbox - Gmail - Brave",
              process: "brave",
              tab: "Inbox - Gmail",
              exact: false,
            },
            { hwnd: 77, title: "Outlook", process: "OUTLOOK", exact: true },
          ],
        };
      if (req.op === "focus") return { id: req.id, ok: req.hwnd === 4242 };
      return { id: req.id };
    }),
  );
  const found = await uia.windows({ name: "gmail" });
  assert.strictEqual(found.length, 2);
  assert.ok(!JSON.stringify(found).includes("4242"), "no window handle leaves");
  assert.strictEqual(found[0].tab, "Inbox - Gmail");
  await uia.focus(found[0].id);
  assert.deepStrictEqual(asked.at(-1), {
    id: asked.at(-1).id,
    op: "focus",
    hwnd: 4242,
  });
  await assert.rejects(uia.focus("nope"), /own last search/);
  await assert.rejects(uia.focus(found[1].id), /did not come to the front/);
  const again = await uia.windows({ name: "outlook" });
  await assert.rejects(
    uia.focus(found[0].id),
    /own last search/,
    "a new search forgets old ids",
  );
  assert.ok(again.length);
  uia.close();
});

test("the helper's command line stays well inside Windows' limit and carries the whole script", () => {
  const zlib = require("node:zlib");
  const { loader } = require("../app/uia");
  const encoded = Buffer.from(loader(), "utf16le").toString("base64");
  assert.ok(
    encoded.length < 27000, // Windows refuses 32,767
    `command line is ${encoded.length} characters`,
  );
  const gz = loader().match(/FromBase64String\('([^']+)'\)/)[1];
  const back = zlib.gunzipSync(Buffer.from(gz, "base64")).toString("utf8");
  const fs = require("node:fs");
  const whole = fs.readFileSync(
    require("node:path").join(__dirname, "..", "app", "uia.ps1"),
    "utf8",
  );
  const code = whole
    .split("\n")
    .filter((l) => !/^\s*(#|\/\/)/.test(l))
    .join("\n");
  assert.strictEqual(back, code, "every line but the comment lines");
});

test("folder answers only for the six own folders, with where it is shown", async () => {
  const os = require("node:os");
  const path = require("node:path");
  const asked = [];
  const docs = path.join(os.homedir(), "OneDrive", "Documents");
  const uia = new Uia(
    fakeSpawn((req) => {
      asked.push(req);
      return req.op === "folder" ? { id: req.id, path: docs } : { id: req.id };
    }),
  );
  assert.deepStrictEqual(await uia.folder("Documents"), {
    path: docs,
    shown: "~/OneDrive/Documents",
  });
  await assert.rejects(uia.folder("AppData"), /only into Desktop, Documents/);
  await assert.rejects(uia.folder("../Startup"), /only into/);
  assert.equal(
    asked.filter((r) => r.op === "folder").length,
    1,
    "nothing else reaches the helper",
  );
  uia.close();
});

test("the focused control's automation id passes through, capped", () => {
  const out = clean({
    foreground: { title: "Save as", process: "Notepad" },
    focused: { type: "Pane", name: "notes", password: false, id: "1001" },
  });
  assert.deepStrictEqual(out.focused, {
    type: "Pane",
    name: "notes",
    password: false,
    id: "1001",
  });
  const none = clean({
    foreground: {},
    focused: { type: "Edit", name: "", password: false, id: "" },
  });
  assert.ok(!("id" in none.focused));
});

test("marks: boxes of the visible controls; a password field gives no name, off-screen boxes drop", async () => {
  const asked = [];
  const uia = new Uia(
    fakeSpawn((req) => {
      asked.push(req);
      return {
        id: req.id,
        marks: [
          { type: "Button", name: "Save", x: 100, y: 200, w: 40, h: 20 },
          {
            type: "Edit",
            name: "Password",
            password: true,
            x: 100,
            y: 250,
            w: 200,
            h: 20,
          },
          { type: "Button", name: "Gone", x: -40, y: 10, w: 20, h: 20 },
        ],
      };
    }),
  );
  const marks = await uia.marks({ max: 500 });
  assert.equal(asked[0].op, "marks");
  assert.equal(asked[0].max, 120, "at most 120 asked for");
  assert.deepEqual(marks, [
    { type: "Button", name: "Save", x: 100, y: 200, w: 40, h: 20 },
    { type: "Edit", name: "", password: true, x: 100, y: 250, w: 200, h: 20 },
  ]);
  uia.close();
});

test("marks of some types only: known ones are passed on, and more of them are read", async () => {
  const asked = [];
  const uia = new Uia(
    fakeSpawn((req) => {
      asked.push(req);
      return {
        id: req.id,
        marks: Array.from({ length: 200 }, (_, i) => ({
          type: "CheckBox",
          name: "Box " + i,
          x: 1,
          y: 2,
          w: 30,
          h: 20,
        })),
      };
    }),
  );
  const marks = await uia.marks({
    max: 500,
    types: ["CheckBox", "Document", 7],
  });
  assert.deepEqual(asked[0].types, ["CheckBox"]);
  assert.equal(asked[0].max, 300);
  assert.equal(marks.length, 200);
  await uia.marks({ max: 500, types: ["Document"] });
  assert.equal("types" in asked[1], false, "nothing known: every type");
  assert.equal(asked[1].max, 120);
  uia.close();
});

test("boxes are measured on the display AIOS works on; bad bounds fall back to the primary", async () => {
  const asked = [];
  const uia = new Uia(
    fakeSpawn((req) => {
      asked.push(req);
      return req.op === "marks"
        ? { id: req.id, marks: [] }
        : { id: req.id, foreground: { title: "x", process: "y" } };
    }),
  );
  const second = { x: -2560, y: -800, width: 2560, height: 2880 };
  await uia.snapshot({ find: "Save", screen: second });
  await uia.marks({ screen: second });
  await uia.snapshot({ screen: { x: 0, y: 0, width: 0, height: 10 } });
  await uia.snapshot({ screen: { x: "0", y: 0, width: 10, height: 10 } });
  assert.deepEqual(asked[0].screen, second);
  assert.deepEqual(asked[1].screen, second);
  assert.equal("screen" in asked[2], false);
  assert.equal("screen" in asked[3], false);
  uia.close();
});

test("press: the last search's own ids only, one press a search, and what failed is said", async () => {
  const asked = [];
  let reply = { ok: true, ran: true };
  const uia = new Uia(
    fakeSpawn((req) => {
      asked.push(req);
      if (req.op === "press") return reply;
      return {
        foreground: { title: "x", process: "y" },
        controls: [],
        matches: [
          { type: "Button", name: "Send", x: 1, y: 1, w: 9, h: 9, ref: 7 },
          { type: "Text", name: "Send", x: 1, y: 1, w: 9, h: 9 },
          { type: "Edit", name: "Send", x: 1, y: 1, w: 9, h: 9, field: 8 },
          {
            type: "ComboBox",
            name: "Send",
            x: 1,
            y: 1,
            w: 9,
            h: 9,
            field: 9,
            edit: 10,
          },
        ],
      };
    }),
    50,
  );
  const find = async () => (await uia.snapshot({ find: "send" })).matches;
  const [send, text] = await find();
  assert.match(send.ref, /^[0-9a-f]{16}$/, "never the helper's own number");
  assert.equal("ref" in text, false);
  assert.equal(await uia.press(send.ref), true);
  assert.deepEqual(asked.at(-1), { id: 2, op: "press", ref: 7, on: null });
  await assert.rejects(uia.press(send.ref), { code: "not_pressed" });
  const field = (await find())[2];
  assert.equal("ref" in field, false, "a plain click still clicks it");
  assert.equal(await uia.press(field.field), true);
  assert.equal(asked.at(-1).ref, 8);
  const combo = (await find())[3];
  assert.notEqual(combo.edit, combo.field, "typing in it is not opening it");
  assert.equal(await uia.press(combo.edit), true);
  assert.equal(asked.at(-1).ref, 10);
  const [old] = await find();
  const [fresh] = await find();
  await assert.rejects(uia.press(old.ref), { code: "not_pressed" });
  assert.equal(asked.length, 8, "an unknown id never reaches the helper");

  reply = { ok: true, ran: false };
  assert.equal(await uia.press((await find())[0].ref, true), false);
  assert.equal(asked.at(-1).on, true);
  reply = { ok: false, ran: false, error: "A different window is in front." };
  await assert.rejects(uia.press((await find())[0].ref), {
    code: "not_pressed",
    message: /different window/,
  });
  // An error, or no answer, after the press began: it may have taken.
  for (const r of [
    { ok: false, ran: true, error: "x" },
    { error: "x" },
    undefined,
  ]) {
    reply = r;
    const e = await uia.press((await find())[0].ref).then(
      () => null,
      (err) => err,
    );
    assert.ok(e && e.code !== "not_pressed");
  }
  uia.close();
});

// The helper runs only on Windows; measured there 12-18. These are the two lines that keep a
// classic app's password box from reading as a Pane named after its password.
test("the Win32 providers load before UI Automation is used, and without them a Pane has no name", () => {
  const ps = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "..", "app", "uia.ps1"),
    "utf8",
  );
  const load = ps.indexOf("$Proxies = -not [OskyWin]::Proxies()");
  assert.ok(load > 0 && load < ps.search(/\$AE::/));
  assert.doesNotMatch(ps, /name = \$c\.Name;/);
});

test("open boxes are asked for by name and passed on typed", async () => {
  const { uia, asked } = (() => {
    const asked = [];
    const uia = new Uia();
    uia.ask = async (fields) => {
      asked.push(fields);
      return {
        foreground: { title: "GEICO", process: "msedge" },
        ...(fields.dialogs
          ? { dialogs: [{ name: "x".repeat(200), covers: true }, { name: 3 }] }
          : {}),
      };
    };
    return { uia, asked };
  })();
  assert.equal("dialogs" in (await uia.snapshot()), false, "unknown, not none");
  assert.equal("dialogs" in asked[0], false);
  assert.deepEqual((await uia.snapshot({ dialogs: true })).dialogs, [
    { name: "x".repeat(80), covers: true },
    { name: "", covers: false },
  ]);
});

test("the helper fits on a Windows command line", () => {
  const { file, args } = new Uia().command();
  assert.ok([file, ...args].join(" ").length < 32000);
});
