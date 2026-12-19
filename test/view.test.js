const test = require("node:test");
const assert = require("node:assert/strict");
const { Views, aims, changed } = require("../app/view");

const win = (id, x, y, width, height) => ({ id, x, y, width, height });
const desktop = win("desktop", 0, 0, 2560, 1440);
const mail = win("mail", 100, 100, 1000, 800);
const p = { x: 500, y: 500 };
const now = (front, ...windows) => ({ front, windows });
const seen = now("mail", mail, desktop);

test("an unchanged screen passes, and so does a window that opened somewhere else", () => {
  assert.equal(changed(seen, seen, [p], true), "");
  const aside = win("toast", 2000, 1200, 300, 100);
  assert.equal(changed(seen, now("mail", aside, mail, desktop), [p], true), "");
});

test("a window that opened over the target, closed or moved is refused", () => {
  const dialog = win("dialog", 400, 400, 300, 200);
  assert.match(
    changed(seen, now("dialog", dialog, mail, desktop), [p], false),
    /another window is there now/,
  );
  assert.match(changed(seen, now("desktop", desktop), [p], false), /closed/);
  assert.match(
    changed(
      seen,
      now("mail", win("mail", 140, 100, 1000, 800), desktop),
      [p],
      false,
    ),
    /moved/,
  );
});

test("an overlay that takes no clicks hides nothing that happens under it", () => {
  const overlay = win("overlay", 0, 0, 2560, 1440);
  const then = now("mail", overlay, mail, desktop);
  const hit = (id) => () => id;
  assert.equal(changed(then, then, [p], false, hit("mail")), "");
  const dialog = win("dialog", 400, 400, 300, 200);
  const opened = now("dialog", overlay, dialog, mail, desktop);
  assert.match(
    changed(then, opened, [p], false, hit("dialog")),
    /another window/,
  );
  assert.match(
    changed(then, now("desktop", overlay, desktop), [p], false, hit("desktop")),
    /closed/,
  );
  const shifted = win("mail", 140, 100, 1000, 800);
  assert.match(
    changed(
      then,
      now("mail", overlay, shifted, desktop),
      [p],
      false,
      hit("mail"),
    ),
    /moved/,
  );
});

test("a menu or a window behind is a fair target while it is still there", () => {
  const menu = win("menu", 480, 480, 200, 300);
  const open = now("mail", menu, mail, desktop); // a menu never takes the focus itself
  assert.equal(changed(open, open, [p], false), "");
  assert.match(changed(open, seen, [p], false), /closed/, "the menu went away");
  const behind = { x: 1500, y: 700 };
  assert.equal(changed(seen, seen, [behind], false), "");
});

test("keys are held to the focus, but only those before the first click", () => {
  const other = now("chat", mail, desktop);
  assert.match(changed(seen, other, [], true), /focus/);
  assert.equal(changed(seen, other, [p], false), "");
  assert.deepEqual(aims([{ action: "type", text: "hi" }]), {
    points: [],
    keys: true,
  });
  assert.deepEqual(
    aims([
      { action: "click", x: 5, y: 6 },
      { action: "type", text: "hi" },
      { action: "double_click" },
    ]),
    { points: [[5, 6], null], keys: false },
  );
  assert.deepEqual(aims([{ action: "scroll", dy: 5 }, { action: "wait" }]), {
    points: [],
    keys: false,
  });
});

test("only the newest screenshot can be acted on, on the display it was of", () => {
  const views = new Views(() => seen);
  const first = views.take({ x: 0 });
  const second = views.take({ x: -1728 });
  assert.equal(views.id, second);
  assert.equal(views.named(second).bounds.x, -1728);
  assert.throws(() => views.named(first), { code: "stale" });
  assert.throws(() => new Views(() => seen).named("v-1"), { code: "stale" });
});

test("focus still on its way back after a yes is waited for; a real change is not", async () => {
  let reads = 0;
  let late = false;
  const views = new Views(() =>
    late && ++reads < 3 ? now("bar", mail, desktop) : seen,
  );
  const view = views.named(views.take({}));
  late = true;
  await views.check(view, [], true, { pause: 1 });
  assert.equal(reads, 3);
  const gone = new Views(() => now("x", desktop));
  await assert.rejects(gone.check(view, [p], false, { pause: 1 }), {
    code: "stale",
    message: /^Not run · The screen changed since AIOS looked: /,
  });
});
