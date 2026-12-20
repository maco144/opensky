"""Run by atspi.test.js: atspi.py against small trees with the numbers real apps gave."""
import importlib.util
import json
import socket
import sys
import tempfile
import threading
import types
import unittest

sys.dont_write_bytecode = True
gi, repo = types.ModuleType("gi"), types.ModuleType("gi.repository")


class GLib:
    Error = type("Error", (Exception,), {})

    @staticmethod
    def Variant(_kind, value):
        return value


repo.Gio, repo.GLib, gi.repository = None, GLib, repo
sys.modules.update({"gi": gi, "gi.repository": repo})
spec = importlib.util.spec_from_file_location("atspi", sys.argv.pop(1))
A = importlib.util.module_from_spec(spec)
spec.loader.exec_module(A)

LIVE = (A.SHOWING, A.ENABLED, A.SENSITIVE)
FRAME, PANEL, WEB, BUTTON, CHECK, ENTRY, MENU, ITEM, COMBO = 23, 39, 95, 43, 7, 79, 33, 35, 11


class El:
    def __init__(self, role, name="", box=(0, 0, 1, 1), kids=(), states=LIVE, acts=(), text=None):
        self.role, self.name, self.box, self.kids = role, name, box, list(kids)
        self.states, self.acts, self.text, self.up, self.done = set(states), acts, text, None, []
        for k in self.kids:
            k.up = self


class Bus:
    """Answers what atspi.py asks. ``collects``: whether the app can filter for itself."""

    def __init__(self, top, collects=True):
        self.ids, self.collects = {}, collects
        self.app = El(75, "app", kids=[top])
        self.add(self.app)

    def add(self, e):
        self.ids["/%d" % len(self.ids)] = e
        e.path = "/%d" % (len(self.ids) - 1)
        for k in e.kids:
            self.add(k)

    def many(self, calls, wait=0):
        return [self.one(*c) for c in calls]

    def one(self, ref, iface, method, args=None, wait=0):
        if ref[0].startswith("org.a11y"):
            return ([(":1", self.app.path)],)
        if ref[0] == "org.freedesktop.DBus":
            return (42,)
        e = self.ids[ref[1]]
        at = lambda x: (":1", x.path)
        if method == "GetChildren":
            return ([at(k) for k in e.kids],)
        if method == "GetRole":
            return (e.role,)
        if method == "GetState":
            return ([sum(1 << s for s in e.states if s < 32), sum(1 << s - 32 for s in e.states if s >= 32)],)
        if method == "GetExtents":
            return (e.box,)
        if method == "Get":
            return ({"Name": e.name, "Parent": at(e.up) if e.up else None, "NActions": len(e.acts)}[args[1]],)
        if method == "GetName":
            return (e.acts[args[0]],)
        if method == "GetRelationSet":
            return ([],)
        if method == "GetInterfaces":
            return ([A.ACC] + ([A.TEXT] if e.text is not None else []),)
        if method == "GetText":
            return (e.text or "",)
        if method == "DoAction":
            e.done.append(args[0])
            return (True,)
        if method == "ScrollToPoint":
            e.box = (args[1], args[2], *e.box[2:])
            e.states.add(A.SHOWING)
            return (True,)
        if method == "GrabFocus":
            e.states.add(A.FOCUSED)
            return (True,)
        if method == "GetMatches" and self.collects:
            states, _m, _a, _am, roles = args[0][:5]
            has = lambda words, n: n < len(words) * 32 and words[n // 32] >> n % 32 & 1
            out = []

            def walk(x):
                for k in x.kids:
                    if (not any(roles) or has(roles, k.role)) and all(s in k.states for s in range(64) if has(states, s)):
                        out.append(at(k))
                    walk(k)
            walk(e)
            return (out[:args[2]],)
        return None


SCREEN = {"x": 0, "y": 0, "width": 1600, "height": 1200}


def use(top, box, screen=SCREEN, collects=True, width=None):
    A.bus, A.opened, A.elsewhere = Bus(top, collects), None, False
    A.pids.clear(), A.refs.clear()
    w = {"id": "1", "pid": 42, "title": top.name, "process": "brave", "box": box}
    if width:
        w["width"] = width
    A.front = lambda: w

    def ask(name="", **k):
        return A.snapshot({"find": name, "screen": screen, **k})
    ask.window = w
    return ask


def brave(k=1, *more):
    """A floating 968x758 window with a 16x10 shadow; what is in the page is k times larger."""
    button = El(BUTTON, "Save it", (round(56 * k), round(313 * k), round(57 * k), round(22 * k)), acts=("press", "showContextMenu"))
    page = El(WEB, "start", (round(16 * k), round(147 * k), round(932 * k), round(621 * k)), [button, *more])
    inner = El(PANEL, "", (16, 10, 968, 758), [
        El(BUTTON, "Reload", (82, 56, 28, 28), acts=("press",)),
        El(PANEL, "", (16, 147, 932, 621), [page])])
    return El(FRAME, "start - Brave", (0, 0, 1000, 800), [inner]), button


def centre(m, screen=SCREEN):
    return (round(screen["x"] + (m["x"] + m["w"] / 2) * screen["width"] / 1000),
            round(screen["y"] + (m["y"] + m["h"] / 2) * screen["height"] / 1000))


class Layouts(unittest.TestCase):
    def near(self, m, x, y, screen=SCREEN):
        cx, cy = centre(m, screen)
        self.assertLessEqual(max(abs(cx - x), abs(cy - y)), 3, (cx, cy))

    def test_wayland_place_comes_from_the_compositor_without_the_shadow(self):
        ask = use(brave()[0], (170, 90, 968, 758))
        self.near(ask("Save it")["matches"][0], 170 + 40 + 28, 90 + 303 + 11)
        self.near(ask("reload")["matches"][0], 170 + 66 + 14, 90 + 46 + 14)

    def test_what_is_scrolled_away_below_the_window_is_not_offered(self):
        # 12-20: such a button was clicked on the bare desktop under the window.
        low = El(BUTTON, "Hours", (40, 730, 600, 120), acts=("press",))      # its middle: 790 of 768
        half = El(BUTTON, "Map", (40, 700, 600, 120), acts=("press",))       # its middle: 760
        top, _b = brave(1, low, half)
        use(top, (170, 90, 968, 758))
        names = [m["name"] for m in A.marks({"screen": SCREEN})["marks"]]
        self.assertEqual(sorted(names), ["Map", "Reload", "Save it"])
        under = El(BUTTON, "Under the bar", (40, 100, 600, 60), acts=("press",))   # behind the tabs: middle 130 of 147
        use(brave(1, under)[0], (170, 90, 968, 758))
        self.assertNotIn("Under the bar", [m["name"] for m in A.marks({"screen": SCREEN})["marks"]])

    def test_a_named_control_further_down_the_page_is_brought_into_view(self):
        away = {A.VISIBLE, A.ENABLED, A.SENSITIVE}
        far = lambda: El(BUTTON, "\ue93b \ue923 Hours of Operation", (40, 2400, 600, 60), acts=("press",), states=away)
        b = far()
        ask = use(brave(1, b)[0], (170, 90, 968, 758))
        m = ask("hours of operation")["matches"][0]
        self.assertEqual((m["name"], m["exact"]), ("Hours of Operation", True))
        self.assertEqual(A.press({"ref": m["ref"]}), {"ok": True, "ran": True})
        b, c = far(), far()
        ask = use(brave(1, b, c)[0], (170, 90, 968, 758))
        self.assertEqual((ask("Hours of Operation")["matches"], b.box[1], c.box[1]), ([], 2400, 2400))
        self.assertEqual(ask("Hours")["matches"], [])       # only its whole name moves the page
        self.assertEqual(ask("\ue93b")["matches"], [])      # a sign alone is no name

    def test_a_pages_shut_sections_are_named(self):
        away = {A.VISIBLE, A.ENABLED, A.SENSITIVE, A.EXPANDABLE}
        fold = lambda name, *more, role=BUTTON: El(role, name, (40, 2400, 600, 60), acts=("press",), states=away | set(more))
        top, _b = brave(1, fold("\ue93b Hours of Operation"), fold("Lockers", A.EXPANDED), fold("Menu", A.HAS_POPUP),
                        fold("[show]"), fold("[show]"), fold("Parking", role=62))
        use(top, (170, 90, 968, 758))
        A.bus.address = "https://resort.example.com/"
        self.assertEqual(A.page({})["page"]["folded"], ["Hours of Operation", "Parking"])

    def test_scaled_display_the_page_has_its_own_unit(self):
        for k in (1.5, 2):
            screen = {"x": 0, "y": 0, "width": round(1600 / k), "height": round(1200 / k)}
            ask = use(brave(k)[0], (20, 10, 968, 758), screen)
            self.near(ask("Save it")["matches"][0], 20 + 40 + 28, 10 + 303 + 11, screen)
            self.near(ask("Reload")["matches"][0], 20 + 66 + 14, 10 + 46 + 14, screen)

    def test_x11_scaled_the_window_is_in_small_units_and_the_page_is_not(self):
        save = El(BUTTON, "Save it", (580, 908, 114, 44), acts=("press",))
        top = El(FRAME, "start", (250, 150, 1000, 800), [
            El(BUTTON, "Reload", (316, 196, 28, 28), acts=("press",)),
            El(PANEL, "", (250, 287, 964, 663), [El(WEB, "start", (500, 574, 1928, 1326), [save])])])
        ask = use(top, None, {"x": 0, "y": 0, "width": 3200, "height": 2400}, width=2000)
        big = {"x": 0, "y": 0, "width": 3200, "height": 2400}
        self.near(ask("Save it")["matches"][0], 637, 930, big)
        self.near(ask("Reload")["matches"][0], 660, 420, big)

    def test_gtk_title_bar_marks_the_corner(self):
        top = El(FRAME, "start", (0, 0, 740, 587), [
            El(PANEL, "", (20, 20, 700, 47)),
            El(20, "", (50, 97, 640, 440), [El(BUTTON, "Save it", (50, 97, 640, 34), acts=("click",))])])
        self.near(use(top, (170, 90, 700, 547))("Save it")["matches"][0], 170 + 30 + 320, 90 + 77 + 17)

    def test_a_window_that_cannot_be_placed_is_not_guessed(self):
        top = El(FRAME, "odd", (0, 0, 740, 587), [El(BUTTON, "Save it", (50, 97, 64, 34), acts=("click",))])
        ask = use(top, (170, 90, 700, 547))
        self.assertEqual(ask(controls=5)["foreground"]["title"], "odd")
        with self.assertRaises(A.Fail):
            ask("Save it")

    def test_an_app_that_cannot_filter_is_walked(self):
        ask = use(brave()[0], (170, 90, 968, 758), collects=False)
        self.assertEqual([m["name"] for m in ask("Save it")["matches"]], ["Save it"])

    def test_a_password_is_never_named_found_or_read(self):
        field = El(40, "Code", (116, 313, 100, 22), states=LIVE + (A.FOCUSED, A.FOCUSABLE, A.EDITABLE), text="hunter2")
        ask = use(brave(1, field)[0], (170, 90, 968, 758))
        got = ask("Code", controls=60, expect="hunter2")
        self.assertEqual(got["matches"], [])
        self.assertEqual(got["focused"], {"type": "Edit", "name": "", "password": True})
        marks = A.marks({"screen": SCREEN, "max": 80})["marks"]
        self.assertTrue([m for m in marks if m["password"] and m["name"] == ""])
        self.assertNotIn("Code", json.dumps([got, marks]))
        self.assertNotIn("hunter2", json.dumps([got, marks]))

    def test_typed_text_is_answered_with_yes_or_no(self):
        field = El(ENTRY, "Name", (116, 313, 100, 22), states=LIVE + (A.FOCUSED, A.FOCUSABLE, A.EDITABLE), text="secret plan")
        focused = use(brave(1, field)[0], (170, 90, 968, 758))(expect="plan")["focused"]
        self.assertEqual((focused["length"], focused["contains"]), (11, True))
        self.assertNotIn("secret", json.dumps(focused))

    def test_the_address_bar_has_the_cursor_though_the_page_keeps_its_focus(self):
        held = LIVE + (A.FOCUSED, A.FOCUSABLE)

        def typed_into(bar):
            top, button = brave(1, El(ENTRY, "Name", (116, 313, 100, 22), states=held, text="in the page"))
            button.up.states.add(A.FOCUSED)
            tools = button.up.up.up
            tools.kids.insert(0, El(ENTRY, "Address", (281, 82, 457, 24), states=bar, text="https://a.example/x"))
            tools.kids[0].up = tools
            return use(top, (170, 90, 968, 758))(expect="a.example")["focused"]
        self.assertEqual([typed_into(held)[k] for k in ("name", "contains")], ["Address", True])
        self.assertEqual([typed_into(LIVE)[k] for k in ("name", "contains")], ["Name", False])

    def test_a_control_without_text_says_nothing_about_text(self):
        size = El(COMBO, "Size", (116, 313, 100, 22), states=LIVE + (A.FOCUSED, A.FOCUSABLE))
        focused = use(brave(1, size)[0], (170, 90, 968, 758))(expect="Large")["focused"]
        self.assertNotIn("contains", focused)

    def test_press_uses_the_click_action_once_and_only_while_nothing_changed(self):
        top, button = brave()
        ask = use(top, (170, 90, 968, 758))
        ref = ask("Save it")["matches"][0]["ref"]
        ask.window["id"] = "2"
        self.assertFalse(A.press({"ref": ref})["ran"])
        ask.window["id"] = "1"
        button.name = "Delete it"
        self.assertFalse(A.press({"ref": ref})["ran"])
        button.name = "Save it"
        self.assertTrue(A.press({"ref": ref})["ok"])
        self.assertFalse(A.press({"ref": ref})["ok"], "one press a search")
        self.assertEqual(button.done, [0])

    def test_a_context_menu_or_plain_text_is_not_a_press(self):
        odd = El(BUTTON, "Odd", (116, 313, 50, 22), acts=("showContextMenu", "clickAncestor"))
        label = El(116, "Label", (116, 343, 50, 22), acts=("click",))
        ask = use(brave(1, odd, label)[0], (170, 90, 968, 758))
        self.assertNotIn("ref", ask("Odd")["matches"][0])
        self.assertNotIn("ref", ask("Label")["matches"][0])

    def test_a_box_already_that_way_is_left_alone(self):
        box = El(CHECK, "Agree", (54, 337, 13, 14), acts=("uncheck",), states=LIVE + (A.CHECKED, A.CHECKABLE))
        ask = use(brave(1, box)[0], (170, 90, 968, 758))
        m = ask("Agree")["matches"][0]
        self.assertTrue(m["checked"])
        self.assertEqual(A.press({"ref": m["ref"], "on": True}), {"ok": True, "ran": False})
        self.assertEqual(box.done, [])

    def test_a_hidden_box_is_found_on_its_row_and_pressed(self):
        box = El(CHECK, "Newsletter", (-29986, 337, 13, 14), acts=("check",), states=(A.ENABLED, A.SENSITIVE, A.FOCUSABLE, A.CHECKABLE))
        ask = use(brave(1, box)[0], (170, 90, 968, 758))
        m = ask("Newsletter")["matches"][0]
        self.assertTrue(A.press({"ref": m["ref"], "on": True})["ran"])
        self.assertEqual(box.done, [0])
        box.states.discard(A.FOCUSABLE)     # a trap for bots
        self.assertEqual(ask("Newsletter")["matches"], [])

    def test_a_gtk_list_opens_in_its_own_window_so_it_is_pressed_but_not_placed(self):
        large = El(ITEM, "Large", (3, 60, 200, 20), acts=("click",), states=(A.ENABLED, A.SENSITIVE))
        size = El(COMBO, "Size", (50, 200, 600, 30), [El(MENU, "", (0, 0, 200, 90), [large])], acts=("press",))
        name = El(ENTRY, "Name", (50, 100, 600, 30), states=LIVE + (A.FOCUSED, A.FOCUSABLE, A.EDITABLE), text="Ada")
        ask = use(El(FRAME, "start", (0, 0, 700, 500), [name, size]), (170, 90, 700, 500))
        self.assertEqual(ask("Large")["matches"], [])
        self.assertTrue(A.press({"ref": ask("Size")["matches"][0]["field"]})["ok"])
        large.states.add(A.SHOWING)
        m = ask("Large")["matches"][0]
        self.assertEqual((m["type"], m["x"], m["w"]), ("ListItem", 0, 1))
        self.assertNotIn("Large", [x["name"] for x in A.marks({"screen": SCREEN})["marks"]])
        self.assertIn("ref", m, "nothing to click there")
        self.assertTrue(A.press({"ref": m["field"]})["ok"])
        self.assertEqual(large.done, [0])
        self.assertNotIn("contains", ask(expect="Large")["focused"], "the cursor is in another field")

    def test_an_empty_window_still_says_what_is_in_front(self):
        got = use(El(FRAME, "start - Brave", (0, 0, 1000, 800)), (0, 0, 968, 758))("Save it")
        self.assertEqual((got["foreground"]["process"], got["matches"]), ("brave", []))


class Compositors(unittest.TestCase):
    def ask(self, how, answers):
        was, A.run = A.run, lambda *c: answers[c]
        try:
            return how()
        finally:
            A.run = was

    def test_hyprland(self):
        w = self.ask(A.hyprland, {("hyprctl", "-j", "activewindow"): json.dumps(
            {"address": "0x55", "at": [12, 34], "size": [800, 600], "pid": 7, "title": "t"})})
        self.assertEqual((w["id"], w["box"], w["title"]), ("0x55", (12, 34, 800, 600), "t"))
        self.assertIsNone(self.ask(A.hyprland, {("hyprctl", "-j", "activewindow"): "{}"}))

    def test_sway_counts_inside_its_border(self):
        tree = {"nodes": [{"nodes": [{"id": 9, "pid": 7, "name": "t", "focused": True,
                                      "rect": {"x": 0, "y": 23, "width": 1600, "height": 1177},
                                      "window_rect": {"x": 2, "y": 2, "width": 1596, "height": 1173}}]}]}
        w = self.ask(A.sway, {("swaymsg", "-r", "-t", "get_tree"): json.dumps(tree)})
        self.assertEqual(w["box"], (2, 25, 1596, 1173))


    def test_the_aios_desktop_says_it_itself(self):
        with tempfile.TemporaryDirectory() as d:
            path, hear = d + "/wayland-2.sock", socket.socket(socket.AF_UNIX)
            self.addCleanup(hear.close)
            hear.bind(path)
            hear.listen()

            def ask(windows):
                def answer():
                    s, _ = hear.accept()
                    with s:
                        self.assertEqual(json.loads(s.recv(100)), {"op": "list"})
                        s.sendall(json.dumps({"ok": True, "windows": windows}).encode() + b"\n")
                t = threading.Thread(target=answer)
                t.start()
                try:
                    return A.aios(path)
                finally:
                    t.join()

            one = {"id": 4, "pid": 7, "title": "t", "front": True, "x": 9, "y": 9, "width": 9, "height": 9,
                   "seen": {"x": 0, "y": 0, "width": 1600, "height": 1000}}
            w = ask([{**one, "id": 5, "front": False}, one])
            self.assertEqual((w["id"], w["pid"], w["box"]), ("4", 7, (0, 0, 1600, 1000)))
            self.assertIsNone(ask([{**one, "front": False}]))
            with self.assertRaises(A.Fail):
                A.aios(d + "/none.sock")
            # Only from inside it.
            self.assertIsNotNone(A.compositor({"AIOS_DESKTOP": path, "WAYLAND_DISPLAY": "wayland-2"}))
            self.assertIsNone(A.compositor({"AIOS_DESKTOP": path, "WAYLAND_DISPLAY": "wayland-0"}))

unittest.main()
