# Opensky's Linux control reader (AT-SPI): one JSON request per line on stdin, one JSON answer
# per line, the same protocol as uia.ps1. Reads the window in front, the focused control, named
# controls, and the text of the web page in a browser in front. Never a password. Acts in one
# way only: press (or put the cursor in) a control its own last search found.
import json
import os
import shutil
import socket
import subprocess
import sys
import time

try:
    from gi.repository import Gio, GLib
except Exception:
    print(json.dumps({"error": "Install python3-gi (python-gobject) to read controls."}), flush=True)
    sys.exit(0)

A = "org.a11y.atspi."
ACC, COMP, ACT, TEXT = A + "Accessible", A + "Component", A + "Action", A + "Text"
PROPS = "org.freedesktop.DBus.Properties"
NULL = "/org/a11y/atspi/null"
SCREEN, WINDOW = 0, 1

# AT-SPI states (bit numbers)
ACTIVE, CHECKED, EDITABLE, ENABLED, EXPANDABLE, EXPANDED = 1, 4, 7, 8, 9, 10
FOCUSABLE, FOCUSED, PRESSED, SELECTABLE = 11, 12, 20, 22
SENSITIVE, SHOWING, VISIBLE, INDETERMINATE, CHECKABLE, HAS_POPUP, READ_ONLY = 24, 25, 30, 32, 41, 42, 43

# AT-SPI roles, under the names the Windows reader uses: AIOS knows one set.
PASSWORD = 40
TYPES = {
    43: "Button", 62: "Button", 129: "Button",
    35: "MenuItem", 8: "MenuItem", 45: "MenuItem", 33: "MenuItem",
    88: "Hyperlink", 37: "TabItem", 7: "CheckBox", 44: "RadioButton", 32: "ListItem",
    11: "ComboBox", 91: "TreeItem", 79: "Edit", PASSWORD: "Edit", 61: "Edit", 52: "Edit",
    56: "DataItem",
    82: "Document", 92: "Document", 94: "Document", 95: "Document", 96: "Document",
    116: "Text", 29: "Text", 83: "Text", 73: "Text", 27: "Image", 26: "Image",
}
MARKS = ("Button", "MenuItem", "Hyperlink", "TabItem", "CheckBox", "RadioButton", "ListItem",
         "SplitButton", "ComboBox", "TreeItem", "Edit", "DataItem")
BOXES = ("CheckBox", "RadioButton")
TOPLEVEL = (23, 16, 69, 2, 19, 9, 22, 36)   # frame, dialog, window, alert, choosers
# An action that means what a click means. Anything else (a context menu, "clickAncestor",
# Qt's "SetFocus") is not a press.
CLICKS = ("click", "press", "toggle", "check", "uncheck", "jump", "activate", "open", "select", "dodefault")
FIELDS = ("Edit", "ComboBox", "ListItem", "DataItem")
PRESSED_AS = ("Button", "MenuItem", "Hyperlink", "TabItem", "CheckBox", "RadioButton", "ComboBox")
BROWSERS = ("brave", "chrome", "chromium", "msedge", "firefox", "opera", "vivaldi", "arc")
PROCESS = {"vivaldi-bin": "vivaldi", "firefox-bin": "firefox", "chromium-browse": "chromium",
           "brave-browser": "brave", "google-chrome": "chrome"}
# Elements that start a new line of a page's text.
BLOCKS = (83, 73, 32, 90, 85, 56, 105, 122, 123, 55, 31, 109, 110)


class Fail(Exception):
    pass


# ── the accessibility bus ────────────────────────────────────────────────────
class Bus:
    def __init__(self):
        session = Gio.bus_get_sync(Gio.BusType.SESSION)
        address = session.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress",
                                    None, None, 0, 3000).unpack()[0]
        flags = (Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT
                 | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION)
        self.conn = Gio.DBusConnection.new_for_address_sync(address, flags, None, None)
        self.ctx = GLib.MainContext.default()

    def many(self, calls, wait=1500):
        """Every call sent at once, the answers in order; None for one that failed. Asked one at
        a time, a page takes seconds (measured 12-19)."""
        out, left = [None] * len(calls), [len(calls)]

        def done(conn, result, i):
            try:
                out[i] = conn.call_finish(result).unpack()
            except GLib.Error:
                pass
            left[0] -= 1

        for i, ((name, path), iface, method, args) in enumerate(calls):
            self.conn.call(name, path, iface, method, args, None, 0, wait, None, done, i)
        while left[0]:
            self.ctx.iteration(True)
        return out

    def one(self, ref, iface, method, args=None, wait=1500):
        return self.many([(ref, iface, method, args)], wait)[0]


bus = None


def prop(ref, iface, name):
    return (ref, PROPS, "Get", GLib.Variant("(ss)", (iface, name)))


def bits(numbers, words):
    out = [0] * words
    for n in numbers:
        if n < words * 32:
            out[n // 32] |= 1 << (n % 32)
    return [w - (1 << 32) if w >= 1 << 31 else w for w in out]


class Node:
    __slots__ = ("ref", "role", "states", "name", "box")

    def __init__(self, ref, role, states, name, box):
        self.ref, self.role, self.states, self.name, self.box = ref, role, states, name, box

    def has(self, state):
        return bool(self.states >> state & 1)

    @property
    def type(self):
        # A multi-line text area is a place to type; a label some toolkits call "text" is not.
        if self.role == 61 and not self.has(EDITABLE):
            return "Text"
        return TYPES.get(self.role, "")

    @property
    def enabled(self):
        # A read-only field counts as disabled in Brave, yet takes the cursor (a greyed one does not).
        return self.has(ENABLED) or self.has(SENSITIVE) or (self.has(READ_ONLY) and self.has(FOCUSABLE))


def nodes(refs, coords=WINDOW):
    """What each element is, read together. One that has gone since is left out."""
    calls = []
    for r in refs:
        calls += [(r, ACC, "GetRole", None), (r, ACC, "GetState", None), prop(r, ACC, "Name"),
                  (r, COMP, "GetExtents", GLib.Variant("(u)", (coords,)))]
    got, out = bus.many(calls), []
    for i, r in enumerate(refs):
        role, states, name, box = got[i * 4:i * 4 + 4]
        if role is None or states is None:
            continue
        words = states[0]
        bitset = sum((w & 0xFFFFFFFF) << (32 * k) for k, w in enumerate(words))
        out.append(Node(r, role[0], bitset, str(name[0]) if name else "", box[0] if box else None))
    return out


def children(refs):
    got = bus.many([(r, ACC, "GetChildren", None) for r in refs])
    return [[tuple(c) for c in (g[0] if g else []) if c[1] != NULL] for g in got]


def select(root, roles, states=(SHOWING,), limit=3000):
    """The elements under ``root`` with one of ``roles`` and all of ``states``, in reading order.
    The app does the filtering in one call (a page of 10,142 elements in 0.02 s, measured
    12-19); one that cannot is walked, without going into what is not showing."""
    rule = (bits(states, 2), 1, {}, 1, bits(roles, 4), 2, [], 1, False)
    got = bus.one(root, A + "Collection", "GetMatches",
                  GLib.Variant("((aiia{ss}iaiiasib)uib)", (rule, 1, limit, True)))
    if got is not None:
        return [tuple(r) for r in got[0] if r[1] != NULL]
    found, level, seen, until = [], [root], 0, time.monotonic() + 1.2
    while level and seen < 6000 and time.monotonic() < until:
        seen += len(level)
        got = bus.many([c for r in level for c in ((r, ACC, "GetRole", None), (r, ACC, "GetState", None))])
        go = []
        for i, r in enumerate(level):
            role, st = got[i * 2], got[i * 2 + 1]
            if role is None or st is None:
                continue
            bitset = sum((w & 0xFFFFFFFF) << (32 * k) for k, w in enumerate(st[0]))
            if (not roles or role[0] in roles) and all(bitset >> s & 1 for s in states):
                found.append(r)
            if r == root or bitset >> SHOWING & 1 or SHOWING not in states:
                go.append(r)
        level = [c for kids in children(go) for c in kids]
    return found[:limit]


# ── the window in front, which only the compositor knows ─────────────────────
# Under Wayland an app is not told where its window is. It reports every control from the corner
# of its own window, shadow included, even when asked for the place on the screen (Brave, measured
# 12-19: a button at 550,487 was reported at 316,347). So the place comes from the compositor.
def run(*command):
    try:
        return subprocess.run(command, capture_output=True, timeout=1.5, check=True).stdout.decode("utf8", "replace")
    except Exception:
        raise Fail("Could not ask " + command[0] + " for the window in front.")


def process(pid):
    try:
        with open(f"/proc/{int(pid)}/comm", encoding="utf8", errors="replace") as f:
            name = f.read().strip()
    except (OSError, ValueError, TypeError):
        return ""
    return PROCESS.get(name.lower(), name)


def window(wid, pid, title, box):
    return {"id": str(wid), "pid": int(pid or 0), "title": str(title or ""), "process": process(pid), "box": box}


def hyprland():
    w = json.loads(run("hyprctl", "-j", "activewindow") or "{}")
    if not w.get("address"):
        return None
    return window(w["address"], w.get("pid"), w.get("title"), (*w["at"], *w["size"]))


def sway():
    todo = [json.loads(run("swaymsg", "-r", "-t", "get_tree"))]
    while todo:
        n = todo.pop()
        if n.get("focused") and n.get("pid"):
            r, inner = n["rect"], n.get("window_rect") or {}
            box = (r["x"] + inner.get("x", 0), r["y"] + inner.get("y", 0),
                   inner.get("width") or r["width"], inner.get("height") or r["height"])
            return window(n["id"], n["pid"], n.get("name"), box)
        todo += n.get("nodes", []) + n.get("floating_nodes", [])
    return None


def x11():
    for find in ("getactivewindow", "getwindowfocus"):   # the second: no window manager
        try:
            wid = run("xdotool", find).strip()
            at = dict(line.split("=", 1) for line in run("xdotool", "getwindowgeometry", "--shell", wid).split() if "=" in line)
            w = window(wid, run("xdotool", "getwindowpid", wid).strip(),
                       run("xdotool", "getwindowname", wid).strip(), None)
            return {**w, "width": int(at["WIDTH"])}
        except (Fail, KeyError, ValueError):
            continue
    return None


def aios(path):
    """The AIOS desktop (aios-compositor) says all of it itself."""
    try:
        with socket.socket(socket.AF_UNIX) as s:
            s.settimeout(15)  # an old laptop at its busiest; a desktop that closes ends it at once
            s.connect(path)
            s.sendall(b'{"op":"list"}\n')
            with s.makefile() as answer:
                rows = json.loads(answer.readline())["windows"]
    except (OSError, ValueError, KeyError):
        raise Fail("The AIOS desktop did not answer.") from None
    w = next((w for w in rows if w["front"] and w["seen"]), None)
    if w and w["pid"] == os.getppid():
        # You are typing in Opensky's bar: the window behind it is meant.
        w = next((w for w in rows if w["pid"] != os.getppid() and w["seen"]), None)
    at = w and w["seen"]
    return w and window(w["id"], w["pid"], w["title"], (at["x"], at["y"], at["width"], at["height"]))


def compositor(env):
    # Only from inside it: started beside it, the screen is another one.
    desktop = env.get("AIOS_DESKTOP", "")
    if desktop.endswith("/%s.sock" % env.get("WAYLAND_DISPLAY")):
        return lambda: aios(desktop)
    if env.get("HYPRLAND_INSTANCE_SIGNATURE") and shutil.which("hyprctl"):
        return hyprland
    if env.get("SWAYSOCK") and shutil.which("swaymsg"):
        return sway
    if env.get("DISPLAY") and not env.get("WAYLAND_DISPLAY") and shutil.which("xdotool"):
        return x11
    return None


front = None
pids = {}


def accessible(w):
    """The window in front, as its app reports it, or None: the app reports nothing."""
    if not w or not w["pid"]:
        return None
    apps = children([("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root")])[0]
    new = [a[0] for a in apps if a[0] not in pids]
    daemon = ("org.freedesktop.DBus", "/org/freedesktop/DBus")
    for name, got in zip(new, bus.many([(daemon, "org.freedesktop.DBus", "GetConnectionUnixProcessID",
                                         GLib.Variant("(s)", (n,))) for n in new])):
        if got:
            pids[name] = got[0]
    mine = [a for a in apps if pids.get(a[0]) == w["pid"]]
    tops = [n for n in nodes([c for kids in children(mine) for c in kids]) if n.role in TOPLEVEL]
    tops = [n for n in tops if n.has(SHOWING)] or tops
    for pick in ([n for n in tops if n.name == w["title"]], [n for n in tops if n.has(ACTIVE)], tops):
        if len(pick) == 1:
            return pick[0]
        active = [n for n in pick if n.has(ACTIVE)]
        if len(active) == 1:
            return active[0]
    return None


class Place:
    """From an element's box to 0-1000 on the display AIOS works on.

    Two things are measured, not assumed. Wayland: where the visible window starts inside what the
    app calls its window. A scaled display: Brave gives its own buttons in one unit and what is in
    a page in another (the page's box is 1.5 times the panel that holds it, measured 12-19)."""

    def __init__(self, w, top, screen):
        self.screen, self.scale, self.dx, self.dy = screen, 1, 0, 0
        self.top, self.paged, self.w, self.views = top, None, w, None
        if w["box"] is None:    # X11: places on the screen are real, but for the unit
            self.coords = SCREEN
            if top.box and top.box[2] > 0 and abs(w["width"] / top.box[2] - 1) > 0.02:
                self.scale = w["width"] / top.box[2]
        else:
            self.coords = WINDOW
            x, y, width, height = w["box"]
            left, above = self.inset(top, width, height)
            self.dx, self.dy = x - left, y - above
        self.pages = self.scaled(top)

    def scaled(self, top):
        """{element: how much larger its page's unit is}, for the pages where it is."""
        out = {}
        docs = nodes(select(top.ref, [95]), self.coords)
        ups = bus.many([prop(d.ref, ACC, "Parent") for d in docs])
        for d, up in zip(docs, ups):
            if d.ref in out or not up or not d.box:
                continue    # a frame in a page has its page's unit
            panel = bus.one(tuple(up[0]), COMP, "GetExtents", GLib.Variant("(u)", (self.coords,)))
            if not panel or panel[0][2] <= 0 or panel[0][3] <= 0 or d.box[3] <= 0:
                continue
            k, tall = d.box[2] / panel[0][2], d.box[3] / panel[0][3]
            if abs(k - 1) <= 0.02:
                continue
            if abs(k - tall) > 0.05 * k:
                raise Fail("Opensky cannot tell where this page's controls are on the screen.")
            out.update((r, k) for r in [d.ref, *select(d.ref, list(TYPES), (), 20000)])
        return out

    @staticmethod
    def inset(top, width, height):
        """The part of the window exactly the size the compositor shows: around it is shadow. Or,
        where an app draws its own title bar apart from the rest (GTK), that bar: as wide as the
        window, in the middle, with nothing above it."""
        level, depth, bar = [top.ref], 0, None
        while level and depth < 9:
            boxes = [g[0] for g in bus.many([(r, COMP, "GetExtents", GLib.Variant("(u)", (WINDOW,))) for r in level]) if g]
            for x, y, w, h in boxes:
                if abs(w - width) <= 2 and abs(h - height) <= 2:
                    return x, y
            if depth == 1 and top.box:
                first = min((b for b in boxes if b[2] > 1 and b[3] > 1), key=lambda b: b[1], default=None)
                if first and abs(first[2] - width) <= 2 and abs(first[0] * 2 + width - top.box[2]) <= 4:
                    bar = first[0], first[1]
            level, depth = [c for kids in children(level) for c in kids][:200], depth + 1
        if bar:
            return bar
        raise Fail("Opensky cannot tell where this window's controls are on the screen.")

    def adrift(self, n):
        """An item of an open menu or list outside a page. Under Wayland that is a small window of
        its own, and its items count from its corner: pressed without the pointer, never clicked."""
        if self.coords == SCREEN or n.role not in (35, 8, 45, 32):
            return False
        if self.paged is None:
            self.paged = {r for d in select(self.top.ref, [95]) for r in select(d, [35, 8, 45, 32], ())}
        if n.ref in self.paged:
            return False
        up = bus.one(*prop(n.ref, ACC, "Parent"))
        role = bus.one(tuple(up[0]), ACC, "GetRole") if up else None
        return not role or role[0] in (33, 41, 11) or (n.role == 32 and opened is not None)

    def shown(self, r, ref):
        """Whether a click in the middle of it would reach it: inside its page's view, or its window.
        A page reports what is half scrolled away as showing, with a middle below the window; on
        12-20 a click there went to the bare desktop, and no window was in front after it."""
        if not on_screen(r):
            return False
        if self.views is None:
            self.views = {}
            for d in nodes(select(self.top.ref, [95]), self.coords):
                box = self.norm(d.box, d.ref)
                if box and d.ref not in self.views:   # a frame's controls: the outer page's view
                    self.views.update((e, box) for e in [d.ref, *select(d.ref, list(TYPES), (), 20000)] if e not in self.views)
        area, s = self.views.get(ref), self.screen
        if not area and self.w["box"]:
            x, y, width, height = self.w["box"]
            area = {"x": (x - s["x"]) * 1000 / s["width"], "y": (y - s["y"]) * 1000 / s["height"],
                    "w": width * 1000 / s["width"], "h": height * 1000 / s["height"]}
        cx, cy = r["x"] + r["w"] / 2, r["y"] + r["h"] / 2
        return not area or (area["x"] <= cx <= area["x"] + area["w"] and area["y"] <= cy <= area["y"] + area["h"])

    def norm(self, box, ref):
        """``ref``: the element, or one in the same page."""
        if not box or box[2] <= 0 or box[3] <= 0:
            return None
        s, k = self.screen, self.scale / self.pages.get(ref, 1)
        return {"x": round((box[0] * k + self.dx - s["x"]) * 1000 / s["width"]),
                "y": round((box[1] * k + self.dy - s["y"]) * 1000 / s["height"]),
                "w": max(1, round(box[2] * k * 1000 / s["width"])), "h": max(1, round(box[3] * k * 1000 / s["height"]))}


def reporting(w):
    """``accessible``, or None for a window with nothing in it: Brave without
    --force-renderer-accessibility shows an empty one (measured 12-19)."""
    top = accessible(w)
    return top if top and select(top.ref, list(TYPES), (SHOWING,), 1) else None


def look(screen):
    w = front()
    top = reporting(w)
    return w, top, (Place(w, top, screen) if top and screen else None)


def spoken(name):
    """A control's name without the icon-font signs sites put in it ("\ue93b \ue923 Hours of
    Operation", 12-20): nobody sees or asks for those."""
    return " ".join("".join(c for c in name if not "\ue000" <= c <= "\uf8ff").split())


def on_screen(r):
    return r and 0 <= r["x"] + r["w"] / 2 <= 1000 and 0 <= r["y"] + r["h"] / 2 <= 1000


def text_of(ref, most=20000):
    # GTK answers "" for a control that holds no text at all: not the same as an empty field.
    offers = bus.one(ref, ACC, "GetInterfaces")
    if not offers or TEXT not in offers[0]:
        return None
    got = bus.one(ref, TEXT, "GetText", GLib.Variant("(ii)", (0, most)))
    return got[0] if got else None


def roles_of(types):
    return [r for r, t in TYPES.items() if t in types]


# ── reading ──────────────────────────────────────────────────────────────────
def foreground(w):
    return {"title": w["title"] if w else "", "process": w["process"] if w else "", "pid": w["pid"] if w else 0}


def plain(text):
    return text.replace("\r\n", "\n").replace("\r", "\n")


def focused(top, expect):
    # The page holds the focus too, as well as the field in it: the innermost one is meant.
    found = nodes(select(top.ref, [], (FOCUSED,), 20))
    if not found:
        return None
    n = found[-1]
    docs = [d.ref for d in found if d.role == 95]
    if docs:
        # A page keeps its focus while the browser's own address bar has the cursor (Chrome 156,
        # measured 12-19); once the cursor is back in the page, the bar's is gone.
        paged = {r for d in docs for r in [d, *select(d, [], (FOCUSED,), 20)]}
        n = next((f for f in found if f.type in ("Edit", "ComboBox") and f.ref not in paged), n)
    secret = n.role == PASSWORD
    out = {"type": n.type or "Pane", "name": "" if secret else n.name, "password": secret}
    if not secret:
        text = text_of(n.ref)
        if n.type == "ComboBox" and not text:
            # A drop-down says what is chosen in its name of the chosen option.
            picked = nodes(select(n.ref, roles_of(("ListItem", "MenuItem")), (23,), 2))
            text = picked[0].name if len(picked) == 1 else text
        if text is not None:
            out["length"] = len(text)
            # The text stays here: AIOS learns its length and whether it holds what was typed.
            if expect and not elsewhere:
                out["contains"] = plain(expect) in plain(text)
    return out


def snapshot(req):
    global elsewhere
    expect, name = str(req.get("expect") or ""), str(req.get("find") or "").strip()
    w = front()
    top = reporting(w)
    out = {"foreground": foreground(w), "controls": []}
    if name:
        out["matches"] = []
        refs.clear()
        elsewhere = False
    if not top:
        return out
    f = focused(top, expect)
    if f:
        out["focused"] = f
    most = int(req.get("controls") or 0)
    if most > 0 or name:
        try:
            place = Place(w, top, req["screen"])
        except Fail:
            if name:
                raise
            return out      # what is in front and focused is still worth knowing
        if most > 0:
            for n in nodes(select(top.ref, list(TYPES), limit=400), place.coords):
                r = place.norm(n.box, n.ref)
                if n.name and n.role != PASSWORD and place.shown(r, n.ref) and not place.adrift(n):
                    out["controls"].append({"type": n.type, "name": n.name[:80], **r})
                    if len(out["controls"]) >= most:
                        break
        if name:
            out["matches"] = find(w, top, place, name)
            if not out["matches"] and bring(top, place, name):
                out["matches"] = find(w, top, Place(w, top, req["screen"]), name)
    return out


refs, last_ref = {}, 0
elsewhere = False   # the last choice was in a drop-down that never takes the cursor (GTK 3), so
                    # what has the cursor says nothing about it
opened = None    # the drop-down press() opened: its options count although they are out of view


def drawn(n, place):
    """Where a box the page draws itself is seen: sites move the real one off the page, or shrink
    it to a pixel, and draw their own on its label."""
    def seen(m):
        r = place.norm(m.box, n.ref) if m.has(SHOWING) else None
        return r if place.shown(r, n.ref) and r["h"] <= 250 else None

    got = bus.one(n.ref, ACC, "GetRelationSet")
    labels = [tuple(t) for kind, targets in (got[0] if got else []) if kind == 2 for t in targets]   # LABELLED_BY
    for label in nodes(labels[:3], place.coords):
        if seen(label):
            return seen(label)
    up = bus.one(*prop(n.ref, ACC, "Parent"))
    if not up or not n.box:
        return None
    beside = children([tuple(up[0])])[0]
    at = beside.index(n.ref) if n.ref in beside else -1
    # Its own words, or the nameless picture after it. The one before it is another box's.
    for i, after in ((at + 1, True), (at - 1, False)):
        for m in nodes(beside[i:i + 1], place.coords) if at >= 0 and i >= 0 else []:
            if m.type not in BOXES and seen(m) and (m.name.strip() == n.name.strip() or (after and not m.name.strip() and m.type == "Image")):
                return seen(m)
    # A browser may leave its label out altogether. Then: its row in the visible group it is in,
    # if the Tab key reaches it (a trap for bots is kept from people's keyboards too).
    group = nodes([tuple(up[0])], place.coords)
    if not group or not group[0].has(SHOWING) or not group[0].box or not n.has(FOCUSABLE):
        return None
    g = group[0].box
    if not g[1] <= n.box[1] + n.box[3] / 2 <= g[1] + g[3]:
        return None
    r = place.norm((g[0], n.box[1], g[2], max(1, n.box[3])), n.ref)
    return r if place.shown(r, n.ref) else None


def way(n):
    """How a control is pressed without the pointer, or None: then a click has to do."""
    if n.type == "Edit":
        return ("focus", 0) if n.has(FOCUSABLE) and n.has(EDITABLE) and not n.has(READ_ONLY) else None
    # A list item's action may open it (a double-click), where a click only chooses it. A page's
    # plain text has a "click" too: the click goes to whatever it is in.
    if n.type not in PRESSED_AS and not (opened and n.type == "ListItem"):
        return None
    # One by one: the list of them all comes without names from Brave (measured 12-19).
    count = bus.one(*prop(n.ref, ACT, "NActions"))
    got = bus.many([(n.ref, ACT, "GetName", GLib.Variant("(i)", (i,))) for i in range(min(8, count[0] if count else 0))])
    names = [str(g[0]).strip().lower() if g else "" for g in got]
    for want in CLICKS:
        if want in names:
            return ("open" if n.type == "ComboBox" else "choose" if opened and n.role in (32, 35) else "act", names.index(want))
    return None


def keep(w, n, how):
    global last_ref
    last_ref += 1
    refs[last_ref] = {"ref": n.ref, "how": how, "window": w["id"], "name": n.name, "type": n.type}
    return last_ref


def hit(w, n, place):
    if n.role == PASSWORD or not n.type:
        return None
    nowhere = False
    r, how = place.norm(n.box, n.ref) if n.has(SHOWING) else None, None
    if n.type in BOXES and (not r or n.box[2] <= 1 or n.box[3] <= 1):
        how = way(n)
        r = drawn(n, place) if how and n.enabled else None   # never by a click: it is not there
    elif n.type in ("ListItem", "MenuItem") and (place.adrift(n) if n.has(SHOWING) else opened):
        # Further down the open list, or in a place nobody knows: only without the pointer.
        how = way(n)
        nowhere = True
        r = {"x": 0, "y": 0, "w": 1, "h": 1} if how and n.enabled else None
    if not (on_screen(r) if nowhere else place.shown(r, n.ref)):
        return None
    kind = "ListItem" if opened and n.role == 35 else n.type    # a browser's <option>
    out = {"type": kind, "name": spoken(n.name)[:80], "enabled": n.enabled, **r}
    if n.type in BOXES or (n.type == "Button" and (n.has(CHECKABLE) or n.role == 62)):
        if not n.has(INDETERMINATE):
            out["checked"] = n.has(CHECKED) or n.has(PRESSED)
    if n.enabled:
        how = how or way(n)
        if how:
            out["field" if kind in FIELDS else "ref"] = keep(w, n, how)
            if nowhere:     # AIOS clicks what it has no ref for, and there is nowhere to click
                out["ref"] = keep(w, n, how)
        if n.type == "ComboBox":
            box = n if n.has(EDITABLE) else next(iter(nodes(select(n.ref, [79, 61], (EDITABLE,), 1))), None)
            if box and box.has(FOCUSABLE) and not box.has(READ_ONLY) and box.role != PASSWORD:
                out["edit"] = keep(w, box, ("focus", 0))
    return out


def bring(top, place, name):
    """Scroll the one control of exactly this name that is in a page but out of view into view.
    Two of that name: not our choice, nothing moves."""
    low = spoken(name).casefold()
    if not low:
        return False
    for d in select(top.ref, [95], (SHOWING,), 1):
        same = [n for n in nodes(select(d, roles_of(MARKS), (VISIBLE,)), place.coords)
                if n.role != PASSWORD and n.enabled and n.box and n.box[2] > 1 and n.box[3] > 1
                and spoken(n.name).casefold() == low]
        view = nodes([d], place.coords)
        if len(same) != 1 or not view or not view[0].box:
            return False
        # To the middle: at the edges sites keep a menu or a cookie banner over the page.
        middle = view[0].box[1] + view[0].box[3] // 2
        moved = bus.one(same[0].ref, COMP, "ScrollToPoint", GLib.Variant("(uii)", (place.coords, same[0].box[0], middle)))
        if not moved or not moved[0]:
            moved = bus.one(same[0].ref, COMP, "ScrollTo", GLib.Variant("(u)", (6,)))   # ANYWHERE
        if moved and moved[0]:
            time.sleep(0.3)
            return True
    return False


def find(w, top, place, name):
    """Controls named ``name`` in the window in front: exact (any case) first; only if none,
    names that contain it. Only the matches leave, never the rest of the window."""
    global opened
    if opened and not still_open():
        opened = None
    wanted = select(top.ref, list(TYPES))
    also = select(top.ref, roles_of(BOXES), ())
    if opened:
        also += select(opened, roles_of(("ListItem", "MenuItem")), ())
    had = set(wanted)
    every = nodes(wanted + [r for r in dict.fromkeys(also) if r not in had], place.coords)
    low, out = spoken(name).casefold(), []
    if not low:
        return out
    for exact in (True, False):
        for n in every:
            mine = spoken(n.name).casefold()
            if (mine == low) if exact else (low in mine):
                h = hit(w, n, place)
                if h:
                    h["exact"] = exact
                    out.append(h)
            if len(out) >= 10:
                return out
        if out:
            break
    return out


def marks(req):
    w, top, place = look(req["screen"])
    if not top:
        return {"marks": []}
    only = [t for t in (req.get("types") or []) if t in MARKS]
    want, most, out = only or MARKS, max(1, min(300, int(req.get("max") or 80))), []
    for n in nodes(select(top.ref, roles_of(want)), place.coords):
        r = place.norm(n.box, n.ref)
        if n.type not in want or not n.enabled or not place.shown(r, n.ref) or r["w"] < 4 or r["h"] < 4 or place.adrift(n):
            continue
        secret = n.role == PASSWORD
        out.append({"type": n.type, "name": "" if secret else spoken(n.name)[:60], "password": secret, **r})
        if len(out) >= most:
            return {"marks": out}
    boxes = [t for t in BOXES if t in only]
    for n in nodes(select(top.ref, roles_of(boxes), ()), place.coords) if boxes else []:
        if n.enabled and n.name and not (n.has(SHOWING) and n.box and n.box[2] > 1 and n.box[3] > 1):
            r = drawn(n, place)
            if r:
                out.append({"type": n.type, "name": n.name[:60], **r})
        if len(out) >= most:
            break
    return {"marks": out}


def folded(doc):
    """The sections of a page that are shut, by the name of the button that opens them: what is in
    them is not in the page's text. Not menus, and not a name two of them have."""
    names = [spoken(n.name) for n in nodes(select(doc, [43, 62], (EXPANDABLE, VISIBLE), 200))
             if n.enabled and not n.has(EXPANDED) and not n.has(HAS_POPUP)]
    return [n for n in names if 1 < len(n) <= 120 and names.count(n) == 1][:40]


def page(req):
    """The web page in front as text. A password's value is never part of it."""
    most, w = int(req.get("max") or 12000), front()
    if not w or w["process"].lower() not in BROWSERS:
        return {"error": "The window in front is not a browser."}
    top = accessible(w)
    docs = select(top.ref, [95], (SHOWING,), 1) if top else []
    if not docs:
        return {"error": "The browser shows no text to read. Start it with --force-renderer-accessibility."}
    url = bus.one(docs[0], A + "Document", "GetAttributeValue", GLib.Variant("(s)", ("URI",)))
    found, text, length = select(docs[0], [116, *BLOCKS], (), 20000), [], 0
    for i in range(0, len(found), 800):
        some = found[i:i + 800]
        got = bus.many([c for r in some for c in ((r, ACC, "GetRole", None), prop(r, ACC, "Name"))])
        for role, name in zip(got[::2], got[1::2]):
            if role and role[0] != 116:
                text.append("\n")
            elif role and name and name[0]:
                text.append(str(name[0]))
                length += len(text[-1])
        if length > most * 1.2:
            break
    joined = "\n".join(filter(None, (" ".join(line.split()) for line in "".join(text).split("\n"))))
    return {"page": {"title": w["title"], "url": str(url[0]) if url else "", "process": w["process"],
                     "text": joined[:most], "truncated": len(joined) > most, "folded": folded(docs[0])}}


# ── pressing ─────────────────────────────────────────────────────────────────
def still_open():
    got = nodes([opened])
    if not got:
        return False
    # GTK 3 does not say whether a drop-down is open; its options showing does.
    return got[0].has(EXPANDED) or bool(select(opened, roles_of(("ListItem", "MenuItem")), (SHOWING,), 1))


def press(req):
    """Press a control the last search found. ``on``: a box already that way is left alone. Until
    ``ran``, nothing has happened; an error after it means the press may have taken."""
    global opened, elsewhere
    no = {"ok": False, "ran": False}
    r, on = refs.get(req.get("ref")), req.get("on")
    if not r:
        return {**no, "error": "That control is from an older search."}
    w = front()
    if not w or w["id"] != r["window"]:
        return {**no, "error": "A different window is in front now."}
    now = nodes([r["ref"]])
    if not now:
        return {**no, "error": "The control is gone."}
    n, (how, index) = now[0], r["how"]
    if n.name != r["name"]:
        return {**no, "error": "The control there changed."}
    if not n.enabled:
        return {**no, "error": "The control is greyed out now."}
    if how == "focus":
        refs.clear()
        elsewhere = False
        bus.one(n.ref, COMP, "GrabFocus")
        for _ in range(10):
            got = nodes([n.ref])
            if got and got[0].has(FOCUSED):
                return {"ok": True, "ran": True}
            time.sleep(0.04)
        return {**no, "error": "The cursor did not go into it."}
    if on is not None:
        if n.type not in BOXES and not (n.type == "Button" and (n.has(CHECKABLE) or n.role == 62)):
            return {**no, "error": "That control is not a switch."}
        if (n.has(CHECKED) or n.has(PRESSED)) == on and not n.has(INDETERMINATE):
            return {"ok": True, "ran": False}
    refs.clear()    # one press a search
    elsewhere = False
    if how == "open" and n.has(EXPANDED):
        opened = n.ref
        return {"ok": True, "ran": True}
    done = bus.one(n.ref, ACT, "DoAction", GLib.Variant("(i)", (index,)), 2000)
    if not done or not done[0]:
        return {"ok": False, "ran": True, "error": "The control reported an error."}
    if how == "open":
        opened = n.ref
    elif how == "choose":
        held = nodes([opened]) if opened else []
        opened, elsewhere = None, bool(held) and not held[0].has(FOCUSABLE)
    return {"ok": True, "ran": True}


def main():
    global bus, front
    front = compositor(os.environ)
    if front is None:
        print(json.dumps({"error": "Opensky reads controls on Hyprland, sway, or X11 with xdotool."}), flush=True)
        return
    try:
        bus = Bus()
    except GLib.Error:
        print(json.dumps({"error": "The accessibility service (at-spi2-core) is not running."}), flush=True)
        return
    print('{"ready":true}', flush=True)
    for line in sys.stdin:
        try:
            req, began = json.loads(line), time.monotonic()
            s = req.get("screen")
            op = req.get("op")
            if op in (None, "marks") and not (isinstance(s, dict) and s.get("width", 0) > 0 and s.get("height", 0) > 0):
                raise Fail("No display to measure against.")
            ans = {"marks": marks, "page": page, "press": press, None: snapshot}.get(op, lambda _r: {"error": "Not on Linux."})(req)
            ans.update(ms=round((time.monotonic() - began) * 1000), id=req.get("id"))
        except Fail as e:
            ans = {"id": None, "error": str(e)}
        except Exception as e:
            ans = {"id": None, "error": type(e).__name__}
        print(json.dumps(ans), flush=True)


if __name__ == "__main__":
    main()
