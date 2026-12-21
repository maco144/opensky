// AIOS connection: your AIOS kernel decides, this computer acts.
//
// Opensky registers on the kernel's local-node socket as a desktop device. A request you
// type or speak goes to the kernel as a desktop turn; the kernel's model looks at your
// screen and proposes batches of steps. Every batch passes through the kernel's tool
// gate and audit chain before it comes back here. A batch that clicks, types, presses
// or opens waits for you: say or type "yes" or "no". Moving, scrolling and marking the
// screen run without asking. Built-in commands ("scroll down", "open calculator") never
// leave this computer, and with local Whisper neither does your voice. Without one, what you
// say while the microphone is on goes to your AIOS server, which sends back the words.
//
// Wire (JSON over the socket):
//   → auth {token}, register {node_id, capabilities: {desktop: true, desktop_state, runtime: "opensky"}}
//   ← desktop_state_request {controls?, expect?, find?, dialogs?}             → desktop_state {state} (UI Automation on Windows, AT-SPI on Linux)
//       (find: matches may carry a ref, for a control that can be pressed without the pointer)
//       (or a field, pressed the same way: a text box takes the cursor, a drop-down opens, an option is chosen;
//       or an edit, on a drop-down you can type in: its text box takes the cursor)
//   ← desktop_press {ref, on?}                           → desktop_press_result {ok, pressed?, error?, code?}
//       (only the last find's; code "not_pressed": nothing happened; any other failure may have pressed)
//   ← desktop_files_request {name, folder?, launchers?}  → desktop_files {files: [{id, name, folder, modified, exact, launcher?}]}
//   ← desktop_open_file {id}                             → desktop_open_result {ok, error?}
//   ← desktop_page_request {max_chars}                   → desktop_page {page: {title, url, process, text, truncated}} | {error}
//   ← desktop_windows_request {name}                     → desktop_windows {windows: [{id, title, process, tab?, exact}]}
//   ← desktop_focus_window {id}                          → desktop_open_result {ok, error?}
//   ← desktop_folder_request {folder}                    → desktop_folder {path, shown} | {error} (six own folders)
//   ← desktop_power {action}                             → desktop_power_result {ok, error?} (restart, shutdown, signout, lock; Windows)
//   ← desktop_teach {action}                             → desktop_teach_result {ok, recording, count, events?, full?, error?}
//       start, status, stop, cancel: record a demonstration (teach.js; Windows). It starts only on
//       a request whose words ask for it; the events leave only with "stop"
//   ← desktop_marks_request {max, types?}                → desktop_marks {marks: [{type, name, password?, x, y, w, h}]}
//   ← desktop_open_url {url}                             → desktop_open_result {ok, error?} (http/https, new tab)
//   → desktop_turn {request_id, text, preferences?, frame, platform, pointed?}   ← desktop_status {text}
//       pointed {at: [x, y], type?, name?}: what the pointer was on, only for words that point ("click this")
//   ← desktop_frame_request {request_id}                 → desktop_frame {request_id, frame, view?}
//   ← desktop_act {request_id, steps, view?}             → desktop_act_result {request_id, ok, result|error, code?}
//       view: the screenshot the batch was planned on (also in desktop_turn). Given back, the
//       batch is refused with code "stale" if other windows are in its clicks' places (view.js)
//   ← desktop_approval {approval_id, summary}            → desktop_approval_response {approval_id, approved}
//   → desktop_speech {request_id, audio, language}       ← desktop_transcript {request_id, text} | {error}
//   → desktop_cancel {request_id}                        ← desktop_turn_done {request_id, ok, text}
//   → desktop_pause {request_id, reason}                 ← desktop_paused {request_id, reason}
//   → desktop_resume {request_id}                          (a paused turn waits for continue or stop)
const os = require("node:os");
const crypto = require("node:crypto");
const WebSocket = require("ws");
const { POINTS } = require("./point");
const { Speech } = require("./speech");
const { validate, LocalCommands } = require("./commands");
const { ready, transcribe } = require("./local-services");
const { whisperLanguage } = require("./languages");

const server = () =>
  (process.env.AIOS_URL || "https://eudaimonia.win").replace(/\/+$/, "");
const socketUrl = (base) =>
  base.replace(/^http/, "ws") + "/api/v1/local-node/ws";
const platformName = { darwin: "mac", win32: "windows", linux: "linux" };
const yes =
  /^(?:yes|yeah|yep|yup|sure|ok|okay|approve|approved|go ahead|do it|go|confirm)$/;
const no = /^(?:no|nope|deny|denied|don'?t|stop|cancel|never mind)$/;
// Yes to this batch and every later one in the same request.
const all =
  /^(?:yes to all|yes all|all|approve all|yes for all|yes to everything|yes for the rest|yes to the rest)$/;
// Said aloud, only a word that is not what a misheard "no" turns into: of five Whisper models
// tried, two wrote "Yeah." for a spoken "no" (2026-12-20).
const clearYes = /^(?:yes|approve|approved|go ahead|do it|confirm)$/;
function answerOf(input, spoken = false) {
  const text = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/[.!?,]+/g, "")
    .replace(/\s+/g, " ")
    .replace(/^(?:hey opensky |opensky )/, "")
    .replace(/ please$/, "");
  return all.test(text)
    ? "all"
    : (spoken ? clearYes : yes).test(text)
      ? true
      : no.test(text)
        ? false
        : null;
}

class Aios {
  static label = "AIOS";
  static rate = 16000;

  constructor(token, callbacks, Socket = WebSocket) {
    Object.assign(this, callbacks);
    this.shortcuts ??= new LocalCommands();
    this.token = token;
    this.Socket = Socket;
    this.base = server();
    this.rate = this.constructor.rate;
    this.nodeId = "opensky-" + crypto.randomBytes(6).toString("hex");
    this.turn = null;
    this.approval = null;
    this.hearing = new Map(); // recordings sent to AIOS, waiting for their words
    this.speech = new Speech(
      () => {
        if (!this.speech.held) {
          this.spokenTo = this.approval;
          this.looked = this.look();
        }
        this.interrupt();
        this.status(this.asked("Listening…"));
      },
      (audio) => this.ask(null, audio),
      this.prepare,
      this.rate,
    );
    this.speech.pauseBlocks = 13;
  }
  // Whisper on this computer if it runs, or else the one on the AIOS server.
  async voiceReady() {
    this.localVoice = await this.localWhisper().then(
      () => true,
      () => false,
    );
    if (!this.localVoice) await this.connected();
  }
  localWhisper() {
    return ready("whisper");
  }
  async words(audio) {
    if (this.localVoice) {
      this.status("Transcribing locally…");
      return transcribe(audio, fetch, undefined, this.language).catch(() => "");
    }
    this.status("Transcribing…");
    await this.connected();
    const id = "s-" + crypto.randomBytes(6).toString("hex");
    const text = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.heard(id, { error: "AIOS did not answer. Say it again." }),
        35000,
      );
      this.hearing.set(id, { resolve, reject, timer });
      this.send({
        type: "desktop_speech",
        request_id: id,
        audio,
        language: whisperLanguage(this.language) || "auto",
      });
    });
    return text.trim().replace(/[.!?。]+$/u, "");
  }
  heard(id, { text, error }) {
    const one = this.hearing.get(id);
    if (!one) return;
    clearTimeout(one.timer);
    this.hearing.delete(id);
    if (typeof text === "string" && !error) one.resolve(text);
    else
      one.reject(Error(String(error || "AIOS sent no words.").slice(0, 200)));
  }
  audio(data) {
    this.speech.push(data);
  }
  // What the pointer is on now, kept here until the words say whether they are about it.
  look() {
    return Promise.resolve(this.point?.()).catch(() => null);
  }
  hold() {
    this.looked = this.look();
    this.spokenTo = this.approval;
    this.speech.hold();
  }
  // With the question that waits, if one does: what is said next answers it.
  asked(text) {
    return this.approval && this.question ? text + " · " + this.question : text;
  }

  // ── the socket ──────────────────────────────────────────────────────────
  connected() {
    if (this.opening) return this.opening;
    if (!this.token) throw Error("Add your AIOS device token in Settings.");
    this.opening = new Promise((resolve, reject) => {
      const ws = new this.Socket(socketUrl(this.base), {
        handshakeTimeout: 10000,
        perMessageDeflate: false,
      });
      this.ws = ws;
      let registered = false;
      const timer = setTimeout(() => {
        reject(Error("AIOS did not answer. Check AIOS_URL and your network."));
        ws.close();
      }, 15000);
      ws.on("open", () => {
        this.send({ type: "auth", token: this.token });
        this.send({
          type: "register",
          node_id: this.nodeId,
          capabilities: {
            desktop: true,
            // UI Automation or AT-SPI: what is in front and focused, read as data.
            desktop_state: typeof this.state === "function",
            // Find a file by name in your folders and open one it found (open_file recipe).
            desktop_files: typeof this.files?.search === "function",
            // Open a web address in a new tab of the default browser (open_url, web_search).
            desktop_urls: typeof this.openUrl === "function",
            // Read the web page in front as text (read_page): browsers only, during a request.
            desktop_page: typeof this.page === "function",
            // Find an open window or browser tab by name and bring it to the front (switch_to).
            desktop_windows: typeof this.windows?.search === "function",
            // Where the person's own folders are, so save_as can type a real path.
            desktop_folders: typeof this.folder === "function",
            // The visible interactive controls as boxes, numbered on the screenshot (Set-of-Mark).
            desktop_marks: typeof this.marks === "function",
            // Restart, shut down, sign out or lock this computer (the power recipe; Windows).
            desktop_power: typeof this.power === "function",
            // Record a demonstration ("watch me") for a routine (Windows).
            desktop_teach: typeof this.teach?.start === "function",
            runtime: "opensky",
            name: os.hostname().slice(0, 64),
          },
        });
      });
      ws.on("message", (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (msg.type === "registered" && !registered) {
          registered = true;
          clearTimeout(timer);
          resolve(ws);
          return;
        }
        this.receive(msg).catch((e) => this.fail(e.message));
      });
      ws.on("close", (code, reason) => {
        clearTimeout(timer);
        this.opening = null;
        this.ws = null;
        for (const id of [...this.hearing.keys()])
          this.heard(id, { error: "Lost the connection to AIOS." });
        const why =
          code === 4001
            ? "AIOS refused the device token. Make a new one in AIOS."
            : "Lost the connection to AIOS" +
              (reason?.length ? ": " + reason : ".");
        if (!registered) reject(Error(why));
        else if (this.turn) this.fail(why);
      });
      ws.on("error", () => {}); // close follows with the reason
    });
    return this.opening;
  }
  send(msg) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  async receive(msg) {
    const { type, request_id: rid } = msg;
    if (type === "ping") return this.send({ type: "pong" });
    if (type === "desktop_transcript") return this.heard(rid, msg);
    if (type === "desktop_state_request") {
      let state = null;
      try {
        // After a yes the bar is still in front; read the window the person was working in.
        if (this.settling) {
          this.settling = false;
          await this.settle?.();
        }
        state = await this.state({
          controls: msg.controls,
          expect: msg.expect,
          find: msg.find,
          dialogs: msg.dialogs,
        });
      } catch {}
      return this.send({ type: "desktop_state", request_id: rid, state });
    }
    if (type === "desktop_files_request") {
      let files = null,
        error;
      try {
        files = this.files
          ? await this.files.search({
              name: msg.name,
              folder: msg.folder,
              launchers: msg.launchers === true,
            })
          : null;
      } catch (e) {
        error = e.message;
      }
      return this.send({
        type: "desktop_files",
        request_id: rid,
        ...(files ? { files } : { error: error || "No file search here." }),
      });
    }
    if (type === "desktop_open_file") {
      // Only a turn in progress may open anything, and only what this computer just found.
      let ok = false,
        error;
      try {
        if (!this.turn) throw Error("No request is running.");
        const file = this.files.resolve(msg.id);
        const failed = await this.openPath(file);
        if (failed) throw Error(String(failed).slice(0, 200));
        ok = true;
      } catch (e) {
        error = e.message;
      }
      return this.send({
        type: "desktop_open_result",
        request_id: rid,
        ok,
        ...(ok ? {} : { error }),
      });
    }
    if (type === "desktop_power") {
      let reply;
      try {
        if (!this.turn) throw Error("No request is running.");
        if (typeof this.power !== "function")
          throw Error("This computer cannot do that from Opensky.");
        this.power(String(msg.action || ""));
        reply = { type: "desktop_power_result", ok: true };
      } catch (e) {
        reply = { type: "desktop_power_result", ok: false, error: e.message };
      }
      return this.send({ ...reply, request_id: rid });
    }
    if (type === "desktop_teach") {
      let reply;
      try {
        if (!this.turn) throw Error("No request is running.");
        if (!this.teach)
          throw Error("This computer cannot record a demonstration.");
        let more = {};
        if (msg.action === "start") {
          // Your own words start it, whatever the server asks for.
          if (!/\b(?:watch|record|learn)/i.test(this.said || ""))
            throw Error("You did not ask to be watched.");
          await this.teach.start();
        } else if (msg.action === "stop") more = await this.teach.stop();
        else if (msg.action === "cancel") this.teach.cancel();
        else if (msg.action !== "status") throw Error("Unknown action.");
        reply = { ok: true, ...this.teach.status(), ...more };
      } catch (e) {
        reply = { ok: false, error: e.message };
      }
      return this.send({
        type: "desktop_teach_result",
        request_id: rid,
        ...reply,
      });
    }
    if (type === "desktop_press") {
      let reply;
      try {
        if (!this.turn || this.paused || typeof this.press !== "function")
          throw Object.assign(Error("No request is running."), {
            code: "not_pressed",
          });
        const pressed = await this.press(msg.ref, msg.on);
        reply = { ok: true, pressed };
      } catch (e) {
        reply = {
          ok: false,
          error: e.message,
          ...(e.code === "not_pressed" ? { code: e.code } : {}),
        };
      }
      return this.send({
        type: "desktop_press_result",
        request_id: rid,
        ...reply,
      });
    }
    if (type === "desktop_marks_request") {
      let reply;
      try {
        if (!this.turn) throw Error("No request is running.");
        reply = {
          type: "desktop_marks",
          marks: await this.marks(msg.max, msg.types),
        };
      } catch (e) {
        reply = { type: "desktop_marks", error: e.message };
      }
      return this.send({ ...reply, request_id: rid });
    }
    if (type === "desktop_folder_request") {
      let reply;
      try {
        if (!this.turn) throw Error("No request is running.");
        reply = { type: "desktop_folder", ...(await this.folder(msg.folder)) };
      } catch (e) {
        reply = { type: "desktop_folder", error: e.message };
      }
      return this.send({ ...reply, request_id: rid });
    }
    if (type === "desktop_windows_request" || type === "desktop_focus_window") {
      let reply;
      try {
        if (!this.turn) throw Error("No request is running.");
        reply =
          type === "desktop_windows_request"
            ? {
                type: "desktop_windows",
                windows: await this.windows.search(msg.name),
              }
            : (await this.windows.focus(msg.id),
              { type: "desktop_open_result", ok: true });
      } catch (e) {
        reply =
          type === "desktop_windows_request"
            ? { type: "desktop_windows", error: e.message }
            : { type: "desktop_open_result", ok: false, error: e.message };
      }
      return this.send({ ...reply, request_id: rid });
    }
    if (type === "desktop_page_request") {
      let page = null,
        error;
      try {
        if (!this.turn) throw Error("No request is running.");
        page = await this.page(msg.max_chars);
      } catch (e) {
        error = e.message;
      }
      return this.send({
        type: "desktop_page",
        request_id: rid,
        ...(page
          ? { page }
          : { error: error || "The page could not be read." }),
      });
    }
    if (type === "desktop_open_url") {
      // Only while a request runs; only http(s), with no login in the address.
      let ok = false,
        error;
      try {
        if (!this.turn) throw Error("No request is running.");
        await this.openUrl(webAddress(msg.url));
        ok = true;
      } catch (e) {
        error = e.message;
      }
      return this.send({
        type: "desktop_open_result",
        request_id: rid,
        ok,
        ...(ok ? {} : { error }),
      });
    }
    if (type === "desktop_frame_request") {
      const frame = await this.frame().catch(() => "");
      return this.send({
        type: "desktop_frame",
        request_id: rid,
        frame,
        ...this.viewOf(frame),
      });
    }
    if (type === "desktop_act") {
      // The kernel has cleared this batch; this computer still checks every step
      // and stops the moment you take over.
      try {
        const steps = validate(msg.steps);
        // The batch can arrive 10 ms after a typed yes, with Enter still held and the
        // bar still focused: the takeover check read that as you grabbing the keyboard.
        if (this.settling) {
          this.settling = false;
          await this.settle?.();
        }
        const result = await this.act(
          steps,
          false,
          typeof msg.view === "string" ? msg.view : undefined,
        );
        this.send({
          type: "desktop_act_result",
          request_id: rid,
          ok: true,
          result: result || "Executed",
        });
      } catch (e) {
        this.send({
          type: "desktop_act_result",
          request_id: rid,
          ok: false,
          error: e.message,
          ...(e.code === "stale" ? { code: "stale" } : {}),
        });
      }
      return;
    }
    if (!this.turn || rid !== this.turn) return;
    if (type === "desktop_paused") {
      // The turn is held, not ended: AIOS keeps what it has done and carries on at "continue".
      this.paused = true;
      this.disarm?.();
      this.pausing?.(true);
      return;
    }
    if (type === "desktop_status") {
      if (this.approval) return;
      if (this.paused && !/^Paused/.test(msg.text)) {
        this.paused = false;
        this.pausing?.(false);
      }
      this.status(String(msg.text || "").slice(0, 200));
      if (/^Thinking/.test(msg.text)) this.arm({ pointer: false, bar: false });
      return;
    }
    if (type === "desktop_approval") {
      this.approval = msg.approval_id;
      this.disarm?.();
      this.preview?.();
      this.question =
        "Approve? " +
        String(msg.summary || msg.tool_name).slice(0, 160) +
        " · yes, yes to all or no";
      this.status(this.question);
      this.asking?.(true);
      return;
    }
    if (type === "desktop_approval_closed") {
      if (msg.approval_id === this.approval) {
        this.approval = null;
        this.asking?.(false);
      }
      return;
    }
    if (type === "desktop_turn_done") {
      this.turn = null;
      this.approval = null;
      this.asking?.(false);
      if (this.paused) {
        this.paused = false;
        this.pausing?.(false);
      }
      if (msg.cancelled) return;
      const text = String(msg.text || (msg.ok ? "Done" : "Stopped"));
      return this.done(text.slice(0, 2000));
    }
  }

  // The view that goes with a screenshot just taken, when this computer keeps them.
  viewOf(frame) {
    const view = frame ? this.view?.() : null;
    return view ? { view } : {};
  }

  // ── a request ───────────────────────────────────────────────────────────
  respond(answer) {
    const id = this.approval;
    const approved = answer !== false;
    this.approval = null;
    this.asking?.(false);
    this.settling = approved;
    this.send({
      type: "desktop_approval_response",
      approval_id: id,
      approved,
      ...(answer === "all" ? { all: true } : {}),
    });
    this.status(
      answer === "all"
        ? "Approved for the rest of this request · working…"
        : approved
          ? "Approved · working…"
          : "Denied",
    );
  }
  async ask(text, audio) {
    try {
      await this.turnFor(text, audio);
    } catch (e) {
      this.fail(e.message);
    }
  }
  async turnFor(text, audio) {
    // The question there was when this was said. Its words take a second to come, and by then there
    // may be another: a yes is for the one that was seen.
    const spokenTo =
      this.spokenTo === undefined ? this.approval : this.spokenTo;
    this.spokenTo = undefined;
    if (!audio || !this.looked)
      this.looked = audio || POINTS.test(text || "") ? this.look() : null;
    const looked = this.looked;
    this.looked = null;
    if (audio) {
      try {
        text = await this.words(audio);
      } catch (e) {
        // Not heard is not a failed request: one that runs, or waits for a yes, goes on.
        return this.turn
          ? this.status(this.asked(e.message))
          : this.done(e.message);
      }
      if (!text)
        return this.turn
          ? this.status(this.asked("I did not catch that. Say it again."))
          : this.done("I did not catch that. Say it again.");
    }
    if (audio && spokenTo !== this.approval && answerOf(text) !== null) {
      if (this.approval)
        return this.status(this.asked("This question is a new one"));
      if (spokenTo) {
        const closed = "That question is closed.";
        return this.turn ? this.status(closed) : this.done(closed);
      }
    }
    if (this.approval) {
      const answer = answerOf(text, !!audio);
      if (answer === null)
        return this.status("Waiting for yes, yes to all or no · " + text);
      return this.respond(answer);
    }
    if (this.paused && this.turn) {
      const word = pauseAnswerOf(text);
      if (word === "continue") return this.resume();
      if (word === "stop") {
        this.send({ type: "desktop_cancel", request_id: this.turn });
        this.turn = null;
        this.paused = false;
        this.pausing?.(false);
        return this.done("Stopped. AIOS remembers how far it got.");
      }
      // Anything else is a new request: AIOS drops the paused one and remembers where it was.
      this.paused = false;
      this.pausing?.(false);
      this.turn = null;
    }
    if (audio) {
      const step = this.shortcuts.match(text, this.language);
      if (step) {
        const result = await this.act(validate([step]), true);
        this.shortcuts.completed(step);
        return this.done(result || "Done · " + text);
      }
    }
    if (this.turn) this.send({ type: "desktop_cancel", request_id: this.turn });
    this.status("Connecting to AIOS…");
    await this.connected();
    const id = "t-" + crypto.randomBytes(6).toString("hex");
    this.status("Looking…");
    const frame = await this.frame();
    if (!frame) return;
    const pointed = POINTS.test(text || "")
      ? await Promise.race([
          looked,
          new Promise((resolve) => setTimeout(resolve, 2000, null)),
        ])
      : null;
    this.turn = id;
    this.said = String(text || "");
    this.arm();
    this.send({
      type: "desktop_turn",
      request_id: id,
      // The words alone: AIOS recipes match them as said. Settings travel apart (12-15: with
      // the language line in front, no recipe ever matched a real request).
      text: String(text || "").slice(0, 4000),
      ...(this.preferences
        ? { preferences: String(this.preferences).slice(0, 4000) }
        : {}),
      frame,
      ...this.viewOf(frame),
      ...(pointed ? { pointed } : {}),
      platform: platformName[process.platform] || "computer",
    });
  }
  // The person took over while AIOS was thinking: hold the turn rather than end it.
  pause(why) {
    if (!this.turn || this.paused || this.approval) return false;
    this.paused = true;
    this.send({ type: "desktop_pause", request_id: this.turn, reason: why });
    return true;
  }
  resume() {
    if (!this.turn || !this.paused) return;
    this.paused = false;
    this.pausing?.(false);
    // Like a yes: the bar has focus and a key may still be down when the next look comes.
    this.settling = true;
    this.send({ type: "desktop_resume", request_id: this.turn });
    this.status("Continuing…");
  }
  interrupt() {
    this.speech.reset();
    // Answering an approval, or a pause, means reaching for the bar; that is not taking over.
    if (this.approval || this.paused) return;
    if (this.turn) {
      this.send({ type: "desktop_cancel", request_id: this.turn });
      this.turn = null;
    }
    this.cancel();
  }
  close() {
    if (this.turn) this.send({ type: "desktop_cancel", request_id: this.turn });
    this.turn = null;
    this.approval = null;
    if (this.paused) {
      this.paused = false;
      this.pausing?.(false);
    }
    this.speech.reset();
    this.ws?.close();
  }
  fail(message) {
    this.close();
    this.error(message);
  }
}
// The address as Opensky will open it, or an Error: http/https only, no user or password.
function webAddress(raw) {
  if (typeof raw !== "string" || raw.length > 2000)
    throw Error("No web address.");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw Error("Not a web address.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw Error("Opensky only opens http and https addresses.");
  if (url.username || url.password)
    throw Error("Opensky does not open an address with a login in it.");
  return url.href;
}

// "continue" / "go on" / "resume" carry on a paused turn; "stop" / "cancel" end it.
function pauseAnswerOf(text) {
  const t = String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, "");
  if (
    /^(continue|go on|go ahead|resume|keep going|carry on|ok continue|yes continue|yes)$/.test(
      t,
    )
  )
    return "continue";
  if (/^(stop|cancel|no|never mind|nevermind|abort)$/.test(t)) return "stop";
  return null;
}
module.exports = { Aios, answerOf, pauseAnswerOf, socketUrl, webAddress };
