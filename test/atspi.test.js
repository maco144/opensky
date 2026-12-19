const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");
const { Atspi } = require("../app/atspi");

const fake =
  (first, answer, log = []) =>
  (file, args, options) => {
    log.push({ file, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => child.emit("exit");
    child.stdin = {
      write: (line) =>
        setImmediate(() =>
          child.stdout.emit(
            "data",
            JSON.stringify(answer(JSON.parse(line))) + "\n",
          ),
        ),
    };
    setImmediate(() => child.stdout.emit("data", JSON.stringify(first) + "\n"));
    return child;
  };

test("Linux asks the same questions of its own helper, with Python kept to itself", async () => {
  const log = [];
  const reader = new Atspi(
    fake(
      { ready: true },
      (req) => ({
        foreground: { title: "start", process: "brave", pid: 5 },
        controls: [],
        matches: [
          {
            type: "Button",
            name: "Save it",
            x: 1,
            y: 2,
            w: 3,
            h: 4,
            ref: 7,
            exact: true,
          },
        ],
        echo: req,
      }),
      log,
    ),
  );
  assert.equal(await reader.unavailable(), "");
  const state = await reader.snapshot({
    find: "Save it",
    screen: { x: 0, y: 0, width: 1600, height: 1200 },
  });
  assert.equal(state.matches[0].name, "Save it");
  assert.notEqual(
    state.matches[0].ref,
    7,
    "the helper's own number stays here",
  );
  assert.equal(log.length, 1);
  assert.match(log[0].file, /python3$/);
  assert.deepEqual(log[0].args.slice(0, 2), ["-I", "-c"]);
  reader.close();
});

test("a computer that cannot read controls says why, and AIOS is not told it can", async () => {
  const reader = new Atspi(fake({ error: "Install python3-gi." }, () => ({})));
  assert.equal(await reader.unavailable(), "Install python3-gi.");
  const dead = new Atspi(() => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdin = { write() {} };
    child.kill = () => {};
    setImmediate(() => child.emit("error", Error("ENOENT")));
    return child;
  });
  assert.match(await dead.unavailable(), /python3/);
});

// The reader itself, on the layouts measured 2026-12-19 (Brave 1.101.63 and GTK 3 under sway
// and X11), with no desktop and no gi.
const python = spawnSync("python3", ["--version"]).status === 0;
test(
  "where controls are, what may be pressed, and what never leaves",
  {
    skip: !python && "no python3",
  },
  () => {
    const run = spawnSync(
      "python3",
      [
        path.join(__dirname, "atspi_layouts.py"),
        path.join(__dirname, "../app/atspi.py"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr + run.stdout);
  },
);
