// The screen a batch was planned on (AIOS, on Windows and on its own desktop). AIOS plans a click from a screenshot,
// then waits: for its model, and for your yes. Anything can open, close or move meanwhile,
// and the click would land on whatever is there by then. So each screenshot comes with a
// view: the windows on screen, front to back, and which one had the focus. Just before a
// batch runs, what is under each of its clicks is compared with what was there in the view.
//
// Not "is it the window in front?": a menu, the taskbar or a window behind are all fair
// targets, as long as they are still where the screenshot showed them.
//
// It sees windows, not what is inside them: a page that changes in the same window passes.
const crypto = require("node:crypto");

const SLACK = 2; // physical pixels a window may shift and still count as unmoved
const POINTS = new Set(["click", "double_click", "right_click"]);
const KEYS = new Set(["press", "type"]);

// What to compare before a batch: its click points (0-1000, or null for "where the pointer
// is"), and whether keys come before any click. After a click the window in front may
// rightly be another one, so later keys are not held to the old one.
function aims(steps) {
  const points = [];
  let keys = false;
  for (const s of steps) {
    if (POINTS.has(s.action)) points.push(s.x == null ? null : [s.x, s.y]);
    else if (KEYS.has(s.action) && !points.length) keys = true;
  }
  return { points, keys };
}

const at = (windows, p) =>
  windows.filter(
    (w) =>
      p.x >= w.x && p.x < w.x + w.width && p.y >= w.y && p.y < w.y + w.height,
  );
const moved = (a, b) =>
  ["x", "y", "width", "height"].some((k) => Math.abs(a[k] - b[k]) > SLACK);

// Why the batch no longer fits the screen, or "". Points in physical pixels. No window
// titles: the reason goes to the kernel.
//
// `hit(p)` is the window Windows would give a click at p now. The frontmost one there is
// not always it: a see-through overlay (a media or game overlay can cover the whole screen)
// lies on top and takes no clicks. So everything from the front down to the one that takes
// the click has to be as it was; looking at the overlay alone, nothing would ever change.
function changed(then, now, points, keys, hit = () => null) {
  if (keys && then.front !== now.front)
    return "a different window has the focus";
  for (const p of points) {
    const is = at(now.windows, p);
    const takes = is.findIndex((w) => w.id === hit(p));
    const depth = Math.max(0, takes) + 1;
    const was = at(then.windows, p).slice(0, depth);
    for (let i = 0; i < Math.max(was.length, Math.min(depth, is.length)); i++) {
      if (was[i]?.id === is[i]?.id) {
        if (moved(was[i], is[i])) return "the window there moved";
      } else if (was[i] && !now.windows.some((w) => w.id === was[i].id))
        return "the window there closed";
      else return "another window is there now";
    }
  }
  return "";
}

class StaleView extends Error {
  constructor(why) {
    super("Not run · The screen changed since AIOS looked: " + why + ".");
    this.code = "stale";
  }
}

// The view of the newest screenshot. Only that one can be acted on.
class Views {
  constructor(read, hit) {
    this.read = read; // () => {front, windows: [{id, x, y, width, height}]}, front to back
    this.hit = hit; // (point) => id of the window a click there goes to
    this.last = null;
  }
  take(bounds, now = this.read()) {
    const id = "v-" + crypto.randomBytes(6).toString("hex");
    this.last = { id, bounds, ...now };
    return id;
  }
  get id() {
    return this.last?.id ?? null;
  }
  // The view a batch names, or StaleView: an older screenshot, or none.
  named(id) {
    if (!this.last || id !== this.last.id)
      throw new StaleView("it has a newer screenshot");
    return this.last;
  }
  // Throws StaleView unless every aim still meets what the view showed. Handing the focus
  // back after a yes takes Windows a moment, so a mismatch is read again for a little while.
  async check(view, points, keys, { tries = 6, pause = 50 } = {}) {
    let why = "";
    for (let i = 0; i < tries; i++) {
      if (i) await new Promise((r) => setTimeout(r, pause));
      why = changed(view, await this.read(), points, keys, this.hit);
      if (!why) return;
    }
    throw new StaleView(why);
  }
}

module.exports = { Views, StaleView, aims, changed };
