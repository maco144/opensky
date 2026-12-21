const {
  app,
  BrowserWindow,
  globalShortcut: electronShortcut,
  dialog,
  Notification,
  ipcMain,
  screen,
  desktopCapturer,
  session,
  systemPreferences,
  safeStorage,
  clipboard,
  ClipboardItem,
  nativeImage,
  shell,
  Menu,
  Tray,
} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const {
  languageCatalog,
  languageCode,
  languageInstructions,
  whisperLanguage,
} = require("./languages");
const { LocalCommands, folders, programs, validate } = require("./commands");
const Live = require("./realtime");
const { Gemini } = require("./gemini");
const LocalVision = require("./local-vision");
const MiniCPM = require("./minicpm");
const { Vercel, gatewayModels } = require("./vercel");
const { ready, discover } = require("./local-services");
const { Subscription, Server } = require("./codex");
const { OpenRouter, catalog } = require("./openrouter");
const { Aios } = require("./aios");
const {
  availableKey,
  modelSettings,
  credentials,
  readKey,
  saveConfig,
  codexModels,
  liveModels,
  defaults,
} = require("./providers");
const { Updates } = require("./updates");
const { permissions, requestMicrophone } = require("./permissions");
const { pointed } = require("./point");
const { Visibility } = require("./visibility");
const {
  pointerMode,
  movedDuringAction,
  watchMovement,
  alignWindowsPointer,
} = require("./input-guard");
const { Views, aims } = require("./view");
let visibility;
const provider = () => config.provider || availableKey(config) || "chatgpt";
let auth;
async function account(login) {
  auth?.close("Sign-in cancelled.");
  const client = (auth = new Server());
  try {
    const list = async () =>
      codexModels((await client.request("model/list")).data);
    if (await client.account()) return await list();
    if (!login) return [];
    const { authUrl, loginId } = await client.request("account/login/start", {
      type: "chatgpt",
    });
    const url = new URL(authUrl);
    if (url.origin !== "https://auth.openai.com")
      throw Error("Unexpected sign-in location.");
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Sign-in timed out. Try again.")),
        180000,
      );
      client.onError = (message) => {
        clearTimeout(timer);
        reject(Error(message));
      };
      client.onEvent = ({ method, params }) => {
        if (method !== "account/login/completed" || params.loginId !== loginId)
          return;
        clearTimeout(timer);
        if (params.success) resolve(true);
        else reject(Error("Sign-in was cancelled."));
      };
      shell.openExternal(authUrl).catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    return await list();
  } finally {
    client.close();
    if (auth === client) auth = null;
  }
}
ipcMain.handle("account", (_, login) => account(login));
const shortcuts = new LocalCommands();
// Reads controls by name. Linux has one once its helper says it can work here (below).
let uia = process.platform === "win32" ? new (require("./uia").Uia)() : null;
// "Watch me": a red sign stays on the screen for as long as it records (teach.js).
let sign = null;
const recorder =
  process.platform === "win32"
    ? new (require("./teach").Recorder)({
        changed: (on) => {
          if (sign && !sign.isDestroyed()) sign.destroy();
          sign = null;
          trayMenu();
          if (!on) return;
          const a = primary().workArea;
          sign = windowFor("teach", {
            focusable: false,
            width: 380,
            height: 44,
            x: Math.round(a.x + (a.width - 380) / 2),
            y: a.y + a.height - 56,
          });
          sign.setIgnoreMouseEvents(true);
          sign.showInactive();
        },
      })
    : null;
const files = new (require("./files").Files)();
const linux = process.platform === "linux";
// On Linux, the AIOS desktop's own hands when it started Opensky to be them (hands.js).
const handsKey = linux && require("./hands").givenKey();
const driver = handsKey
  ? new (require("./hands").Hands)(handsKey)
  : linux
    ? require("./linux").linux()
    : require("./native");
const globalShortcut = driver.keys ?? electronShortcut;
const TAP_MS = 300; // the shortcut down for longer is held, for talking
// Keep overlay bounds and input transparency under XWayland. Hyprland handles
// actual input and capture, including native Wayland clients.
if (driver.hypr) app.commandLine.appendSwitch("ozone-platform", "x11");
const mac = process.platform === "darwin";
// The standing link that lets AIOS see and arrange this computer's windows (surfaces.js).
let windowLink = null,
  windowNote = "";
let bar,
  overlay,
  tray,
  live,
  voice = false,
  busy = false,
  epoch = 0,
  previous,
  escapeTime = 0,
  idleTimer,
  clearMarks;
let config = {},
  configPath,
  shortcut;
const ui = (name, data) =>
  !bar.isDestroyed() && bar.webContents.send("ui", name, data);
const status = (text) => ui("status", text);
const primary = () => screen.getPrimaryDisplay();
// The display AIOS works on: the one the window in front is on (Windows), so a window on a
// second monitor is what AIOS sees, clicks and measures. Set by its frames and UI Automation
// reads; act() and the overlay use it until the next. null: the primary, as before.
let aiosDisplay = null;
function frontDisplay() {
  if (process.platform !== "win32" || typeof driver.rect !== "function")
    return primary();
  // While you type in the bar, the window in front is the bar: use the one before it.
  const win =
    bar && !bar.isDestroyed() && bar.isFocused() ? previous : driver.active?.();
  const r = win ? driver.rect(win) : null;
  if (!r) return primary();
  return screen.getDisplayMatching(screen.screenToDipRect(null, r));
}
const physical = (d) => screen.dipToScreenRect(null, d.bounds);
// The same for the control reader. Hyprland counts in its own units, not in pixels.
// X11 has no dipToScreenRect: its corners, by the same call that places a click.
async function measured(d) {
  if (driver.direct) return driver.monitor();
  if (!linux) return physical(d);
  const { x, y, width, height } = d.bounds;
  const a = screen.dipToScreenPoint({ x, y }),
    b = screen.dipToScreenPoint({ x: x + width, y: y + height });
  return { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y };
}
// A still of one display for AIOS: desktopCapturer's thumbnail at most 1440 on the long side,
// as the stream's frames are. Null when that display is not among the sources.
async function displayFrame(d) {
  const p = physical(d);
  const k = Math.min(1, 1440 / Math.max(p.width, p.height));
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: {
      width: Math.round(p.width * k),
      height: Math.round(p.height * k),
    },
  });
  const src = sources.find((s) => s.display_id === String(d.id));
  if (!src || src.thumbnail.isEmpty()) return null;
  return (
    "data:image/jpeg;base64," + src.thumbnail.toJPEG(78).toString("base64")
  );
}
const apiKey = () => readKey(provider(), config, safeStorage);
const tip = (text) =>
  tray?.setToolTip(windowNote ? text + "\n" + windowNote : text);
// On only when you ticked it, with AIOS as the connection: on Windows, and on Linux for the
// AIOS desktop, from when it starts until it closes.
function linkWindows() {
  windowLink?.stop();
  windowLink = null;
  if (!(process.platform === "win32" || linux) || !config.aiosWindows) return;
  const token = provider() === "aios" && apiKey();
  if (!token) return;
  const { Surfaces } = require("./surfaces");
  const state = (text) => {
    windowNote = text;
    tip(voice ? listeningTip() : "Opensky");
  };
  if (linux) {
    const { Compositor } = require("./compositor");
    const desktop = new Compositor({
      up: () => link.start(),
      down: () => link.stop(),
    });
    const link = new Surfaces({
      token,
      state,
      arrange: desktop,
      held: () => desktop.held(),
      displays: () => desktop.displays(),
    });
    windowLink = {
      stop: () => {
        desktop.stop();
        link.stop();
      },
    };
    return desktop.start();
  }
  const { Arrange } = require("./arrange");
  windowLink = new Surfaces({
    token,
    arrange: new Arrange(),
    held: () => driver.holding(),
    displays: () => {
      const first = primary().id;
      return screen
        .getAllDisplays()
        .sort((a, b) => (b.id === first) - (a.id === first))
        .map((d, i) => ({
          id: i + 1,
          primary: d.id === first,
          ...screen.dipToScreenRect(null, d.workArea),
        }));
    },
    state,
  });
  windowLink.start();
}
const permissionState = () =>
  driver.hands
    ? {
        input: "ready",
        screen: "test",
        mic: "test",
        detail: "The AIOS desktop clicks and types for Opensky.",
      }
    : permissions(process.platform, systemPreferences, driver.hypr);
const updates = new Updates({
  app,
  dialog,
  shell,
  Notification,
  busy: () => busy || voice,
  beforeRestart: () => stop(),
  progress: (text) => {
    tip(text || (voice ? listeningTip() : "Opensky"));
    ui("updateProgress", text);
  },
});
ipcMain.handle("checkUpdates", () => updates.check());
// Like update checks, pointer tolerance is available without a provider.
ipcMain.handle("pointerMode", (_, mode) => {
  if (mode !== pointerMode(mode)) throw Error("Unknown pointer tolerance.");
  const next = { ...config, pointerMode: mode };
  fs.writeFileSync(configPath, JSON.stringify(next), { mode: 0o600 });
  config = next;
});
ipcMain.handle("automaticUpdates", (_, enabled) => {
  const next = { ...config, automaticUpdates: enabled === true };
  fs.writeFileSync(configPath, JSON.stringify(next), { mode: 0o600 });
  config = next;
  updates.schedule(next.automaticUpdates);
});
function settings() {
  return {
    version: app.getVersion(),
    packaged: app.isPackaged,
    automaticUpdates: !!config.automaticUpdates,
    provider: provider(),
    fallbackProvider: availableKey(config) || "gemini",
    defaults,
    models: modelSettings(config),
    liveModels,
    credentials: credentials(config),
    language: languageCode(config.language),
    languages: languageCatalog(),
    preferences: config.preferences || "",
    slow: !!config.slow,
    pointerMode: pointerMode(config.pointerMode),
    speed: config.speed || "",
    shortcut,
    autoListen: !!config.autoListen,
    aiosWindows: !!config.aiosWindows,
    // Whether there are windows here that AIOS could arrange.
    canArrange:
      process.platform === "win32" ||
      (linux && require("./compositor").sockets().length > 0),
    onboarded: !!config.onboarded,
    platform: process.platform,
    hypr: !!driver.hypr,
    permissions: permissionState(),
  };
}
ipcMain.handle("aiosStatus", async () => ({
  server: process.env.AIOS_URL || "https://eudaimonia.win",
  speech: await ready("whisper").then(
    () => true,
    () => false,
  ),
}));
ipcMain.handle("gatewayModels", async () => {
  const [models, speech] = await Promise.all([
    gatewayModels().catch(() => []),
    ready("whisper").then(
      () => true,
      () => false,
    ),
  ]);
  return { models, speech };
});
let routerList;
ipcMain.handle("routerModels", async () => {
  routerList = await catalog();
  return routerList;
});
const openMicrophone = () =>
  shell.openExternal(
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  );
ipcMain.handle("permissions", async (_, action) => {
  if (action === "input" && mac) {
    systemPreferences.isTrustedAccessibilityClient(true);
    if (!systemPreferences.isTrustedAccessibilityClient(false))
      shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );
  }
  if (action === "screen" && mac)
    shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    );
  if (action === "mic" && mac)
    await requestMicrophone(systemPreferences, openMicrophone);
  if (action === "mic" && process.platform === "win32")
    shell.openExternal("ms-settings:privacy-microphone");
  if (action === "help" && linux)
    shell.openExternal(
      "https://github.com/saadkamal/opensky/blob/main/docs/linux.md",
    );
  return permissionState();
});
ipcMain.handle("testScreen", async () => {
  if (driver.direct) {
    await media("frame");
    return true;
  }
  return false;
});
// On the AIOS desktop the bar's window keeps one size, and the bar grows inside it: a window that
// changes size shows the bar cut off until its page has caught up, on an old laptop for long.
let roomy = 0;
function position(height) {
  const a = primary().workArea;
  if (roomy) height = roomy = Math.min(670, a.height - 24);
  bar.setBounds({
    x: Math.round(a.x + (a.width - 480) / 2),
    y: a.y + 12,
    width: 480,
    height,
  });
}
function show() {
  if (visibility) visibility.parked = false;
  if (!bar.isFocused()) previous = driver.active?.();
  bar.show();
  bar.focus();
  driver.grab?.().catch(() => {}); // a Wayland window cannot take the keyboard itself
  ui("focus");
}
async function release() {
  if (!bar.isFocused()) return;
  if (driver.direct) {
    await driver.release();
    return;
  }
  if (linux) {
    bar.hide();
    bar.showInactive();
    return;
  }
  bar.blur();
  if (previous) driver.focus?.(previous);
}
function watchEscape() {
  if (!globalShortcut.isRegistered("Escape"))
    globalShortcut.register("Escape", () => {
      const now = Date.now();
      if (now - escapeTime < 1000) {
        stop();
        bar.hide();
      } else {
        stop();
        watchEscape();
        setTimeout(() => {
          if (!busy && !voice) globalShortcut.unregister("Escape");
        }, 1050);
        status("Paused · Esc again to close");
      }
      escapeTime = now;
    });
}
function cancel() {
  disarm();
  epoch++;
  ui("cancel");
  if (!overlay.isDestroyed()) {
    overlay.hide();
    overlay.webContents.send("clear");
  }
}
function stop(message = "") {
  shortcuts.reset();
  clearTimeout(idleTimer);
  cancel();
  live?.close();
  live = null;
  voice = busy = false;
  visibility?.restore();
  tip("Opensky");
  globalShortcut.unregister("Escape");
  ui("reset");
  status(message);
}
function listeningTip() {
  return liveModels[provider()] || provider() === "minicpm"
    ? "Opensky · Sharing screen and microphone"
    : "Opensky · Listening";
}
function finish(message) {
  visibility?.restore();
  tip(voice ? listeningTip() : "Opensky");
  disarm();
  busy = false;
  status(message);
  ui("busy", false);
  if (!voice) {
    globalShortcut.unregister("Escape");
    ui("release");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      live?.close();
      live = null;
    }, 90000);
  }
}
// Only monitor physical input while a model is deciding what to do.
const cursor = () =>
  driver.direct ? driver.cursor() : screen.getCursorScreenPoint();
let monitor;
function disarm() {
  clearInterval(monitor);
  monitor = null;
}
// pointer: false keeps typing and the bar as takeovers but not the pointer. AIOS
// uses it while its model thinks: the kernel looks again before every batch and
// act() checks the pointer per step, and the person had just clicked Yes in the bar.
function arm(options = {}) {
  disarm();
  const moved = watchMovement(config.pointerMode);
  let reading = false;
  const id = (monitor = setInterval(
    async () => {
      if (reading) return;
      reading = true;
      let current;
      try {
        current = await cursor();
      } catch (e) {
        if (id === monitor) stop(e.message);
        return;
      } finally {
        reading = false;
      }
      if (id !== monitor) return;
      if (bar.isDestroyed()) return disarm();
      const why =
        options.pointer !== false && moved(current)
          ? "you moved the pointer"
          : driver.typing() && !(options.bar === false && bar.isFocused())
            ? "a key is down"
            : options.bar !== false && bar.isFocused()
              ? "the bar has focus"
              : "";
      if (!why) return;
      // AIOS holds a paused turn for "continue"; other connections end it.
      if (live?.pause) {
        disarm();
        live.pause(why);
        return;
      }
      live?.interrupt();
      finish("Paused · You took control (" + why + ")");
    },
    driver.hypr ? 140 : 45,
  ));
}
let requestId = 0;
const requests = new Map();
ipcMain.on("result", (_, id, value, error) => requests.get(id)?.(value, error));
async function media(kind, arg) {
  if (driver.hands && kind === "record")
    throw Error("Recording does not work on the AIOS desktop yet.");
  if (driver.direct && kind !== "record") {
    const output = await driver.monitor();
    const shot = await driver.screenshot(output.name);
    let img = shot.data
      ? nativeImage.createFromBitmap(shot.data, shot)
      : nativeImage.createFromBuffer(shot);
    if (img.isEmpty()) throw Error("No screen image.");
    const { width, height } = img.getSize();
    if (kind === "crop") {
      const x = Math.floor((width * arg.x) / 1000),
        y = Math.floor((height * arg.y) / 1000);
      return img
        .crop({
          x,
          y,
          width: Math.max(1, Math.floor((width * arg.w) / 1000)),
          height: Math.max(1, Math.floor((height * arg.h) / 1000)),
        })
        .toDataURL();
    }
    if (Math.max(width, height) > 1440)
      img = img.resize(width >= height ? { width: 1440 } : { height: 1440 });
    return "data:image/jpeg;base64," + img.toJPEG(78).toString("base64");
  }
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(
      () => requests.get(id)?.(null, "Screen capture timed out."),
      25000,
    );
    requests.set(id, (value, error) => {
      clearTimeout(timer);
      requests.delete(id);
      if (error) reject(Error(error));
      else resolve(value);
    });
    ui("media", { id, kind, arg });
  });
}
function mark(s) {
  const b = (aiosDisplay ?? primary()).bounds;
  const o = overlay.getBounds();
  if (!overlay.isVisible() || o.x !== b.x || o.y !== b.y || o.width !== b.width)
    overlay.setBounds(b);
  overlay.showInactive();
  overlay.webContents.send("mark", s);
  clearTimeout(clearMarks);
  clearMarks = setTimeout(() => {
    overlay.hide();
    overlay.webContents.send("clear");
  }, 7000);
}
// A new tab of the default browser; on the AIOS desktop, always one there.
const openAddress = (url) =>
  driver.openUrl
    ? driver.openUrl(url, path.join(app.getPath("userData"), "browser"))
    : shell.openExternal(url);
async function openProgram(name) {
  if (folders.includes(name)) {
    const error = await shell.openPath(app.getPath(name));
    if (error) throw Error("Could not open the " + name + " folder.");
    return;
  }
  if (name === "browser" && driver.openUrl)
    return openAddress("https://www.google.com");
  if (linux) return driver.launch(name);
  const target = programs[name][mac ? 0 : 1];
  if (mac) await promisify(execFile)("/usr/bin/open", ["-a", target]);
  else if (target.endsWith(".exe"))
    await new Promise((resolve, reject) => {
      const child = require("node:child_process").spawn(target, [], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  else await shell.openExternal(target);
}
// The screen each AIOS screenshot showed, so a click planned on it is refused once another
// window is in its place (view.js). Windows and the AIOS desktop: elsewhere screenshots carry
// no view.
const views =
  process.platform === "win32"
    ? new Views(
        () => driver.view(bar.isFocused() ? previous : null),
        driver.hit,
      )
    : driver.hands
      ? new Views(() => driver.view())
      : null;
const onDisplay = (b, x, y) => ({
  x: b.x + Math.min(b.width - 1, Math.round((x * b.width) / 1000)),
  y: b.y + Math.min(b.height - 1, Math.round((y * b.height) / 1000)),
});
async function act(steps, localOnly = false, viewId) {
  disarm();
  if (!localOnly) shortcuts.reset();
  const token = epoch;
  const view = viewId && views ? views.named(viewId) : null;
  // The display the screenshot was of: a reading since may have moved aiosDisplay on.
  const bounds = driver.direct
    ? await driver.monitor()
    : (view?.bounds ?? (aiosDisplay ?? primary()).bounds);
  const mode = pointerMode(config.pointerMode);
  let last = await (localOnly && driver.theirs ? driver.theirs() : cursor()),
    result = "";
  const batch = validate(steps);
  let done = 0;
  // Keys go to the window in front wherever the pointer is: before a key step only a
  // deliberate move counts, not a nudge of the mouse. Pointer steps stay strict.
  const keySlack = 120;
  const check = async (pointerStep = true) => {
    const current = await cursor();
    if (token !== epoch) throw Error("Cancelled");
    const moved = pointerStep
      ? movedDuringAction(mode, last, current)
      : Math.hypot(current.x - last.x, current.y - last.y) > keySlack;
    const why = moved
      ? "you moved the pointer"
      : bar.isFocused()
        ? "the bar has focus"
        : driver.typing()
          ? "a key is down"
          : "";
    if (why)
      throw Error(
        "Paused · You took control (" +
          why +
          ")" +
          (batch.length > 1
            ? " · after " + done + " of " + batch.length + " steps"
            : ""),
      );
    return current;
  };
  if (view) {
    const { points, keys } = aims(batch);
    const at = points.map((p) => {
      const on = p ? onDisplay(bounds, ...p) : last;
      return driver.direct ? on : screen.dipToScreenPoint(on);
    });
    if (at.length || keys) await views.check(view, at, keys);
  }
  for (const [index, s] of batch.entries()) {
    done = index; // steps finished before this one (early continues skip a counter at the end)
    const a = s.action;
    if (token !== epoch) throw Error("Cancelled");
    const pointerInput = a.includes("click") || a === "scroll";
    let observed;
    if (!["label", "line", "box", "open", "record"].includes(a))
      observed = await check(pointerInput || a === "move");
    status(a.replaceAll("_", " ") + "…");
    if (["label", "box", "line"].includes(a)) {
      mark(s);
      continue;
    }
    if (a === "copy_region") {
      const data = await media("crop", s);
      await check();
      const prefix = "data:image/png;base64,";
      if (!data.startsWith(prefix)) throw Error("Expected a PNG screenshot");
      const image = new Blob(
        [Buffer.from(data.slice(prefix.length), "base64")],
        {
          type: "image/png",
        },
      );
      const copy = () =>
        clipboard.write([new ClipboardItem({ "image/png": image })]);
      await (driver.holdingKeyboard
        ? driver.holdingKeyboard(copy, () => bar.isFocused())
        : copy());
      result = "Screenshot copied";
      continue;
    }
    if (a === "record") {
      const data = await media("record", s.seconds);
      if (token !== epoch) return;
      const file = path.join(
        app.getPath("videos"),
        "Opensky-" + Date.now() + ".webm",
      );
      await fs.promises.writeFile(file, Buffer.from(data));
      result = "Saved " + file;
      continue;
    }
    if (a === "open") {
      await openProgram(s.text);
      if (!localOnly) await delay(220);
      continue;
    }
    if (a === "wait") {
      await delay(400);
      continue;
    }
    if (mac && !systemPreferences.isTrustedAccessibilityClient(false))
      throw Error("Allow Accessibility in Settings to control apps.");
    if (s.x != null && (a === "move" || pointerInput)) {
      const p = onDisplay(bounds, s.x, s.y);
      const start = last;
      const frames = config.slow ? 16 : 1;
      for (let i = 1; i <= frames; i++) {
        await check();
        last = {
          x: Math.round(start.x + ((p.x - start.x) * i) / frames),
          y: Math.round(start.y + ((p.y - start.y) * i) / frames),
        };
        await driver.move(
          mac || driver.direct ? last : screen.dipToScreenPoint(last),
        );
        if (frames > 1) await delay(12);
      }
      if (a.includes("click")) await delay(15);
      if (
        a.includes("click") ||
        (a === "scroll" && process.platform === "win32")
      )
        observed = await check();
    }
    if (pointerInput) {
      if (visibility.park(last)) {
        await delay(35);
        observed = await check();
      }
      if (process.platform === "win32")
        alignWindowsPointer(last, observed, screen, driver.move);
    }
    if (a.includes("click")) {
      await driver.click(
        last,
        a === "right_click" ? "right" : "left",
        a === "double_click" ? 2 : 1,
      );
    }
    if (a === "scroll") await driver.scroll(s.dy, s.x == null ? null : last);
    if (a === "press") {
      // Otherwise our global stop shortcut intercepts Escape before it
      // reaches the active app (e.g. leaving a text box in Excalidraw).
      const sendEscape =
        s.text.trim().toLowerCase() === "escape" &&
        globalShortcut.isRegistered("Escape");
      if (sendEscape) globalShortcut.unregister("Escape");
      try {
        await driver.press(s.text);
      } finally {
        if (sendEscape && token === epoch && (busy || voice)) watchEscape();
      }
    }
    if (a === "type") {
      for (const chunk of linux ? [s.text] : s.text.match(/.{1,60}/gsu)) {
        await check();
        await driver.type(chunk);
        await delay(12);
      }
    }
    if (!localOnly) await delay(config.slow ? 250 : 55);
  }
  return result;
}
function configured() {
  return Boolean(config.provider || availableKey(config));
}
function connect() {
  if (!configured())
    throw Error(
      "Choose a connection in Settings and save before sharing your screen.",
    );
  clearTimeout(idleTimer);
  if (live) return live;
  const mode = provider();
  aiosDisplay = null; // a new connection starts on the primary until AIOS looks
  const key = apiKey();
  if (mode === "vercel" && !key)
    throw Error("Add your Vercel AI Gateway API key in Settings.");
  if (mode === "openrouter" && !key)
    throw Error("Add your OpenRouter API key in Settings.");
  if (mode === "api" && !key)
    throw Error(
      "Add an OpenAI API key in Settings for voice and screen requests.",
    );
  if (mode === "aios" && !key)
    throw Error("Add your AIOS device token in Settings.");
  const Client = {
    chatgpt: Subscription,
    api: Live,
    gemini: Gemini,
    routerlive: Gemini,
    ollama: LocalVision,
    studio: LocalVision,
    minicpm: MiniCPM,
    openrouter: OpenRouter,
    vercel: Vercel,
    aios: Aios,
  }[mode];
  let settled;
  function prepare() {
    if (visibility.park()) {
      tip(voice ? listeningTip() : "Opensky · Working");
      settled = delay(55);
    }
  }
  return (live = new Client(key, {
    prepare,
    provider: mode,
    model: modelSettings(config)[mode],
    speed: config.speed,
    selected: (model) => ui("model", model),
    audioEnabled: !!config.routerAudio,
    language: languageCode(config.language),
    preferences: [languageInstructions(config.language), config.preferences]
      .filter(Boolean)
      .join("\n"),
    cancel,
    shortcuts,
    act,
    done: finish,
    preview: () => visibility?.restore(),
    error: (message) => {
      stop(message);
      if (
        mode === "chatgpt" &&
        /Sign in with ChatGPT|available ChatGPT vision model|Codex CLI/.test(
          message,
        )
      )
        ui("reconnect");
    },
    status: (text) => {
      busy = true;
      ui("busy", true);
      watchEscape();
      status(text);
    },
    frame: async (background = false) => {
      const token = epoch;
      // Keep the sharing indicator and Stop button visible between commands.
      if (background !== true) prepare();
      await settled;
      if (token !== epoch) return "";
      if (mode === "aios" && process.platform === "win32") {
        // The display of the window in front, the same one UI Automation measures and act()
        // clicks on. No still of it: no frame, never the primary's in its place (the model
        // would plan clicks for a screen they do not land on).
        aiosDisplay = frontDisplay();
        // Before the still, not after: what opens while it is taken makes the view stale.
        views.take(aiosDisplay.bounds);
        if (aiosDisplay.id !== primary().id)
          return (await displayFrame(aiosDisplay).catch(() => null)) || "";
      }
      if (mode === "aios" && driver.hands)
        views.take(await driver.monitor(), await driver.view());
      return media("frame");
    },
    ...(views ? { view: () => views.id } : {}),
    arm,
    disarm,
    asking: (on) => ui("approval", !!on),
    // A paused turn waits for the person: bring back a bar we hid for a click, or they
    // never see Continue / Stop (12-15: "it seems to have disappeared").
    pausing: (on) => {
      if (on) {
        visibility?.restore();
        if (!bar.isDestroyed() && !bar.isVisible()) bar.showInactive();
      }
      ui("paused", !!on);
    },
    ...(uia
      ? {
          // Boxes measured on the display AIOS works on, the same one its clicks go to.
          state: async (query) => {
            aiosDisplay = frontDisplay();
            return uia.snapshot({
              ...query,
              screen: await measured(aiosDisplay),
            });
          },
          page: (maxChars) => uia.page({ maxChars }),
          ...(handsKey
            ? {
                windows: {
                  search: async (name) => driver.windowsNamed(name),
                  focus: (id) => driver.focusWindow(id),
                },
              }
            : {}),
          ...(process.platform === "win32"
            ? {
                power: (action) => require("./power").power(action),
                folder: (name) => uia.folder(name),
                windows: {
                  search: (name) => uia.windows({ name }),
                  focus: (id) => uia.focus(id),
                },
              }
            : {}),
          // The same "you have the keyboard" rule as a batch; the pointer is not used, so
          // moving the mouse does not stop it.
          press: (id, on) => {
            const why = bar.isFocused()
              ? "the bar has focus"
              : driver.typing()
                ? "a key is down"
                : "";
            if (why)
              throw Object.assign(
                Error("Paused · You took control (" + why + ")"),
                { code: "not_pressed" },
              );
            return uia.press(id, on);
          },
          point: async () => {
            const display = frontDisplay();
            const [area, at] = [
              await measured(display),
              driver.theirs
                ? await driver.theirs()
                : screen.dipToScreenPoint(screen.getCursorScreenPoint()),
            ];
            return pointed(at, area, () =>
              uia.marks({ max: 300, screen: area }),
            );
          },
          marks: async (max, types) =>
            uia.marks({
              max,
              types,
              screen: await measured(aiosDisplay ?? frontDisplay()),
            }),
        }
      : {}),
    files,
    ...(recorder ? { teach: recorder } : {}),
    // Opens it in its usual app; "" on success, else why not.
    openPath: (file) => shell.openPath(file),
    openUrl: openAddress,
    // After a typed yes: hand focus back and let the keys come up before acting.
    settle: async () => {
      await release();
      const until = Date.now() + 1500;
      while ((driver.typing() || bar.isFocused()) && Date.now() < until)
        await delay(25);
    },
  }));
}
ipcMain.handle("settings", settings);
ipcMain.handle("localModels", (_, id) => discover(id));
ipcMain.handle("localGuide", () =>
  shell.openExternal(
    "https://github.com/saadkamal/opensky/blob/main/docs/local.md",
  ),
);
ipcMain.handle("getKey", (_, id) => {
  if (id === "vercel")
    return shell.openExternal(
      "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
    );
  if (id === "gemini")
    return shell.openExternal("https://aistudio.google.com/apikey");
  if (id === "routerlive" || id === "openrouter")
    return shell.openExternal("https://openrouter.ai/settings/keys");
  if (id === "api")
    return shell.openExternal("https://platform.openai.com/api-keys");
  if (id === "aios")
    return shell.openExternal(
      "https://github.com/maco144/opensky/blob/main/docs/aios.md",
    );
});
ipcMain.handle("save", (_, prefs) => {
  const next = saveConfig(config, prefs, safeStorage);
  if (prefs.provider === "openrouter") {
    const entry = routerList?.find((m) => m.id === prefs.model);
    next.routerAudio = entry?.audio ?? prefs.model === defaults.openrouter;
    if (!next.routerAudio) next.autoListen = false;
  }
  fs.writeFileSync(configPath, JSON.stringify(next), { mode: 0o600 });
  config = next;
  stop();
  linkWindows();
  return settings();
});
ipcMain.on("resize", (_, h) => {
  if (bar.isDestroyed()) return;
  const height = Math.max(82, Math.min(roomy || 670, Math.ceil(h)));
  if (roomy) return void driver.bar(height);
  const bounds = bar.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - height));
  if (bounds.height !== height || bounds.y !== y)
    bar.setBounds({ ...bounds, y, width: 480, height });
});
ipcMain.on("stop", () => stop());
ipcMain.on("hide", () => {
  stop();
  bar.hide();
});
ipcMain.on("audio", (_, bytes) => {
  if (voice) live?.audio(bytes);
});
// The key is up: the microphone is off already (bar.js), and what was said is asked.
ipcMain.on("spoken", async () => {
  if (!voice || !live?.speech?.held) return;
  const token = epoch;
  voice = false;
  busy = true;
  ui("busy", true);
  await release();
  // Escape, or another request, came first. Speaking itself begins a new epoch, before this.
  if (token !== epoch || !live?.speech) return;
  if (live.speech.letGo()) return;
  const nothing = "I heard nothing. Hold the key while you talk.";
  if (live.turn) status(live.asked(nothing));
  else finish(nothing);
});
ipcMain.handle("voice", async (_, automatic = false, held = false) => {
  const requested = epoch;
  if (
    ["studio", "ollama", "vercel", "aios"].includes(provider()) &&
    !whisperLanguage(config.language)
  )
    throw Error(
      "Whisper cannot transcribe this language. Use text or change your connection or language.",
    );
  if (provider() === "api" && !apiKey())
    throw Error("Add an OpenAI API key in Settings first.");
  if (mac)
    await requestMicrophone(
      systemPreferences,
      automatic ? null : openMicrophone,
    );
  if (requested !== epoch) return;
  let client;
  try {
    client = connect();
  } catch (e) {
    if (provider() === "chatgpt") ui("reconnect");
    throw e;
  }
  if (requested !== epoch) return;
  if (client.voiceReady) {
    watchEscape();
    ui("busy", true);
    status(
      provider() === "chatgpt"
        ? "Connecting to ChatGPT…"
        : liveModels[provider()]
          ? "Connecting to Gemini Live…"
          : provider() === "openrouter"
            ? "Preparing OpenRouter…"
            : provider() === "minicpm"
              ? "Loading MiniCPM Live…"
              : provider() === "aios"
                ? "Preparing voice…"
                : "Checking local Whisper…",
    );
    await client.voiceReady();
  }
  if (requested !== epoch) return;
  // Held: the bar keeps the keyboard, or it would not see the key come up.
  if (held) client.hold();
  else await release();
  if (requested !== epoch) return;
  voice = true;
  ui("busy", false);
  tip(listeningTip());
  watchEscape();
  const listening = held ? "Listening… let go to send" : "Listening…";
  status(client.asked ? client.asked(listening) : listening);
  return { capture: !driver.direct, rate: client.rate || 24000 };
});
// Prepare the local CLI during typing. No microphone, frames or prompt are sent.
ipcMain.on("warm", () => {
  if (!configured() || provider() !== "chatgpt" || live || busy || voice)
    return;
  try {
    const candidate = connect();
    const report = candidate.error;
    candidate.error = (message) => {
      if (busy || voice) report(message);
      else if (live === candidate) {
        live = null;
        if (
          /Sign in with ChatGPT|available ChatGPT vision model|Codex CLI/.test(
            message,
          )
        )
          ui("reconnect");
      }
    };
    idleTimer = setTimeout(() => {
      if (live === candidate) {
        candidate.close();
        live = null;
      }
    }, 90000);
  } catch (e) {
    if (/Codex CLI/.test(e.message)) ui("reconnect");
  }
});
ipcMain.on("command", async (_, input) => {
  if (!input.trim()) return;
  const step = shortcuts.match(input, config.language);
  if (!step && !configured()) {
    ui("setup", input);
    return;
  }
  if (live) live.interrupt();
  else cancel();
  watchEscape();
  clearTimeout(idleTimer);
  const token = epoch;
  busy = true;
  ui("busy", true);
  try {
    await release();
    if (token !== epoch) return;

    if (step) {
      if (!["label", "open", "record", "copy_region"].includes(step.action))
        await delay(35);
      if (token !== epoch) return;
      const result = await act([step], true);
      if (token === epoch) {
        shortcuts.completed(step);
        finish(result || "Done");
      }
    } else {
      const client = connect();
      await client.ask(input).catch((e) => client.fail(e.message));
    }
  } catch (e) {
    if (token === epoch) stop(e.message);
  }
});
function trayMenu() {
  if (!tray || tray.isDestroyed()) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Show Opensky", click: show },
      { label: "Stop", click: () => stop() },
      ...(recorder?.recording
        ? [{ label: "Stop watching me", click: () => recorder.cancel() }]
        : []),
      { label: "Check for Updates…", click: () => updates.check() },
      { type: "separator" },
      { label: "Quit Opensky", click: () => app.quit() },
    ]),
  );
}
function windowFor(file, options, query) {
  const win = new BrowserWindow({
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
    ...options,
  });
  win.setAlwaysOnTop(true, "floating");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, file + ".html"), { query });
  return win;
}
if (!app.requestSingleInstanceLock() || process.argv.includes("--stop"))
  app.quit();
else
  app.whenReady().then(async () => {
    // Before any window: the desktop has to know which ones are Opensky's.
    await driver.ready?.catch((e) =>
      console.error("AIOS desktop: " + e.message),
    );
    if (linux) {
      const reader = new (require("./atspi").Atspi)();
      void reader.unavailable().then((why) => {
        if (why) console.log("Controls are not read here: " + why);
        else uia = reader;
      });
    }
    configPath = path.join(app.getPath("userData"), "preferences.json");
    if (fs.existsSync(configPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (saved && typeof saved === "object") config = saved;
      } catch {
        console.warn("Could not read preferences. Using defaults.");
      }
    }
    session.defaultSession.setDisplayMediaRequestHandler(
      async (req, callback) => {
        if (req.frame !== bar.webContents.mainFrame) return callback({});
        try {
          const sources = await desktopCapturer.getSources({
            types: ["screen"],
            thumbnailSize: { width: 0, height: 0 },
          });
          const video =
            sources.find((s) => s.display_id === String(primary().id)) ||
            (sources.length === 1 ? sources[0] : null);
          callback(video ? { video } : {});
        } catch {
          callback({});
        }
      },
    );
    overlay = windowFor("overlay", { focusable: false, ...primary().bounds });
    overlay.setIgnoreMouseEvents(true);
    if (await driver.bar?.(94))
      roomy = Math.min(670, primary().workArea.height - 24);
    bar = windowFor(
      "bar",
      { width: 480, height: roomy || 94, ...(mac ? { type: "panel" } : {}) },
      roomy ? { roomy: "1" } : {},
    );
    visibility = new Visibility(bar);
    // There, pictures and clicks go past the bar: it never has to hide.
    if (driver.hands) visibility.park = () => false;
    position(94);
    if (process.platform === "win32")
      setInterval(() => {
        // It can tick once more while the app closes, and an error then holds the app open.
        if (!bar.isDestroyed() && !bar.isFocused()) previous = driver.active();
      }, 200).unref();
    const toggle = () => {
      if (bar.isFocused()) {
        stop();
        bar.hide();
      } else show();
    };
    // Where the desktop says when the key is up: a tap is as above, and held, it is for talking, from
    // anywhere. The bar shows, and the keyboard stays with the app that has it.
    let pressed = 0;
    const press = (tellsUp) => {
      if (!tellsUp || provider() !== "aios" || !config.onboarded || voice)
        return toggle();
      pressed = Date.now();
      visibility.parked = false;
      if (!bar.isVisible()) bar.showInactive();
      ui("hold", TAP_MS);
    };
    const up = () => {
      if (!pressed) return;
      const tap = Date.now() - pressed < TAP_MS;
      pressed = 0;
      ui("letGo", tap);
      if (tap) toggle();
    };
    shortcut = globalShortcut.register("Control+Space", press, up)
      ? "Ctrl + Space"
      : globalShortcut.register("Alt+Space", toggle)
        ? "Alt + Space"
        : "Tray only";
    tray = new Tray(
      nativeImage
        .createFromPath(path.join(__dirname, "../assets/tray.png"))
        .resize({ width: 18, height: 18 }),
    );
    tip("Opensky");
    linkWindows();
    trayMenu();
    tray.on("click", show);
    updates.schedule(config.automaticUpdates);
    app.on("activate", show);
    app.on("second-instance", (_, argv) => {
      if (argv.includes("--stop")) {
        stop();
        bar.hide();
      } else show();
    });
    screen.on("display-metrics-changed", () =>
      position(bar.getBounds().height),
    );
    bar.once("ready-to-show", show);
    bar.on("closed", () => {
      disarm();
      clearTimeout(clearMarks);
      live?.close();
      auth?.close();
      app.quit();
    });
  });
app.on("will-quit", () => {
  recorder?.cancel();
  windowLink?.stop();
  uia?.close();
  live?.close();
  auth?.close();
  globalShortcut.unregisterAll();
});
