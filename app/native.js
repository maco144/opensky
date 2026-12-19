// Bind once. No shell or helper process on the input path.
const ffi = require("koffi");
const { windowsTyping } = require("./input-guard");
const mac = process.platform === "darwin";
const keys = {
  enter: [36, 13],
  tab: [48, 9],
  space: [49, 32],
  escape: [53, 27],
  backspace: [51, 8],
  delete: [117, 46],
  left: [123, 37],
  right: [124, 39],
  down: [125, 40],
  up: [126, 38],
  home: [115, 36],
  end: [119, 35],
  pageup: [116, 33],
  pagedown: [121, 34],
  primary: [55, 17],
  ctrl: [59, 17],
  shift: [56, 16],
  alt: [58, 18],
  meta: [55, 91],
  "-": [27, 189],
  "=": [24, 187],
  ",": [43, 188],
  ".": [47, 190],
  "/": [44, 191],
  "[": [33, 219],
  "]": [30, 221],
};
[
  0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32,
  9, 13, 7, 16, 6,
].forEach((code, i) => (keys[String.fromCharCode(97 + i)] = [code, 65 + i]));
// F1-F12 (macOS key codes; Windows VK_F1 = 112). F12 is Save As in Office.
[122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111].forEach(
  (code, i) => (keys["f" + (i + 1)] = [code, 112 + i]),
);
[29, 18, 19, 20, 21, 23, 22, 26, 28, 25].forEach(
  (code, i) => (keys[i] = [code, 48 + i]),
);

function quartz() {
  const lib = ffi.load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const point = ffi.struct("SkyPoint", { x: "double", y: "double" });
  const mouse = lib.func("CGEventCreateMouseEvent", "void *", [
    "void *",
    "int",
    point,
    "int",
  ]);
  const wheel = lib.func(
    "void *CGEventCreateScrollWheelEvent(void *, int, uint32_t, ...)",
  );
  const keyboard = lib.func(
    "void *CGEventCreateKeyboardEvent(void *, uint16_t, bool)",
  );
  const unicode = lib.func(
    "void CGEventKeyboardSetUnicodeString(void *, unsigned long, const void *)",
  );
  const flags = lib.func("void CGEventSetFlags(void *, uint64_t)");
  const field = lib.func(
    "void CGEventSetIntegerValueField(void *, int, int64_t)",
  );
  const post = lib.func("void CGEventPost(int, void *)");
  const release = lib.func("void CFRelease(void *)");
  const idle = lib.func(
    "double CGEventSourceSecondsSinceLastEventType(int, uint32_t)",
  );
  const emit = (e) => {
    post(0, e);
    release(e);
  };
  return {
    typing: () => idle(1, 10) < 0.032,
    move: (p) => emit(mouse(null, 5, p, 0)),
    click(p, button, count) {
      const right = button === "right";
      for (let i = 1; i <= count; i++)
        for (const type of right ? [3, 4] : [1, 2]) {
          const e = mouse(null, type, p, +right);
          field(e, 1, i);
          emit(e);
        }
    },
    scroll: (dy) => emit(wheel(null, 0, 1, "int", -dy)),
    key(code, down, mask) {
      const e = keyboard(null, code, down);
      flags(e, mask);
      emit(e);
    },
    type(value) {
      for (const chunk of value.match(/.{1,12}/gsu) || []) {
        for (const down of [true, false]) {
          const e = keyboard(null, 0, down);
          flags(e, 0);
          unicode(e, chunk.length, Buffer.from(chunk, "utf16le"));
          emit(e);
        }
      }
    },
  };
}
function windows() {
  const lib = ffi.load("user32.dll");
  const move = lib.func("int SetCursorPos(int, int)");
  const mouse = lib.func(
    "void mouse_event(uint32_t, uint32_t, uint32_t, uint32_t, uintptr_t)",
  );
  const send = lib.func("uint32_t SendInput(uint32_t, const void *, int)");
  const active = lib.func("void *GetForegroundWindow()");
  const focus = lib.func("int SetForegroundWindow(void *)");
  const windowRect = lib.func("int GetWindowRect(void *, void *)");
  const held = lib.func("int16_t GetAsyncKeyState(int)");
  const typingPace = 10;
  // The same calls with handles as plain numbers, to compare windows over time.
  const handle = "uintptr_t";
  const activeId = lib.func(handle + " GetForegroundWindow()");
  const topWindow = lib.func(handle + " GetTopWindow(uintptr_t)");
  const nextWindow = lib.func(handle + " GetWindow(uintptr_t, uint32_t)");
  const isVisible = lib.func("int IsWindowVisible(uintptr_t)");
  const isIconic = lib.func("int IsIconic(uintptr_t)");
  const exStyle = lib.func("int32_t GetWindowLongW(uintptr_t, int)");
  const rectOf = lib.func("int GetWindowRect(uintptr_t, void *)");
  const className = lib.func("int GetClassNameW(uintptr_t, void *, int)");
  const owner = lib.func(
    "uint32_t GetWindowThreadProcessId(uintptr_t, void *)",
  );
  const cloaked = ffi
    .load("dwmapi.dll")
    .func(
      "int32_t DwmGetWindowAttribute(uintptr_t, uint32_t, void *, uint32_t)",
    );
  ffi.struct("OpenskyPoint", { x: "int32_t", y: "int32_t" });
  const fromPoint = lib.func("uintptr_t WindowFromPoint(OpenskyPoint)");
  const ancestor = lib.func("uintptr_t GetAncestor(uintptr_t, uint32_t)");
  const four = Buffer.alloc(4);
  const box = Buffer.alloc(16);
  const name = Buffer.alloc(64);
  // A window a click could land on: shown, not see-through to clicks, not ours, not a tooltip.
  function target(h) {
    if (!isVisible(h) || isIconic(h) || exStyle(h, -20) & 0x20) return null;
    owner(h, four);
    if (four.readUInt32LE(0) === process.pid) return null;
    if (cloaked(h, 14, four, 4) === 0 && four.readUInt32LE(0)) return null;
    const n = className(h, name, 32);
    if (name.toString("utf16le", 0, n * 2) === "tooltips_class32") return null;
    if (!rectOf(h, box)) return null;
    const [l, t, r, b] = [0, 4, 8, 12].map((o) => box.readInt32LE(o));
    return r > l && b > t
      ? { id: String(h), x: l, y: t, width: r - l, height: b - t }
      : null;
  }
  function key(code, down, unicode = false) {
    const b = Buffer.alloc(40);
    b.writeUInt32LE(1);
    b.writeUInt16LE(code, unicode ? 10 : 8);
    b.writeUInt32LE((unicode ? 4 : 0) | (down ? 0 : 2), 12);
    if (!send(1, b, 40)) throw Error("Windows blocked input to this window.");
  }
  return {
    active,
    focus,
    // The windows on screen, front to back, and the one with the focus (view.js). `front`
    // stands in for the focus while the bar has it.
    view(front) {
      const windows = [];
      const seen = new Set();
      // The order can change under the walk; `seen` keeps it from going round.
      for (
        let h = topWindow(0);
        h && !seen.has(String(h));
        h = nextWindow(h, 2)
      ) {
        seen.add(String(h));
        const w = target(h);
        if (w) windows.push(w);
      }
      return {
        front: String(front ? ffi.address(front) : activeId()),
        windows,
      };
    },
    // The window a click at a physical point goes to now, as an id of view()'s.
    hit: (p) => String(ancestor(fromPoint({ x: p.x, y: p.y }), 2)),
    // A window's rectangle in physical pixels, or null: which display it is on.
    rect(win) {
      if (!win) return null;
      const b = Buffer.alloc(16);
      if (!windowRect(win, b)) return null;
      const [l, t, r, btm] = [0, 4, 8, 12].map((o) => b.readInt32LE(o));
      return r > l && btm > t
        ? { x: l, y: t, width: r - l, height: btm - t }
        : null;
    },
    typing: () => windowsTyping(held),
    // A key or a mouse button is down (1, 2, 4: left, right, middle).
    holding: () => [1, 2, 4].some((vk) => held(vk) < 0) || windowsTyping(held),
    move: (p) => {
      if (!move(p.x, p.y)) throw Error("Windows could not move the pointer.");
    },
    click(p, button, count) {
      const flag = button === "right" ? 8 : 2;
      for (let i = 0; i < count; i++) {
        mouse(flag, 0, 0, 0, 0);
        mouse(flag * 2, 0, 0, 0, 0);
      }
    },
    scroll: (dy) => mouse(2048, 0, 0, -dy >>> 0, 0),
    key: (code, down) => key(code, down),
    // Windows 11 Notepad reads a unicode packet's character late: sent back to
    // back, "hello world" arrived as "hello ddddd" (and batching them in one
    // SendInput was worse). Ten clean runs at 10 ms a character; 5 ms dropped one.
    async type(value) {
      for (let i = 0; i < value.length; i++) {
        for (const down of [true, false]) key(value.charCodeAt(i), down, true);
        await new Promise((r) => setTimeout(r, typingPace));
      }
    },
  };
}
const driver = mac ? quartz() : windows();
driver.press = (value) => {
  const chord = value
    .toLowerCase()
    .split("+")
    .map((s) => s.trim());
  const modifiers = {
    primary: 1 << 20,
    meta: 1 << 20,
    shift: 1 << 17,
    ctrl: 1 << 18,
    alt: 1 << 19,
  };
  if (
    chord.length > 5 ||
    chord.some(
      (k, i) =>
        !Object.hasOwn(keys, k) ||
        (i < chord.length - 1 && !Object.hasOwn(modifiers, k)),
    )
  )
    throw Error("Unsupported shortcut");
  let mask = 0;
  const held = [];
  try {
    for (const k of chord) {
      mask |= modifiers[k] || 0;
      driver.key(keys[k][mac ? 0 : 1], true, mask);
      held.unshift(k);
    }
  } finally {
    for (const k of held) {
      mask &= ~(modifiers[k] || 0);
      driver.key(keys[k][mac ? 0 : 1], false, mask);
    }
  }
};
module.exports = driver;
